use axum::http::StatusCode;
use axum::response::{IntoResponse, Json};
use serde_json::{Value, json};

use crate::store::GatewayReceipt;

use super::{Fixture, Peer, ack, message, send};

#[path = "ingress_workspace_tests.rs"]
mod workspace;

async fn deliver(peer: &mut Peer, frame: Value) {
    let envelope = frame["envelope_id"].clone();
    send(peer, frame).await;
    assert_eq!(ack(peer).await, json!({"envelope_id":envelope,"payload":{}}));
}

#[tokio::test]
async fn replays_legacy_written_usage_reset_without_replacing_or_readmitting_it() {
    let mut fixture = Fixture::new().await;
    let legacy = json!({"kind":"message","input":{
        "id":"slack:TLOCAL:UBOT:CALLOWED:1000.000001:original",
        "messageId":"1000.000001", "receivedAt":1_000_000.001,
        "route":{"platform":"slack","accountId":"TLOCAL:UBOT","authorityId":"UOWNER",
            "guildId":"TLOCAL","channelId":"CALLOWED","threadId":"999.000001"},
        "text":"!usage-reset", "attachments":[]
    }});
    assert!(fixture.store.admit(&legacy).expect("seed pre-upgrade receipt"));
    let saved = fixture.store.next(None).unwrap().expect("pre-upgrade event");
    let (mut peer, started) = fixture.start("ALOCAL").await;
    started.expect("authenticated Slack adapter");
    fixture.hub.ready.send_replace(true);

    let mut replay = message("replay", "CALLOWED", "!usage-reset");
    replay["retry_attempt"] = json!(1);
    replay["payload"]["event"]["thread_ts"] = json!("999.000001");
    deliver(&mut peer, replay.clone()).await;
    let retained = fixture.store.next(None).unwrap().expect("retained event");
    assert_eq!(retained.sequence, saved.sequence);
    assert_eq!(retained.event, legacy);
    fixture.store.receipt(saved.sequence, GatewayReceipt::Accepted).unwrap();

    for (envelope, field, value) in [
        ("literal-slash", "text", json!("/usage-reset")),
        ("different-text", "text", json!("!usage-reset changed")),
        ("different-thread", "thread_ts", json!("998.000001")),
        ("different-attachments", "files",
            json!([{"id":"FOWNER","user":"UOWNER","name":"input.txt","size":10}])),
    ] {
        let mut conflict = replay.clone();
        conflict["envelope_id"] = json!(envelope);
        conflict["payload"]["event"][field] = value;
        send(&mut peer, conflict).await;
    }
    // The intake worker processes these frames sequentially. The next ACK
    // must be for the true replay, not for any mismatched source.
    replay["envelope_id"] = json!("delivered-replay");
    deliver(&mut peer, replay).await;
    assert_eq!(fixture.store.pending().unwrap(), 0);
    fixture.hub.stop().await.expect("stop Slack adapter");
    while let Ok((method, _)) = fixture.traces.try_recv() {
        assert_ne!(method, "reactions.add");
    }
}

