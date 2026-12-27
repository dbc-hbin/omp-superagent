use super::*;
use rusqlite::Connection;

fn update(id: u64, message: u64) -> Value {
    json!({"update_id":id,"message":{"message_id":message,"date":100,"chat":group(),
        "message_thread_id":7,"from":{"id":42,"is_bot":false},"text":format!("message {message}")}})
}

#[tokio::test]
async fn sdk_stop_during_uncommitted_batch_does_not_ack_or_remove_a_webhook() -> Result<()> {
    let mut fixture = Fixture::start().await?;
    let sdk = crate::sdk::Client::start("telegram",
        json!({"token":"900:LOCAL_TEST_ONLY","testRoot":fixture.base})).await?;
    let mut events = sdk.events().await?;
    sdk.call("start", Value::Null).await.map_err(|_| anyhow::anyhow!("SDK did not start"))?;
    let cursor = timeout(WAIT, events.recv()).await?.context("SDK cursor request")?;
    assert_eq!(cursor["method"], "cursor");
    sdk.reply(&cursor["id"], Ok(json!({"offset":8,"timeout":30,"limit":100}))).await
        .map_err(|_| anyhow::anyhow!("SDK cursor reply"))?;
    let (poll, answer) = fixture.poll().await?;
    assert_eq!(poll["offset"], 8);
    answer.send(json!([update(8, 10)])).expect("SDK poll receiver");
    let batch = timeout(WAIT, events.recv()).await?.context("SDK admission request")?;
    assert_eq!(batch["method"], "batch");
    assert_eq!(batch["body"]["updates"][0]["update_id"], 8);
    // Leave admission unresolved, as after an aborted native transaction.
    timeout(WAIT, sdk.call("stop", Value::Null)).await?
        .map_err(|_| anyhow::anyhow!("SDK stop did not cancel pending admission"))?;
    assert_eq!(fixture.request_count("getUpdates"), 1);
    assert!(fixture.requests("deleteWebhook").is_empty());
    assert!(fixture.store.get_meta("telegram:900:offset")?.is_none());
    assert_eq!(fixture.store.pending()?, 0);
    sdk.close().await;
    fixture.hub.stop().await?;
    Ok(())
}

#[tokio::test]
async fn sdk_child_exit_resumes_the_committed_cursor_and_admits_new_input_once() -> Result<()> {
    let mut captured = None;
    let mut fixture = Fixture::start_prepared(&json!({"telegram":{}}), |adapter| {
        captured = Some(adapter.core.clone());
        Ok(())
    }).await?;
    let core = captured.context("fixture Telegram core")?;
    let original = core.api.sdk().await.map_err(|_| anyhow::anyhow!("original SDK"))?;
    fixture.hub.ready.send_replace(true);
    let (_, answer) = fixture.poll().await?;
    answer.send(json!([update(8, 10)])).expect("first SDK poll");
    let (committed, pending) = fixture.poll().await?;
    assert_eq!(committed["offset"], 9);
    assert_eq!(fixture.take_event("expected durable event")?["input"]["messageId"], "10");
    let authentications = fixture.request_count("getMe");
    fixture.remote.auth_failure.store(true, Ordering::Relaxed);
    nix::sys::signal::kill(nix::unistd::Pid::from_raw(original.pid() as i32), nix::sys::signal::Signal::SIGKILL)?;
    drop(pending);
    let (resumed, answer) = fixture.poll().await?;
    assert_eq!(fixture.request_count("getMe"), authentications + 2, "native Bot.init retries the temporary authentication outage");
    assert!(!fixture.remote.auth_failure.load(Ordering::Relaxed));
    assert_eq!(resumed["offset"], 9);
    assert_ne!(core.api.sdk().await.map_err(|_| anyhow::anyhow!("replacement SDK"))?.pid(), original.pid());
    answer.send(json!([update(9, 11), update(10, 11)])).expect("replacement SDK poll");
    let (acknowledged, _pending) = fixture.poll().await?;
    assert_eq!(acknowledged["offset"], 11);
    assert_eq!(fixture.take_event("expected durable event")?, json!({"kind":"reconnect"}));
    assert_eq!(fixture.take_event("expected durable event")?["input"]["messageId"], "11");
    assert_eq!(fixture.store.pending()?, 0);
    assert_eq!(fixture.remote.card_writes.load(Ordering::Relaxed), 0);
    fixture.hub.stop().await?;
    Ok(())
}

