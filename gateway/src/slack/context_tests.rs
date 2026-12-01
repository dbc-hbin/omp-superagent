use anyhow::{Context as _, Result};
use rusqlite::params;
use uuid::Uuid;

use crate::server::tests::{GatewayClient, LifecycleFixture, SocketDir};

use super::*;

async fn context(client: &GatewayClient, op: &str, data: Value) -> Result<Value> {
    client.call("/effect", &json!({
        "id": Uuid::new_v4().to_string(), "operation": op, "args": [data]
    })).await
}

fn head_ledger(fixture: &Fixture) -> Result<Connection> {
    let db = Connection::open(fixture.root.join("coordination.sqlite"))?;
    db.execute_batch("CREATE TABLE inputs (id TEXT PRIMARY KEY, data TEXT NOT NULL, target TEXT, state TEXT)")?;
    Ok(db)
}

fn receive(db: &Connection, input: &Value) -> Result<String> {
    let id = input["id"].as_str().context("Missing input ID")?;
    let tx = db.unchecked_transaction()?;
    tx.execute("INSERT INTO inputs VALUES(?,?,'main','submitted')", params![id, input.to_string()])?;
    tx.execute("INSERT INTO metadata VALUES(?, 'true')", [format!("user-source:{id}")])?;
    tx.commit()?;
    Ok(id.to_owned())
}

async fn owner_thread(fixture: &mut Fixture, peer: &mut Peer, db: &Connection, sent: u32) -> Result<Value> {
    let envelope = format!("note-{sent}");
    let timestamp = format!("1001.{sent:06}");
    let mut event = message(&envelope, "CALLOWED", "Owner note request");
    event["payload"]["event"]["ts"] = json!(timestamp);
    event["payload"]["event"]["thread_ts"] = json!("1000.000001");
    send(peer, event).await;
    assert_eq!(ack(peer).await, json!({"envelope_id":envelope}));
    // Intake's independent receipt reaction is not a context effect.
    assert_eq!(fixture.called("reactions.add").await["timestamp"], timestamp);
    let row = fixture.store.next(None)?.context("Expected authenticated Slack intake")?;
    let input = &row.event["input"];
    let source = receive(db, input)?;
    fixture.store.receipt(row.sequence, crate::store::GatewayReceipt::Accepted)?;
    Ok(json!({"sourceId":source,"route":input["route"]}))
}

#[tokio::test]
async fn slack_context_separates_local_purpose_from_slack_metadata_and_replays_exact_receipts() -> Result<()> {
    let mut fixture = Fixture::new().await;
    let socket = SocketDir::new()?;
    let (mut peer, started) = fixture.start("ALOCAL").await;
    started?;
    let client = GatewayClient::with_adapters(
        &socket, fixture.store.clone(), Arc::new(LifecycleFixture), fixture.hub.clone()
    ).await?;
    assert_eq!(client.call("/ready", &json!({})).await?["ok"], true);
    let db = head_ledger(&fixture)?;
    let read = owner_thread(&mut fixture, &mut peer, &db, 1).await?;

    let mut parent = read.clone();
    parent["route"]["threadId"] = Value::Null;
    parent["action"] = json!("set");
    parent["purpose"] = json!("Local channel note");
    assert_eq!(context(&client, "slackPurpose", parent.clone()).await?["value"],
        json!([{"route":parent["route"],"purpose":"Local channel note"}]));
    let mut thread = read.clone();
    thread["action"] = json!("set");
    thread["purpose"] = json!("Local thread note");
    let saved = context(&client, "slackPurpose", thread.clone()).await?;
    assert_eq!(saved["value"], json!([
        {"route":parent["route"],"purpose":"Local channel note"},
        {"route":thread["route"],"purpose":"Local thread note"},
    ]));
    let current = context(&client, "inspectSlackContext", read.clone()).await?;
    assert_eq!(current["value"], json!({
        "kind":"workspace",
        "channel":{"id":"CALLOWED","name":"workroom","topic":null,
            "slackPurpose":"Native Slack purpose","purpose":"Local channel note"},
        "thread":{"id":"1000.000001","parentId":"CALLOWED","purpose":"Local thread note"}
    }));
    let mut clear = owner_thread(&mut fixture, &mut peer, &db, 2).await?;
    clear["action"] = json!("clear");
    assert_eq!(context(&client, "slackPurpose", clear).await?["value"],
        json!([{"route":parent["route"],"purpose":"Local channel note"}]));
    assert_eq!(context(&client, "slackPurpose", thread.clone()).await?, saved);
    thread["purpose"] = json!("Conflicting receipt");
    assert_eq!(context(&client, "slackPurpose", thread).await?["certainty"], "rejected");

    let mut list = read.clone();
    list["action"] = json!("list");
    assert_eq!(context(&client, "slackPurpose", list).await?["value"],
        json!([{"route":parent["route"],"purpose":"Local channel note"}]));
    let after = context(&client, "inspectSlackContext", read).await?;
    assert!(after["value"]["thread"].get("purpose").is_none(), "replay must not restore the cleared note");
    assert_eq!(after["value"]["channel"]["slackPurpose"], "Native Slack purpose");
    while let Ok((method, _)) = fixture.traces.try_recv() {
        assert!(matches!(method.as_str(),
            "auth.test" | "bots.info" | "users.info" | "apps.connections.open" | "conversations.info"
        ), "context and local notes must not call a Slack mutation: {method}");
    }
    client.server.close().await?;
    fixture.hub.stop().await
}

#[tokio::test]
async fn slack_context_refuses_sibling_account_and_cancelled_sources_before_remote_lookup() -> Result<()> {
    let mut fixture = Fixture::new().await;
    let socket = SocketDir::new()?;
    let (mut peer, started) = fixture.start("ALOCAL").await;
    started?;
    let client = GatewayClient::with_adapters(
        &socket, fixture.store.clone(), Arc::new(LifecycleFixture), fixture.hub.clone()
    ).await?;
    assert_eq!(client.call("/ready", &json!({})).await?["ok"], true);
    let db = head_ledger(&fixture)?;
    let read = owner_thread(&mut fixture, &mut peer, &db, 1).await?;

    for (key, value) in [
        ("accountId", json!("TLOCAL:UOTHER")),
        ("channelId", json!("CWAIT")),
        ("threadId", json!("1000.000002")),
        ("threadId", Value::Null),
        ("topicId", json!("logical-selector")),
    ] {
        let mut foreign = read.clone();
        foreign["route"][key] = value;
        assert_eq!(context(&client, "inspectSlackContext", foreign).await?["certainty"], "rejected");
    }
    db.execute("UPDATE inputs SET state='cancelled'", [])?;
    let mut write = read;
    write["action"] = json!("set");
    write["purpose"] = json!("Not authorized");
    assert_eq!(context(&client, "slackPurpose", write).await?["certainty"], "rejected");
    assert!(fixture.traces.try_recv().is_err(), "unauthorized requests must not make any Slack API calls");
    client.server.close().await?;
    fixture.hub.stop().await
}