#[tokio::test]
async fn gateway_history_and_socket_replay_keep_legacy_written_usage_reset() -> anyhow::Result<()> {
    use crate::server::tests::{GatewayClient, LifecycleFixture, SocketDir};
    use std::sync::Arc;

    let fixture = Fixture::new().await;
    let route = json!({"platform":"slack","accountId":"TLOCAL:UBOT","authorityId":"UOWNER",
        "guildId":null,"channelId":"DOWNER","threadId":null});
    let legacy_gateway = json!({
        "id":"slack:TLOCAL:UBOT:DOWNER:1000.000001:original", "messageId":"1000.000001",
        "route":route, "text":"!usage-reset\u{feff}", "receivedAt":1_000_000.001, "attachments":[]
    });
    assert!(fixture.store.admit(&json!({"kind":"message","input":legacy_gateway}))?);
    let saved = fixture.store.next(None)?.expect("pre-upgrade event");
    fixture.store.receipt(saved.sequence, GatewayReceipt::Accepted)?;
    let legacy_head = json!({
        "id":"slack:TLOCAL:UBOT:DOWNER:1001.000000:original", "messageId":"1001.000000",
        "route":route, "text":"!usage-reset", "receivedAt":1_001_000.0, "attachments":[]
    });
    let id = legacy_head["id"].as_str().expect("HEAD input ID");
    let mut head_receipt = legacy_head.clone();
    head_receipt["route"]["topicId"] = json!("retained-topic");
    head_receipt["workflow"] = Value::Null;
    let head = rusqlite::Connection::open(fixture.root.join("coordination.sqlite"))?;
    head.execute_batch("CREATE TABLE inputs (id TEXT PRIMARY KEY, data TEXT NOT NULL)")?;
    head.execute("INSERT INTO inputs (id,data) VALUES (?,?)", [id, &head_receipt.to_string()])?;
    fixture.store.set_meta(&format!("user-source:{id}"), "true")?;
    let (mut peer, started) = fixture.start("ALOCAL").await;
    started?;
    fixture.hub.ready.send_replace(true);
    let root = SocketDir::new()?;
    let client = GatewayClient::with_adapters(
        &root, fixture.store.clone(), Arc::new(LifecycleFixture), fixture.hub.clone(),
    ).await?;
    let read = || json!({"id":uuid::Uuid::new_v4().to_string(),"operation":"fetchAfter",
        "args":[route,"1000.000000"]});
    let history = |ts, text| json!({"type":"message","ts":ts,"channel":"DOWNER","user":"UOWNER","text":text});
    *fixture.state.history.lock().await = vec![
        history("1000.000001", "!usage-reset\u{feff}"),
        history("1001.000000", "!usage-reset"),
    ];

    let matching = client.call("/effect", &read()).await?;
    assert_eq!(matching["ok"], true, "{matching}");
    assert_eq!(matching["value"], json!([legacy_gateway, legacy_head]));

    *fixture.state.history.lock().await = vec![history("1001.000000", "/usage-reset")];
    let slash = client.call("/effect", &read()).await?;
    assert_eq!(slash["ok"], false, "{slash}");

    let mut replay = message("head-replay", "DOWNER", "!usage-reset");
    replay["payload"]["event"]["ts"] = json!("1001.000000");
    let mut conflict = replay.clone();
    conflict["envelope_id"] = json!("literal-slash");
    conflict["payload"]["event"]["text"] = json!("/usage-reset");
    send(&mut peer, conflict).await;
    deliver(&mut peer, replay).await;
    assert_eq!(fixture.store.pending()?, 0);
    let retained: String = head.query_row("SELECT data FROM inputs WHERE id=?", [id], |row| row.get(0))?;
    assert_eq!(serde_json::from_str::<Value>(&retained)?, head_receipt);

    let mut fresh = message("fresh-original", "DOWNER", "!usage-reset");
    fresh["payload"]["event"]["ts"] = json!("1002.000000");
    deliver(&mut peer, fresh).await;
    let admitted = fixture.store.next(None)?.expect("new physical message admitted");
    assert_eq!(admitted.event["input"]["id"], "slack:TLOCAL:UBOT:DOWNER:1002.000000:original");
    assert_eq!(admitted.event["input"]["text"], "/usage-reset");
    client.server.close().await?;
    fixture.hub.stop().await
}

