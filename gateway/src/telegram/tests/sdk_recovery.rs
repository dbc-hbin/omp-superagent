use super::*;
use crate::store::GatewayReceipt;
use rusqlite::Connection;

fn requests(fixture: &Fixture, method: &str) -> Vec<Value> {
    fixture.remote.requests.lock().unwrap().iter()
        .filter(|(name, _)| name == method).map(|(_, body)| body.clone()).collect()
}

fn update(id: u64, message: u64) -> Value {
    json!({"update_id":id,"message":{"message_id":message,"date":100,"chat":group(),
        "message_thread_id":7,"from":{"id":42,"is_bot":false},"text":format!("message {message}")}})
}

fn take_event(fixture: &Fixture) -> Result<Value> {
    let event = fixture.store.next(None)?.context("expected durable event")?;
    fixture.store.receipt(event.sequence, GatewayReceipt::Accepted)?;
    Ok(event.event)
}

fn approval() -> Value {
    json!({"id":"recovery","target":"main","generation":3,"requestId":"original-native-request",
        "route":route(),"request":{"method":"confirm","title":"Original","message":"Proceed?"},
        "state":"pending","remoteId":null})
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
    assert_eq!(requests(&fixture, "getUpdates").len(), 1);
    assert!(requests(&fixture, "deleteWebhook").is_empty());
    assert!(fixture.store.get_meta("telegram:900:offset")?.is_none());
    assert_eq!(fixture.store.pending()?, 0);
    sdk.close().await;
    fixture.hub.stop().await?;
    Ok(())
}

#[tokio::test]
async fn sdk_child_exit_resumes_the_committed_cursor_and_admits_new_input_once() -> Result<()> {
    let mut fixture = Fixture::start().await?;
    fixture.hub.stop().await?;
    let mut captured = None;
    let hub = Hub::with_factory(&json!({"telegram":{}}), fixture.store.clone(), |_, _, context| {
        let adapter = Telegram::test_instance(context, &fixture.base)?;
        captured = Some(adapter.core.clone());
        Ok(Box::new(adapter))
    })?;
    hub.start().await?;
    fixture.hub = hub;
    let core = captured.context("fixture Telegram core")?;
    let original = core.api.sdk().await.map_err(|_| anyhow::anyhow!("original SDK"))?;
    fixture.hub.ready.send_replace(true);
    let (_, answer) = fixture.poll().await?;
    answer.send(json!([update(8, 10)])).expect("first SDK poll");
    let (committed, pending) = fixture.poll().await?;
    assert_eq!(committed["offset"], 9);
    assert_eq!(take_event(&fixture)?["input"]["messageId"], "10");
    let authentications = requests(&fixture, "getMe").len();
    fixture.remote.auth_failure.store(true, Ordering::Relaxed);
    nix::sys::signal::kill(nix::unistd::Pid::from_raw(original.pid() as i32), nix::sys::signal::Signal::SIGKILL)?;
    drop(pending);
    let (resumed, answer) = fixture.poll().await?;
    assert_eq!(requests(&fixture, "getMe").len(), authentications + 2, "native Bot.init retries the temporary authentication outage");
    assert!(!fixture.remote.auth_failure.load(Ordering::Relaxed));
    assert_eq!(resumed["offset"], 9);
    assert_ne!(core.api.sdk().await.map_err(|_| anyhow::anyhow!("replacement SDK"))?.pid(), original.pid());
    answer.send(json!([update(9, 11), update(10, 11)])).expect("replacement SDK poll");
    let (acknowledged, _pending) = fixture.poll().await?;
    assert_eq!(acknowledged["offset"], 11);
    assert_eq!(take_event(&fixture)?, json!({"kind":"reconnect"}));
    assert_eq!(take_event(&fixture)?["input"]["messageId"], "11");
    assert_eq!(fixture.store.pending()?, 0);
    assert_eq!(fixture.remote.card_writes.load(Ordering::Relaxed), 0);
    fixture.hub.stop().await?;
    Ok(())
}

#[tokio::test]
async fn poll_and_admission_failures_replay_the_same_cursor_once_after_restart() -> Result<()> {
    let mut fixture = Fixture::start().await?;
    fixture.hub.stop().await?;
    fixture.store.set_meta("telegram:900:offset", "8")?;
    fixture.store.set_meta("telegram:900:observed-at", &crate::store::now()?.to_string())?;
    fixture.hub = test_hub(&fixture.store, &fixture.base).await?;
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
    assert_eq!(take_event(&fixture)?, json!({"kind":"reconnect"}));
    assert_eq!(take_event(&fixture)?["input"]["messageId"], "10");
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
    let event = take_event(&fixture)?;
    assert_eq!(event["kind"], "message");
    assert_eq!(event["input"]["messageId"], "11");
    assert_eq!(event["input"]["route"], route());
    assert_eq!(fixture.store.pending()?, 0);
    assert_eq!(requests(&fixture, "getUpdates").iter().map(|body| body["offset"].clone()).collect::<Vec<_>>(),
        vec![json!(8), json!(8), json!(9), json!(9), json!(9), json!(11)]);
    assert!(requests(&fixture, "deleteWebhook").is_empty());
    fixture.hub.stop().await
}

#[tokio::test]
async fn a_live_poll_expires_its_cursor_and_deduplicates_the_lower_update_sequence() -> Result<()> {
    let mut fixture = Fixture::start().await?;
    fixture.hub.stop().await?;
    fixture.store.set_meta("telegram:900:offset", "900001")?;
    fixture.hub = test_hub(&fixture.store, &fixture.base).await?;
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
    assert_eq!([take_event(&fixture)?["input"]["messageId"].clone(), take_event(&fixture)?["input"]["messageId"].clone()],
        [json!("10"), json!("11")]);
    assert_eq!(fixture.store.pending()?, 0);
    fixture.hub.stop().await
}

