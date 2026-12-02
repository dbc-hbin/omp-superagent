use std::{sync::Arc, time::Duration};

use anyhow::{Context, Result};
use rusqlite::{Connection, params};
use serde_json::{Value, json};
use tokio::time::timeout;

use super::{GatewayClient, LifecycleFixture, SocketDir};
use crate::store::Store;

#[tokio::test]
async fn pending_slack_receipts_replay_the_first_head_clock_and_allow_the_next_frame() -> Result<()> {
    let root = SocketDir::new()?;
    let db = Connection::open(root.0.join("coordination.sqlite"))?;
    db.execute_batch(
        "CREATE TABLE inputs (id TEXT PRIMARY KEY, data TEXT NOT NULL);
         CREATE TABLE deferred_routing (id TEXT PRIMARY KEY, data TEXT NOT NULL);",
    )?;
    let route = json!({"platform":"slack","accountId":"TLOCAL:UBOT","authorityId":"UOWNER",
        "guildId":null,"channelId":"DOWNER","threadId":null});
    let input = |message, revision, clock| json!({
        "id":format!("slack:TLOCAL:UBOT:DOWNER:{message}:{revision}"),
        "messageId":message, "route":route, "text":"Owner message",
        "receivedAt":clock, "attachments":[]
    });
    // These are the binary64 clocks stored by a pre-upgrade writer and
    // received after that release decoded each row with default serde_json.
    let original = input("1000.000013", "original", 1_000_000.012_999_999_9);
    let edit = input("1001.000000", "edit:1002.000024:70cce407ed0751171686b828", 1_002_000.024_000_000_1);
    let newer = input("1002.000013", "original", 1_002_000.012_999_999_9);
    let fresh = input("1003.000013", "original", 1_003_000.012_999_999_9);
    let mut original_head = original.clone();
    original_head["route"]["topicId"] = json!("retained-topic");
    original_head["workflow"] = Value::Null;
    original_head["receivedAt"] = json!(1_000_000.013);
    let mut edit_head = edit.clone();
    edit_head["receivedAt"] = json!(1_002_000.024);
    let events = [
        json!({"kind":"message", "input":original}),
        json!({"kind":"message", "input":edit, "historyDeferred":true}),
        json!({"kind":"message", "input":newer}),
        json!({"kind":"message", "input":fresh}),
    ];
    {
        let store = Store::open(&root.0)?;
        for event in &events {
            assert!(store.admit(event)?);
        }
        for source in [&original_head, &newer] {
            let id = source["id"].as_str().context("Expected a Slack source ID")?;
            db.execute("INSERT INTO inputs VALUES (?,?)", params![id, source.to_string()])?;
            store.set_meta(&format!("user-source:{id}"), "true")?;
        }
        db.execute("INSERT INTO deferred_routing VALUES (?,?)",
            params![edit_head["id"].as_str().context("Expected an edit ID")?, edit_head.to_string()])?;
        // No Gateway receipt: HEAD durably admitted the first three before
        // losing their ACKs. The last source has never reached HEAD.
    }
    let store = Arc::new(Store::open(&root.0)?);
    let client = GatewayClient::with_service(&root, String::new(), store.clone(), Arc::new(LifecycleFixture)).await?;
    let mut stream = client.events(&root).await?;
    assert_eq!(client.call("/ready", &json!({})).await?["ok"], true);

    for (row, clock) in events.iter().zip([
        &original_head["receivedAt"], &edit_head["receivedAt"], &newer["receivedAt"], &fresh["receivedAt"],
    ]) {
        let bytes = timeout(Duration::from_secs(3), stream.chunk()).await??
            .context("Pending Slack frame was not sent")?;
        let frame: Value = serde_json::from_slice(&bytes)?;
        let mut expected = row.clone();
        expected["input"]["receivedAt"] = clock.clone();
        assert_eq!(frame["event"], expected);
        let sequence = frame["sequence"].as_i64().context("Missing Gateway frame sequence")?;
        let stored: String = db.query_row("SELECT data FROM gateway_events WHERE sequence=?", [sequence],
            |row| row.get(0))?;
        assert_eq!(stored, row.to_string(), "the first Gateway admission stays immutable");
        if row == &events[0] {
            let invalid = client.call("/receipt", &json!({"sequence":sequence,"outcome":{"accepted":null}})).await?;
            assert_eq!(invalid["certainty"], "rejected", "receipt outcomes must be strings");
        }
        assert_eq!(client.call("/receipt", &json!({"sequence":sequence,"outcome":"accepted"})).await?["ok"], true);
    }
    assert_eq!(store.pending()?, 0);
    drop(stream);
    client.server.close().await
}