#[tokio::test]
async fn poll_and_admission_failures_replay_the_same_cursor_once_after_restart() -> Result<()> {
    let mut fixture = Fixture::start_prepared(&json!({"telegram":{}}), |adapter| {
        adapter.core.ctx.set_meta("telegram:900:offset", "8")?;
        adapter.core.ctx.set_meta("telegram:900:observed-at", &crate::store::now()?.to_string())
    }).await?;
    fixture.hub.ready.send_replace(true);
    let (first, reply) = fixture.poll().await?;
    assert_eq!(first["offset"], 8);
    drop(reply); // The real HTTP endpoint returns 503 before any update is admitted.
    let (retry, reply) = fixture.poll().await?;
    assert_eq!(retry["offset"], 8);
    assert_eq!(fixture.store.pending()?, 0);
    reply.send(json!([update(8, 10)])).expect("poll receiver");
    let (next, reply) = fixture.poll().await?;
    assert_eq!(next["offset"], 9);
    assert_eq!(fixture.take_event("expected durable event")?, json!({"kind":"reconnect"}));
    assert_eq!(fixture.take_event("expected durable event")?["input"]["messageId"], "10");
    assert_eq!(fixture.store.pending()?, 0);

    let database = Connection::open(fixture._scratch.0.join("coordination.sqlite"))?;
    database.execute_batch("CREATE TRIGGER fail_message BEFORE INSERT ON gateway_events BEGIN SELECT RAISE(ABORT, 'private admission failure'); END;")?;
    reply.send(json!([update(9, 11)])).expect("poll receiver");
    let (held, pending) = fixture.poll().await?;
    assert_eq!(held["offset"], 9);
    assert_eq!(fixture.store.get_meta("telegram:900:offset")?.as_deref(), Some("9"));
    assert_eq!(fixture.store.pending()?, 0);
    fixture.hub.stop().await?;
    drop(pending);
    database.execute_batch("DROP TRIGGER fail_message;")?;
    fixture.hub = test_hub(&fixture.store, &fixture.base).await?;
    fixture.hub.ready.send_replace(true);
    let (resumed, reply) = fixture.poll().await?;
    assert_eq!(resumed["offset"], 9);
    reply.send(json!([update(9, 11), update(10, 11)])).expect("poll receiver");
    let (acked, _pending) = fixture.poll().await?;
    assert_eq!(acked["offset"], 11);
    let event = fixture.take_event("expected durable event")?;
    assert_eq!(event["kind"], "message");
    assert_eq!(event["input"]["messageId"], "11");
    assert_eq!(event["input"]["route"], route());
    assert_eq!(fixture.store.pending()?, 0);
    assert_eq!(fixture.requests("getUpdates").iter().map(|body| body["offset"].clone()).collect::<Vec<_>>(),
        vec![json!(8), json!(8), json!(9), json!(9), json!(9), json!(11)]);
    assert!(fixture.requests("deleteWebhook").is_empty());
    fixture.hub.stop().await
}

#[tokio::test]
async fn a_live_poll_expires_its_cursor_and_deduplicates_the_lower_update_sequence() -> Result<()> {
    let mut fixture = Fixture::start_prepared(&json!({"telegram":{}}), |adapter| {
        adapter.core.ctx.set_meta("telegram:900:offset", "900001")
    }).await?;
    fixture.hub.ready.send_replace(true);
    let (unaged, reply) = fixture.poll().await?;
    assert!(unaged.get("offset").is_none());
    reply.send(json!([update(900001, 10)])).expect("poll receiver");
    let (fresh, reply) = fixture.poll().await?;
    assert_eq!(fresh["offset"], 900002);
    fixture.store.set_meta("telegram:900:observed-at",
        &(crate::store::now()? - 24 * 60 * 60 * 1000 - 1).to_string())?;
    reply.send(json!([])).expect("poll receiver");
    let (expired, reply) = fixture.poll().await?;
    assert!(expired.get("offset").is_none());
    let observed = crate::store::now()?;
    reply.send(json!([update(7, 10), update(8, 11)])).expect("poll receiver");
    let (acked, _pending) = fixture.poll().await?;
    assert_eq!(acked["offset"], 9);
    assert_eq!(fixture.store.get_meta("telegram:900:offset")?.as_deref(), Some("9"));
    assert!(fixture.store.get_meta("telegram:900:observed-at")?.context("fresh observation")?.parse::<i64>()? >= observed);
    assert_eq!([fixture.take_event("expected durable event")?["input"]["messageId"].clone(), fixture.take_event("expected durable event")?["input"]["messageId"].clone()],
        [json!("10"), json!("11")]);
    assert_eq!(fixture.store.pending()?, 0);
    fixture.hub.stop().await
}