#[tokio::test]
async fn restart_callbacks_wait_for_reconciliation_and_stopped_or_failed_startup_stays_closed() -> Result<()> {
    let mut fixture = Fixture::start().await?;
    let mut original = approval();
    original["route"] = json!({"platform":"telegram","accountId":"900","authorityId":"42",
        "guildId":null,"channelId":"42","threadId":null,"topicId":"original-topic"});
    original["remoteId"] = fixture.hub.effect("showApproval", &[original.clone()]).await?;
    let card = fixture.remote.card.lock().unwrap().clone().context("original card")?;
    let callback = json!({"update_id":1,"callback_query":{"id":"queued-before-ready",
        "from":{"id":42,"is_bot":false},"data":card["reply_markup"]["inline_keyboard"][0][0]["callback_data"],
        "message":card}});
    fixture.hub.stop().await?;
    fixture.remote.responses.lock().unwrap().insert("getUpdates".into(), json!({"ok":true,"result":[callback.clone()]}));
    fixture.hub = test_hub(&fixture.store, &fixture.base).await?;
    assert!(requests(&fixture, "getUpdates").is_empty());
    assert_eq!(fixture.hub.effect("showApproval", &[original.clone()]).await?, original["remoteId"]);
    assert!(requests(&fixture, "getUpdates").is_empty());
    assert!(requests(&fixture, "answerCallbackQuery").is_empty());
    assert!(fixture.store.get_meta("telegram:900:offset")?.is_none());
    assert_eq!(fixture.store.pending()?, 0);

    fixture.hub.ready.send_replace(true);
    let feedback = fixture.callback_feedback("queued-before-ready", false).await?;
    fixture.remote.responses.lock().unwrap().remove("getUpdates");
    assert!(fixture.store.get_meta("telegram:900:offset")?.is_none());
    assert_eq!(take_event(&fixture)?, json!({"kind":"answer","approvalId":"recovery",
        "route":original["route"],"response":{"confirmed":true}}));
    feedback.send(json!(true)).expect("callback receiver");
    let (acked, reply) = fixture.poll().await?;
    assert_eq!(acked["offset"], 2);
    let mut duplicate = callback;
    duplicate["update_id"] = json!(2);
    reply.send(json!([duplicate])).expect("poll receiver");
    let (acked, pending) = fixture.poll().await?;
    assert_eq!(acked["offset"], 3);
    assert_eq!(fixture.store.pending()?, 0);
    assert_eq!(requests(&fixture, "answerCallbackQuery").len(), 1);
    assert_eq!(requests(&fixture, "sendMessage").len(), 1);
    fixture.hub.stop().await?;
    drop(pending);

    fixture.hub = test_hub(&fixture.store, &fixture.base).await?;
    let polls = requests(&fixture, "getUpdates").len();
    fixture.hub.stop().await?;
    fixture.hub.ready.send_replace(true);
    tokio::task::yield_now().await;
    assert_eq!(requests(&fixture, "getUpdates").len(), polls);
    assert!(fixture.calls.try_recv().is_err());

    let mut captured = None;
    let hub = Hub::with_factory(&json!({"telegram":{}}), fixture.store.clone(), |_, _, ctx| {
        let adapter = Telegram::test_instance(ctx, &fixture.base)?;
        captured = Some(adapter.core.clone());
        Ok(Box::new(adapter))
    })?;
    let core = captured.context("native poll core")?;
    let cursor = super::super::poll::Cursor::load(&core.ctx, 900)?;
    drop(hub); // A closed readiness sender is the native reconciliation failure.
    let (_stop, signal) = watch::channel(false);
    timeout(WAIT, super::super::poll::run(core, cursor, signal)).await?;
    assert_eq!(requests(&fixture, "getUpdates").len(), polls);
    assert_eq!(fixture.store.get_meta("telegram:900:offset")?.as_deref(), Some("3"));
    assert_eq!(fixture.store.pending()?, 0);
    Ok(())
}

#[tokio::test]
async fn dismissing_only_the_durable_card_cannot_reopen_a_queued_answer() -> Result<()> {
    let mut fixture = Fixture::start().await?;
    let mut original = approval();
    original["remoteId"] = fixture.hub.effect("showApproval", &[original.clone()]).await?;
    fixture.hub.stop().await?;
    let answer = json!({"kind":"answer","approvalId":"recovery","route":route(),"response":{"confirmed":true}});
    assert!(fixture.store.admit(&answer)?);
    fixture.hub = test_hub(&fixture.store, &fixture.base).await?;
    fixture.hub.effect("dismissApproval", &[original.clone()]).await?;
    fixture.hub.stop().await?;
    fixture.hub = test_hub(&fixture.store, &fixture.base).await?;
    let error = fixture.hub.effect("showApproval", &[original]).await.expect_err("a dismissed card stays closed");
    assert_eq!(error.certainty, "uncertain");
    assert_eq!(requests(&fixture, "sendMessage").len(), 1);
    assert!(requests(&fixture, "editMessageText").is_empty());
    assert_eq!(requests(&fixture, "editMessageReplyMarkup").len(), 1);
    assert!(requests(&fixture, "answerCallbackQuery").is_empty());
    assert_eq!(fixture.remote.card.lock().unwrap().as_ref().context("closed card")?["reply_markup"]["inline_keyboard"], json!([]));
    assert_eq!(take_event(&fixture)?, answer);
    assert_eq!(fixture.store.pending()?, 0);
    fixture.hub.stop().await
}