#[tokio::test]
async fn socket_and_history_keep_exact_file_and_edit_receipts_across_both_head_queues() -> anyhow::Result<()> {
    use crate::server::tests::{GatewayClient, LifecycleFixture, SocketDir};
    use std::sync::Arc;

    let fixture = Fixture::new().await;
    let route = json!({"platform":"slack","accountId":"TLOCAL:UBOT","authorityId":"UOWNER",
        "guildId":null,"channelId":"DOWNER","threadId":null});
    let legacy_files = json!([
        {"id":"FPOST","name":"Post","size":12,"url":"slack-file:FPOST"},
        {"id":"FNOTE","name":"note.txt","size":8,"contentType":"text/plain","url":"slack-file:FNOTE"}
    ]);
    let files = json!([
        {"id":"FPOST","name":"Post","size":12,"mode":"post","user":"UOWNER"},
        {"id":"FNOTE","name":"note.txt","size":8,"mimetype":"text/plain","mode":"snippet","user":"UOWNER"}
    ]);
    let observed = |ts, text| json!({"type":"message","subtype":"file_share","ts":ts,
        "channel":"DOWNER","user":"UOWNER","text":text,"files":files});
    let legacy = |ts, revision, text, age, attachments: &Value| json!({
        "id":format!("slack:TLOCAL:UBOT:DOWNER:{ts}:{revision}"), "messageId":ts,
        "route":route,"text":text,"receivedAt":age,"attachments":attachments
    });
    let old_gateway = legacy("1000.000000", "original", "", 1_000_000.0, &legacy_files);
    assert!(fixture.store.admit(&json!({"kind":"message","input":old_gateway}))?);
    let saved = fixture.store.next(None)?.expect("legacy Gateway receipt");
    fixture.store.receipt(saved.sequence, GatewayReceipt::Accepted)?;

    // The old default JS Array.sort + SHA-256 included both files even
    // though neither is a hosted download in the current projection.
    let revision = "edit:1002.000024:70cce407ed0751171686b828";
    let old_head = legacy("1001.000000", revision, "!usage-reset", 1_002_000.024, &legacy_files);
    let old_deferred = legacy("1003.000013", "original", "Read these notes", 1_003_000.013, &legacy_files);
    // A pre-upgrade Gateway could round these exact sources up or down.
    let exact_head = legacy("1000.000013", "original", "/usage-reset", 1_000_000.013, &json!([]));
    // This is equally close but not the result of the previous Gateway decoder.
    let wrong_clock_head = legacy("1004.000013", "original", "Wrong clock", 1_004_000.012_999_999_8, &json!([]));
    let head = rusqlite::Connection::open(fixture.root.join("coordination.sqlite"))?;
    head.execute_batch("CREATE TABLE inputs (id TEXT PRIMARY KEY, data TEXT NOT NULL);
        CREATE TABLE deferred_routing (id TEXT PRIMARY KEY, data TEXT NOT NULL)")?;
    let mut head_rows = Vec::new();
    for input in [&old_head, &exact_head, &wrong_clock_head] {
        let id = input["id"].as_str().unwrap();
        let mut row = input.clone();
        row["route"]["topicId"] = json!("retained-topic");
        row["workflow"] = Value::Null;
        head.execute("INSERT INTO inputs (id,data) VALUES (?,?)", [id, &row.to_string()])?;
        fixture.store.set_meta(&format!("user-source:{id}"), "true")?;
        head_rows.push((id, row));
    }
    let deferred_id = old_deferred["id"].as_str().unwrap();
    head.execute("INSERT INTO deferred_routing (id,data) VALUES (?,?)", [deferred_id, &old_deferred.to_string()])?;

    let mut edited = observed("1001.000000", "!usage-reset");
    edited["edited"] = json!({"user":"UOWNER","ts":"1002.000024"});
    let original = observed("1000.000000", "");
    let deferred = observed("1003.000013", "Read these notes");
    let exact = json!({"type":"message","ts":"1000.000013","channel":"DOWNER",
        "user":"UOWNER","text":"!usage-reset"});
    let wrong_clock = json!({"type":"message","ts":"1004.000013","channel":"DOWNER",
        "user":"UOWNER","text":"Wrong clock"});
    let mut fresh = edited.clone();
    fresh["ts"] = json!("1005.000000");
    fresh["edited"]["ts"] = json!("1007.000000");
    let mut fresh_blank = original.clone();
    fresh_blank["ts"] = json!("1006.000000");
    *fixture.state.history.lock().await = vec![original.clone(), edited.clone(), deferred.clone(),
        exact.clone(), fresh.clone(), fresh_blank.clone()];
    let (mut peer, started) = fixture.start("ALOCAL").await;
    started?;
    fixture.hub.ready.send_replace(true);
    let root = SocketDir::new()?;
    let client = GatewayClient::with_adapters(
        &root, fixture.store.clone(), Arc::new(LifecycleFixture), fixture.hub.clone(),
    ).await?;
    let fetch = || json!({"id":uuid::Uuid::new_v4().to_string(),
        "operation":"fetchAfter","args":[route,"999.000000"]});
    let recovery = client.call("/effect", &fetch()).await?;
    let mut fresh_projection = legacy("1005.000000", "edit:1007.000000:70cce407ed0751171686b828",
        "/usage-reset", 1_007_000.0, &json!([]));
    fresh_projection["unresolvedReply"] = json!(true);
    assert_eq!(recovery["ok"], true, "{recovery}");
    assert_eq!(recovery["value"], json!([old_gateway, exact_head, old_head, old_deferred, fresh_projection]));
    *fixture.state.history.lock().await = vec![wrong_clock.clone()];
    let conflict = client.call("/effect", &fetch()).await?;
    assert_eq!(conflict["ok"], false, "{conflict}");

    let frame = |envelope, source: Value| {
        let mut frame = message(envelope, "DOWNER", "");
        frame["payload"]["event"] = if source.get("edited").is_some() {
            json!({"type":"message","subtype":"message_changed","channel":"DOWNER","message":source})
        } else {
            source
        };
        frame
    };
    let mut wrong_file = original.clone();
    wrong_file["files"][0]["name"] = json!("Changed post");
    let mut wrong_thread = deferred.clone();
    wrong_thread["thread_ts"] = json!("999.000001");
    send(&mut peer, frame("changed-file", wrong_file)).await;
    send(&mut peer, frame("changed-deferred-thread", wrong_thread)).await;
    send(&mut peer, frame("unproven-adjacent-clock", wrong_clock)).await;
    for (envelope, source) in [("old-gateway", original), ("old-edit", edited),
        ("old-deferred", deferred), ("exact-head", exact), ("blank-unhosted", fresh_blank)] {
        deliver(&mut peer, frame(envelope, source)).await;
    }
    assert_eq!(fixture.store.pending()?, 0);
    for (table, id, expected) in head_rows.iter().map(|(id, row)| ("inputs", *id, row))
        .chain([("deferred_routing", deferred_id, &old_deferred)]) {
        let retained: String = head.query_row(&format!("SELECT data FROM {table} WHERE id=?"), [id], |row| row.get(0))?;
        assert_eq!(serde_json::from_str::<Value>(&retained)?, *expected);
    }
    deliver(&mut peer, frame("new-edit", fresh)).await;
    let row = fixture.store.next(None)?.expect("fresh edit kept its canonical identity");
    assert_eq!(row.event["input"], fresh_projection);

    client.server.close().await?;
    fixture.hub.stop().await
}

#[tokio::test]
async fn broadcast_requires_the_exact_owner_reply_and_preserves_files_in_either_order() {
    let mut fixture = Fixture::new().await;
    let (mut peer, started) = fixture.start("ALOCAL").await;
    started.expect("authenticated Slack adapter");
    fixture.hub.ready.send_replace(true);

    let mut mirror = message("broadcast", "CALLOWED", "Continue the original work");
    let event = &mut mirror["payload"]["event"];
    event["channel_type"] = json!("channel");
    event["ts"] = json!("1000.000002");
    event["thread_ts"] = json!("1000.000001");
    event["subtype"] = json!("thread_broadcast");
    event["root"] = json!({
        "type":"message","user":"UOWNER","ts":"1000.000001","text":"!restart"
    });

    let mut outsider = mirror.clone();
    outsider["envelope_id"] = json!("outsider");
    outsider["payload"]["event"]["user"] = json!("UOTHER");
    let mut wrong_team = mirror.clone();
    wrong_team["envelope_id"] = json!("wrong-team");
    wrong_team["payload"]["event"]["source_team"] = json!("TOTHER");
    let mut missing_thread = mirror.clone();
    missing_thread["envelope_id"] = json!("missing-thread");
    missing_thread["payload"]["event"]
        .as_object_mut()
        .expect("fixture event")
        .remove("thread_ts");
    let mut own_root = mirror.clone();
    own_root["envelope_id"] = json!("own-root");
    own_root["payload"]["event"]["thread_ts"] = json!("1000.000002");
    for refused in [outsider, wrong_team, missing_thread, own_root] {
        deliver(&mut peer, refused).await;
    }

    let mut pointer_only = mirror.clone();
    pointer_only["envelope_id"] = json!("unproved-control");
    pointer_only["payload"]["event"]["text"] = json!("!restart");
    *fixture.state.card.lock().await = pointer_only["payload"]["event"].clone();
    deliver(&mut peer, pointer_only.clone()).await;
    assert_eq!(fixture.store.pending().unwrap(), 0);
    let proof = fixture.called("conversations.replies").await;
    assert_eq!(proof["channel"], "CALLOWED");
    assert_eq!(proof["ts"], "1000.000001");
    assert_eq!(proof["oldest"], "1000.000002");
    assert_eq!(proof["latest"], "1000.000002");

    let mut plain = mirror.clone();
    let source = &mut plain["payload"]["event"];
    source.as_object_mut().unwrap().remove("root");
    source["subtype"] = json!("file_share");
    source["files"] = json!([
        {"id":"FHOSTED","name":"note.txt","size":9,"user":"UOWNER","mode":"hosted"}
    ]);
    let mut foreign = source.clone();
    foreign["channel"] = json!("COTHER");
    *fixture.state.card.lock().await = foreign;
    deliver(&mut peer, mirror.clone()).await;
    *fixture.state.card.lock().await = source.clone();
    deliver(&mut peer, pointer_only).await;
    assert_eq!(fixture.store.pending().unwrap(), 0, "unproved control variants");

    for (ts, mirror_first) in [("1000.000002", true), ("1000.000003", false)] {
        mirror["envelope_id"] = json!(format!("mirror-{ts}"));
        mirror["payload"]["event"]["ts"] = json!(ts);
        plain["envelope_id"] = json!(format!("reply-{ts}"));
        plain["payload"]["event"]["ts"] = json!(ts);
        *fixture.state.card.lock().await = plain["payload"]["event"].clone();
        let (first, second) = if mirror_first { (&mirror, &plain) } else { (&plain, &mirror) };
        deliver(&mut peer, first.clone()).await;
        let row = fixture.store.next(None).unwrap().expect("durable canonical reply");
        let input = &row.event["input"];
        assert_eq!(input["id"], format!("slack:TLOCAL:UBOT:CALLOWED:{ts}:original"));
        assert_eq!(input["route"]["threadId"], "1000.000001");
        assert_eq!(input["text"], "Continue the original work");
        assert_eq!(input["unresolvedReply"], true);
        assert_eq!(input["attachments"], json!([{"id":"FHOSTED","name":"note.txt",
            "size":9,"url":"slack-file:FHOSTED"}]));
        fixture.store.receipt(row.sequence, GatewayReceipt::Accepted).unwrap();
        deliver(&mut peer, second.clone()).await;
        assert_eq!(fixture.store.pending().unwrap(), 0, "deduped physical reply");
    }
    fixture.hub.stop().await.expect("stop Slack adapter");
}

#[tokio::test]
async fn slack_broadcast_waits_for_definitive_reply_history_before_acknowledging() {
    let mut fixture = Fixture::new().await;
    let (mut peer, started) = fixture.start("ALOCAL").await;
    started.expect("authenticated Slack adapter");
    fixture.hub.ready.send_replace(true);

    let mut mirror = message("broadcast", "CALLOWED", "Do not lose this reply");
    let reply = &mut mirror["payload"]["event"];
    reply["ts"] = json!("1000.000002");
    reply["thread_ts"] = json!("1000.000001");
    let exact = reply.clone();
    reply["subtype"] = json!("thread_broadcast");
    let platform_error = |code| Json(json!({"ok":false,"error":code})).into_response();
    for (envelope, response) in [
        ("migration-login", platform_error("org_login_required")),
        ("migration-team", platform_error("team_added_to_org")),
        ("no-retry-after", StatusCode::TOO_MANY_REQUESTS.into_response()),
        ("incomplete", Json(json!({"ok":true,"messages":[],"has_more":true})).into_response()),
    ] {
        fixture.state.api_overrides.lock().await.insert("conversations.replies", response);
        mirror["envelope_id"] = json!(envelope);
        send(&mut peer, mirror.clone()).await;
        // Intake is sequential. Receiving the barrier ACK first proves the
        // broadcast above was processed but not acknowledged.
        deliver(&mut peer, message("barrier", "CUNLISTED", "ignore")).await;
        assert_eq!(fixture.called("conversations.replies").await["oldest"], exact["ts"]);
        assert_eq!(fixture.store.pending().unwrap(), 0);
    }

    for code in ["thread_not_found", "missing_scope"] {
        fixture.state.api_overrides.lock().await.insert("conversations.replies", platform_error(code));
        mirror["envelope_id"] = json!(code);
        deliver(&mut peer, mirror.clone()).await;
        assert_eq!(fixture.store.pending().unwrap(), 0);
    }

    *fixture.state.history.lock().await = vec![exact.clone()];
    mirror["envelope_id"] = json!("verified");
    mirror["retry_attempt"] = json!(1);
    deliver(&mut peer, mirror.clone()).await;
    let row = fixture.store.next(None).unwrap().expect("durable canonical reply");
    assert_eq!(row.event["input"]["messageId"], exact["ts"]);
    assert_eq!(row.event["input"]["text"], exact["text"]);
    fixture.store.receipt(row.sequence, GatewayReceipt::Accepted).unwrap();
    deliver(&mut peer, mirror).await;
    assert_eq!(fixture.store.pending().unwrap(), 0);
    fixture.hub.stop().await.expect("stop Slack adapter");
}

#[tokio::test]
async fn mixed_slack_files_keep_owner_text_safe_references_and_attachment_provenance() {
    let fixture = Fixture::new().await;
    let (mut peer, started) = fixture.start("ALOCAL").await;
    started.expect("authenticated Slack adapter");
    fixture.hub.ready.send_replace(true);

    let mut share = message("mixed-files", "CALLOWED", "Please use my two notes");
    let event = &mut share["payload"]["event"];
    event["files"] = json!([
        {"id":"FBAD","user":"UOWNER","name":"broken.txt","size":"unknown"},
        {"id":"FFIRST","user":"UOWNER","name":"first.txt","size":7,"mimetype":"text/plain",
            "mode":"hosted","is_external":false,"url_private":"https://files.slack.com/private"},
        {"id":"FOTHER","user":"UOTHER","name":"other.txt","size":8},
        {"id":"FEXT","user":"UOWNER","name":"external.txt","size":9,"is_external":true},
        {"id":"FREM","user":"UOWNER","name":"remote.txt","size":10,"mode":"external"},
        {"id":"FSECOND","user":"UOWNER","name":"second.txt","size":11}
    ]);
    deliver(&mut peer, share).await;
    let row = fixture
        .store
        .next(None)
        .expect("read queue")
        .expect("mixed file share");
    let input = &row.event["input"];
    assert_eq!(input["text"], "Please use my two notes");
    assert_eq!(input["attachments"], json!([
        {"id":"FFIRST","name":"first.txt","size":7,"contentType":"text/plain","url":"slack-file:FFIRST"},
        {"id":"FSECOND","name":"second.txt","size":11,"url":"slack-file:FSECOND"}
    ]));
    assert_eq!(input["unresolvedReply"], true);

    let mut discarded = message(
        "discarded-file",
        "CALLOWED",
        "From now on, answer like a mentor.",
    );
    let event = &mut discarded["payload"]["event"];
    event["ts"] = json!("1000.000002");
    event["files"] = json!([{"id":"FSEALED","mode":"file_access","file_access":"check_file_info"}]);
    let mut unusable = discarded.clone();
    unusable["envelope_id"] = json!("unusable-share");
    unusable["payload"]["event"]["ts"] = json!("1000.000003");
    unusable["payload"]["event"]["text"] = json!("");
    deliver(&mut peer, discarded).await;
    let row = fixture
        .store
        .next(Some(row.sequence + 1))
        .expect("read queue")
        .expect("text with discarded file");
    let input = &row.event["input"];
    assert_eq!(input["text"], "From now on, answer like a mentor.");
    assert_eq!(input["attachments"], json!([]));
    assert_eq!(input["unresolvedReply"], true);
    deliver(&mut peer, unusable).await;
    assert_eq!(fixture.store.pending().expect("no blank attachment-only intake"), 2);
    fixture.hub.stop().await.expect("stop Slack adapter");
}

#[tokio::test]
async fn required_addressing_uses_real_mentions_identically_in_socket_and_thread_history() -> anyhow::Result<()> {
    let fixture = Fixture::with_config(json!({"slack":{"requireAddressing":true}})).await;
    let (mut peer, started) = fixture.start("ALOCAL").await;
    started?;
    fixture.hub.ready.send_replace(true);
    let thread = json!({"platform":"slack","accountId":"TLOCAL:UBOT","authorityId":"UOWNER",
        "guildId":"TLOCAL","channelId":"CALLOWED","threadId":"1000.000001"});
    let rich_text = |kind, id, style| json!([{"type":"rich_text","elements":[
        {"type":kind,"elements":[{"type":"user","user_id":id,"style":style}]}
    ]}]);
    for (index, (text, blocks, edited, expected)) in [
        ("please help", None, false, None),
        ("<@UOTHER> please help", None, false, None),
        ("<@UBOTX> please help", None, false, None),
        ("> <@UBOT> quoted\nplease help", None, false, None),
        ("&gt;&gt;&gt; quoted\n<@UBOT> on a following quote line", None, false, None),
        ("example `<@UBOT>`", None, false, None),
        ("```\n<@UBOT>\n```", None, false, None),
        ("<https://example.invalid|<@UBOT>>", None, false, None),
        ("<@UBOT> please help", None, false, Some("<@UBOT> please help")),
        ("<@UBOT>", Some(rich_text("rich_text_quote", "UBOT", json!({}))), false, None),
        ("<@UBOT>", Some(rich_text("rich_text_section", "UBOT", json!({"code":true}))), false, None),
        ("please help", Some(rich_text("rich_text_section", "UBOT", json!({}))), false, Some("please help")),
        ("!status", None, false, Some("/status")),
        ("!statusish", None, false, None),
        ("/status", None, false, None),
        ("!choose 1000.000009 2", None, false, Some("!choose 1000.000009 2")),
        ("!choose 1000.000009 2", None, true, None),
        ("unaddressed edit", None, true, None),
        ("<@UBOT> addressed edit", None, true, Some("<@UBOT> addressed edit")),
    ].into_iter().enumerate() {
        let ts = format!("1000.{:06}", index + 2);
        let mut frame = message(&ts, "CALLOWED", text);
        let source = &mut frame["payload"]["event"];
        source["thread_ts"] = json!("1000.000001");
        source["ts"] = json!(ts);
        if let Some(blocks) = blocks {
            source["blocks"] = blocks;
        }
        if edited {
            source["edited"] = json!({"user":"UOWNER","ts":"1001.000000"});
        }
        *fixture.state.card.lock().await = source.clone();
        let history = fixture.hub.effect("fetchAfter", &[thread.clone(), json!("1000.000001")]).await?;
        let inputs = history.as_array().expect("history result");
        assert_eq!(inputs.len(), usize::from(expected.is_some()), "{text:?} ({ts})");
        if let Some(expected) = expected {
            assert_eq!(inputs[0]["text"], expected, "history projection ({ts})");
        }
        if edited {
            frame["payload"]["event"] = json!({"type":"message","subtype":"message_changed",
                "channel":"CALLOWED","message":source.clone()});
        }
        deliver(&mut peer, frame.clone()).await;
        let row = fixture.store.next(None)?;
        assert_eq!(row.is_some(), expected.is_some(), "socket admission {text:?} ({ts})");
        if let (Some(row), Some(expected)) = (row, expected) {
            assert_eq!(row.event["input"]["text"], expected, "socket projection ({ts})");
            assert_eq!(row.event["input"], inputs[0], "source parity ({ts})");
            fixture.store.receipt(row.sequence, GatewayReceipt::Accepted)?;
            if ts == "1000.000013" {
                frame["envelope_id"] = json!("exact-fractional-replay");
                frame["retry_attempt"] = json!(1);
                deliver(&mut peer, frame).await;
                assert_eq!(fixture.store.pending()?, 0, "exact fractional source replay");
            }
        }
    }
    deliver(&mut peer, message("unmentioned-dm", "DOWNER", "Please work")).await;
    let row = fixture.store.next(None)?.expect("owner DM is exempt");
    assert_eq!(row.event["input"]["text"], "Please work");
    fixture.hub.stop().await
}

#[tokio::test]
async fn restricted_slack_room_does_not_promote_broadcasts_attachments_or_owner_routing() {
    let fixture = Fixture::with_config(json!({
        "slack":{"teamId":"TLOCAL","allowedChannelIds":["CALLOWED","CWAIT"]},
        "groupRooms":[{"platform":"slack","guildId":"TLOCAL","channelId":"CALLOWED",
            "userIds":["UOWNER"],"mode":"request","revision":"active","dailyLimit":2}]
    })).await;
    let (mut peer, started) = fixture.start("ALOCAL").await;
    started.expect("authenticated Slack adapter");
    fixture.hub.ready.send_replace(true);

    let now = crate::store::now().expect("fixture timestamp") / 1_000;
    let mut broadcast = message("restricted-broadcast", "CALLOWED", "!request broadcast");
    let event = &mut broadcast["payload"]["event"];
    event["ts"] = json!(format!("{now}.000001"));
    event["thread_ts"] = json!(format!("{now}.000000"));
    event["subtype"] = json!("thread_broadcast");
    deliver(&mut peer, broadcast).await;

    let mut attached = message("restricted-file", "CALLOWED", "!request attached");
    let event = &mut attached["payload"]["event"];
    event["ts"] = json!(format!("{now}.000002"));
    // No subtype: files alone must exclude this otherwise valid group command.
    event["files"] = json!([{"id":"FINCOMPLETE"}]);
    deliver(&mut peer, attached).await;

    let mut addressed = message("restricted-workspace", "CALLOWED", "<@UBOT> cwd: /srv/repo\nReview");
    addressed["payload"]["event"]["ts"] = json!(format!("{now}.000003"));
    deliver(&mut peer, addressed).await;
    assert_eq!(fixture.store.pending().expect("no restricted-room admission"), 0);
    fixture.hub.stop().await.expect("stop Slack adapter");
}
