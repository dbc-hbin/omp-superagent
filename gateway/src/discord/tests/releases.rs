use super::{*, addressing_recovery_tests::assert_checkpoint, addressing_tests::start};
use crate::release::{COMMAND, Target};
use rusqlite::Connection;

fn target() -> Target {
    Target { version: "4294967295.1.2".to_owned(), sha256: "ae".repeat(32) }
}

fn fresh_id(increment: u64) -> String {
    interaction_id(0, increment)
}

fn interaction_id(age_ms: i64, increment: u64) -> String {
    let sent = crate::store::now().unwrap() - age_ms;
    (model::snowflake_before(sent * 1000).unwrap() + increment).to_string()
}

fn control(notice: &Value) -> &Value {
    &notice["components"][0]["components"][0]
}

fn selection_key(control: &Value) -> String {
    format!("discord:release:selection:{}", control["custom_id"].as_str().unwrap())
}

fn selection(id: &str, control: &Value, message: &Value) -> Value {
    let mut payload = interaction(id, 3, json!({
        "custom_id": control["custom_id"], "component_type": 3,
        "values": [control["options"][0]["value"]],
    }));
    payload["message"] = message.clone();
    payload
}

#[tokio::test]
async fn discord_release_notice_without_opt_in_is_owner_dm_only_and_posted_once() {
    let temporary = Temp::new();
    let store = Arc::new(Store::open(&temporary.0).unwrap());
    let (hub, ws, mut observed, _, server, responses, state) =
        discord_fixture_with_store(json!({"discord":{}}), &store).await;
    let _socket = start(&hub, &ws, false).await;
    for invalid in [
        json!({"id":"88","type":0,"guild_id":"77"}),
        json!({"id":"98","type":3,"recipients":[{"id":"42"},{"id":"43"}]}),
        json!({"id":"99","type":1,"recipients":[{"id":"43"}]}),
    ] {
        responses.lock().unwrap().insert("/users/@me/channels".into(), (StatusCode::OK, invalid));
        assert!(state.notify_release(target()).await.is_err());
        assert_eq!(received(&mut observed, "/users/@me/channels").await["recipient_id"], "42");
        assert!(observed.try_recv().is_err(), "never post to an unverified destination");
    }
    responses.lock().unwrap().remove("/users/@me/channels");
    state.notify_release(target()).await.unwrap();
    assert_eq!(received(&mut observed, "/users/@me/channels").await["recipient_id"], "42");
    let notice = received(&mut observed, "/channels/99/messages").await;
    let text = notice["content"].as_str().unwrap();
    assert!(text.contains("https://github.com/dbc-hbin/omp-superagent/releases/tag/v4294967295.1.2"));
    assert!(text.contains("local update runbook"));
    assert!(notice.get("components").is_none());
    assert_eq!(notice["allowed_mentions"]["parse"], json!([]));
    state.notify_release(target()).await.unwrap();
    assert!(observed.try_recv().is_err(), "no later post for the same instance/version");
    assert_eq!(store.pending().unwrap(), 0);
    hub.stop().await.unwrap();
    server.abort();
}

#[tokio::test]
async fn discord_release_does_not_retry_an_uncertain_notice_or_infer_an_offer() {
    let temporary = Temp::new();
    let store = Arc::new(Store::open(&temporary.0).unwrap());
    let policy = json!({"discord":{"releaseUpdates":true}});
    let (hub, ws, mut observed, _, server, responses, state) =
        discord_fixture_with_store(policy.clone(), &store).await;
    let _socket = start(&hub, &ws, false).await;
    responses.lock().unwrap().insert("/channels/99/messages".into(), (StatusCode::SERVICE_UNAVAILABLE, Value::Null));
    assert_eq!(state.notify_release(target()).await.unwrap_err().certainty, "uncertain");
    received(&mut observed, "/users/@me/channels").await;
    let notice = received(&mut observed, "/channels/99/messages").await;
    let control = &notice["components"][0]["components"][0];
    let possible_delivery = json!({"id":"700","channel_id":"99","author":{"id":"71","bot":true},"components":notice["components"]});
    state.interaction(selection(&fresh_id(1), control, &possible_delivery), true, true).await.unwrap();
    assert_eq!(state.notify_release(target()).await.unwrap(), None);
    assert!(observed.try_recv().is_err());
    assert_eq!(store.pending().unwrap(), 0);
    hub.stop().await.unwrap();
    server.abort();
    drop((state, hub, store));

    let store = Arc::new(Store::open(&temporary.0).unwrap());
    let (hub, ws, mut observed, _, server, _, state) = discord_fixture_with_store(policy, &store).await;
    let _socket = start(&hub, &ws, false).await;
    assert_eq!(state.notify_release(target()).await.unwrap(), None);
    state.interaction(selection(&fresh_id(2), control, &possible_delivery), true, true).await.unwrap();
    assert!(observed.try_recv().is_err(), "an uncertain POST never permits replay or selection after a restart");
    assert_eq!(store.pending().unwrap(), 0);
    hub.stop().await.unwrap();
    server.abort();
}

#[tokio::test]
async fn discord_release_429_waits_and_retries_only_the_rejected_notice_after_restart() {
    const CARD_POST: &str = "discord:release:cooldown:card-post";
    let temporary = Temp::new();
    let store = Arc::new(Store::open(&temporary.0).unwrap());
    let policy = json!({"discord":{"releaseUpdates":true}});
    let (release_429, gate) = oneshot::channel();
    let receipts = Arc::new(SyncMutex::new(VecDeque::from([DmPostReceipt::Held("700", gate)])));
    let (hub, ws, mut observed, _, server, responses, state) = discord_fixture_with_dm_receipts(policy.clone(), &store, receipts).await;
    let mut socket = start(&hub, &ws, false).await;
    responses.lock().unwrap().insert("/channels/99/messages".into(), (
        StatusCode::TOO_MANY_REQUESTS, json!({"retry_after_header":"60.0005","retry_after":-1}),
    ));
    let before = crate::store::now().unwrap();
    let automatic = tokio::spawn({ let state = state.clone(); async move { state.notify_release(target()).await } });
    received(&mut observed, "/users/@me/channels").await;
    let rejected = received(&mut observed, "/channels/99/messages").await;
    state.releases.cache_target(target()).await;
    let manual = fresh_id(8);
    dispatch(&mut socket, 3, "INTERACTION_CREATE", interaction(&manual, 2, json!({"type":1,"name":"update"}))).await;
    assert_eq!(received(&mut observed, &format!("/interactions/{manual}/offline-interaction/callback")).await["type"], 5);
    time::sleep(Duration::from_millis(25)).await;
    assert!(observed.try_recv().is_err(), "a competing manual effect must await the same endpoint's outcome");
    release_429.send(()).unwrap();
    let error = automatic.await.unwrap().unwrap_err();
    assert_eq!((error.certainty, error.retry_after_ms), ("rejected", Some(60_001)));
    let manual_outcome = received(&mut observed, "/webhooks/72/offline-interaction/messages/@original").await;
    assert!(manual_outcome["content"].as_str().unwrap().contains("nothing was posted"));
    let key = format!("discord:release:notice:{}", target().version);
    let retry_at = store.discord_release_notice_retry_at(&key).unwrap().unwrap();
    assert!(retry_at >= before + 60_001);
    assert_eq!(store.discord_release_cooldown_until(CARD_POST).unwrap(), retry_at);
    assert!(state.notify_release(target()).await.unwrap().is_some());
    let mut newer = target();
    newer.version = "4294967295.1.3".to_owned();
    assert!(state.notify_release(newer.clone()).await.unwrap().is_some());
    assert!(observed.try_recv().is_err(), "changing version or invocation cannot reset the message cooldown");
    hub.stop().await.unwrap();
    server.abort();
    drop((state, hub, store));

    let store = Arc::new(Store::open(&temporary.0).unwrap());
    let (hub, ws, mut observed, card, server, _, state) = discord_fixture_with_store(policy, &store).await;
    let _socket = start(&hub, &ws, false).await;
    assert_eq!(store.discord_release_notice_retry_at(&key).unwrap(), Some(retry_at));
    assert_eq!(store.discord_release_cooldown_until(CARD_POST).unwrap(), retry_at);
    assert!(state.notify_release(newer).await.unwrap().is_some());
    assert!(state.notify_release(target()).await.unwrap().is_some());
    assert!(observed.try_recv().is_err(), "restart did not bypass the provider delay");

    // Give the same persisted attempt a due clock value; do not wait 60s in
    // the suite or clear the attempt marker to simulate a restart.
    let due = crate::store::now().unwrap() - 1;
    store.set_meta(&key, &format!("retry:{due}")).unwrap();
    store.set_meta(CARD_POST, &due.to_string()).unwrap();
    let (first, second) = tokio::join!(state.notify_release(target()), state.notify_release(target()));
    assert_eq!((first.unwrap(), second.unwrap()), (None, None));
    let mut posts = Vec::new();
    while let Ok((path, body)) = observed.try_recv() {
        match path.as_str() {
            "/channels/99/messages" => posts.push(body),
            "/users/@me/channels" => assert_eq!(body["recipient_id"], "42"),
            _ => panic!("Unexpected Discord REST operation: {path}"),
        }
    }
    let [accepted] = posts.as_slice() else { panic!("Exactly one retry must post a card") };
    assert_ne!(control(accepted)["custom_id"], control(&rejected)["custom_id"]);
    let source = card.lock().unwrap().clone();
    let mut rejected_source = source.clone();
    rejected_source["components"] = rejected["components"].clone();
    state.interaction(selection(&fresh_id(3), control(&rejected), &rejected_source), true, true).await.unwrap();
    assert_eq!(store.pending().unwrap(), 0);
    let id = fresh_id(4);
    state.interaction(selection(&id, control(accepted), &source), true, true).await.unwrap();
    received(&mut observed, &format!("/interactions/{id}/offline-interaction/callback")).await;
    assert_eq!(event(&hub, &store).await["input"]["interactionId"], id);
    assert_eq!(state.notify_release(target()).await.unwrap(), None);
    assert!(observed.try_recv().is_err(), "the successful retry is terminal");
    hub.stop().await.unwrap();
    server.abort();
}

#[tokio::test]
async fn discord_release_stop_drains_a_streaming_429_before_reopening() {
    const CARD_POST: &str = "discord:release:cooldown:card-post";
    let temporary = Temp::new();
    let store = Arc::new(Store::open(&temporary.0).unwrap());
    let policy = json!({"discord":{"releaseUpdates":true}});
    let (stream_started, headers) = oneshot::channel();
    let (finish_body, finish) = oneshot::channel();
    let receipts = Arc::new(SyncMutex::new(VecDeque::from([DmPostReceipt::Streaming429 { started: stream_started, finish }])));
    let (hub, ws, mut observed, _, server, responses, state) = discord_fixture_with_dm_receipts(policy.clone(), &store, receipts).await;
    let mut socket = start(&hub, &ws, false).await;
    responses.lock().unwrap().insert("/channels/99/messages".into(), (
        StatusCode::TOO_MANY_REQUESTS, json!({"retry_after_header":"60","retry_after":120}),
    ));
    state.releases.cache_target(target()).await;
    let manual = fresh_id(7);
    dispatch(&mut socket, 3, "INTERACTION_CREATE", interaction(&manual, 2, json!({"type":1,"name":"update"}))).await;
    received(&mut observed, &format!("/interactions/{manual}/offline-interaction/callback")).await;
    received(&mut observed, "/channels/99/messages").await;
    time::timeout(Duration::from_secs(1), headers).await.unwrap().unwrap();
    // The streaming fixture has yielded the first body byte and is withholding
    // the rest. Let the pending transport flush before cancelling the caller.
    assert_checkpoint(&mut socket, 3).await;
    let claimed = format!("discord:release:manual:{manual}");
    assert_eq!(store.discord_release_notice_retry_at(&claimed).unwrap(), None);
    let before_stop = crate::store::now().unwrap();
    let mut stopped = tokio::spawn({ let hub = hub.clone(); async move { hub.stop().await } });
    assert!(time::timeout(Duration::from_millis(100), &mut stopped).await.is_err(), "stop dropped the pending release POST receipt");
    finish_body.send(()).unwrap();
    time::timeout(Duration::from_secs(2), stopped).await.unwrap().unwrap().unwrap();
    assert!(observed.try_recv().is_err(), "shutdown must not start more Discord effects");
    server.abort();
    drop((state, hub, store));

    let store = Arc::new(Store::open(&temporary.0).unwrap());
    let retry_at = store.discord_release_notice_retry_at(&claimed).unwrap().unwrap();
    assert!(retry_at >= before_stop + 120_000, "the receipt's bounded body supplied the longer delay");
    assert_eq!(store.discord_release_cooldown_until(CARD_POST).unwrap(), retry_at);
    let (hub, ws, mut observed, _, server, _, state) = discord_fixture_with_store(policy, &store).await;
    let _socket = start(&hub, &ws, false).await;
    assert!(state.notify_release(target()).await.unwrap().is_some(), "a different notice must still respect the persisted cooldown");
    assert!(observed.try_recv().is_err());
    hub.stop().await.unwrap();
    server.abort();
}

#[tokio::test]
async fn discord_release_bare_429_uses_the_existing_poll_interval() {
    let temporary = Temp::new();
    let store = Arc::new(Store::open(&temporary.0).unwrap());
    let policy = json!({"discord":{"releaseUpdates":true}});
    let (hub, ws, mut observed, _, server, responses, state) = discord_fixture_with_store(policy, &store).await;
    let _socket = start(&hub, &ws, false).await;
    responses.lock().unwrap().insert("/channels/99/messages".into(), (StatusCode::TOO_MANY_REQUESTS, Value::Null));
    let before = crate::store::now().unwrap();
    let error = state.notify_release(target()).await.unwrap_err();
    assert_eq!((error.certainty, error.retry_after_ms), ("rejected", Some(900_000)));
    let key = format!("discord:release:notice:{}", target().version);
    let retry_at = store.discord_release_notice_retry_at(&key).unwrap().unwrap();
    assert!(retry_at >= before + 900_000);
    assert_eq!(store.discord_release_cooldown_until("discord:release:cooldown:card-post").unwrap(), retry_at);
    received(&mut observed, "/users/@me/channels").await;
    received(&mut observed, "/channels/99/messages").await;
    hub.stop().await.unwrap();
    server.abort();
}

#[tokio::test]
async fn discord_release_dm_open_cooldown_outlasts_poll_interval_and_restart() {
    const DM_OPEN: &str = "discord:release:cooldown:dm-open";
    let temporary = Temp::new();
    let store = Arc::new(Store::open(&temporary.0).unwrap());
    let policy = json!({"discord":{"releaseUpdates":true}});
    let (hub, ws, mut observed, _, server, responses, state) = discord_fixture_with_store(policy.clone(), &store).await;
    let _socket = start(&hub, &ws, false).await;
    responses.lock().unwrap().insert("/users/@me/channels".into(), (StatusCode::TOO_MANY_REQUESTS, json!({"retry_after_header":"1800"})));
    let before = crate::store::now().unwrap();
    let error = state.notify_release(target()).await.unwrap_err();
    assert_eq!((error.certainty, error.retry_after_ms), ("rejected", Some(1_800_000)));
    let retry_at = store.discord_release_cooldown_until(DM_OPEN).unwrap();
    assert!(retry_at >= before + 1_800_000);
    let notice = format!("discord:release:notice:{}", target().version);
    assert_eq!(store.discord_release_notice_retry_at(&notice).unwrap(), Some(0), "no card was claimed");
    received(&mut observed, "/users/@me/channels").await;
    assert!(state.notify_release(target()).await.unwrap().unwrap() > Duration::from_secs(15 * 60));
    assert!(observed.try_recv().is_err());
    hub.stop().await.unwrap();
    server.abort();
    drop((state, hub, store));

    let store = Arc::new(Store::open(&temporary.0).unwrap());
    let (hub, ws, mut observed, _, server, _, state) = discord_fixture_with_store(policy, &store).await;
    let mut socket = start(&hub, &ws, false).await;
    assert_eq!(store.discord_release_cooldown_until(DM_OPEN).unwrap(), retry_at);
    assert!(state.notify_release(target()).await.unwrap().unwrap() > Duration::from_secs(15 * 60));
    assert!(observed.try_recv().is_err(), "reopening Gateway does not reopen the DM endpoint early");

    state.releases.cache_target(target()).await;
    let manual = fresh_id(9);
    dispatch(&mut socket, 3, "INTERACTION_CREATE", interaction(&manual, 2, json!({"type":1,"name":"update"}))).await;
    received(&mut observed, &format!("/interactions/{manual}/offline-interaction/callback")).await;
    let manual_card = received(&mut observed, "/channels/99/messages").await;
    received(&mut observed, "/webhooks/72/offline-interaction/messages/@original").await;
    assert_eq!(control(&manual_card)["type"], 3, "the already-authenticated manual route does not need DM-open");

    store.set_meta(DM_OPEN, &(crate::store::now().unwrap() - 1).to_string()).unwrap();
    assert_eq!(state.notify_release(target()).await.unwrap(), None);
    received(&mut observed, "/users/@me/channels").await;
    let automatic_card = received(&mut observed, "/channels/99/messages").await;
    assert_eq!(control(&automatic_card)["type"], 3);
    assert!(observed.try_recv().is_err());
    hub.stop().await.unwrap();
    server.abort();
}

#[tokio::test]
async fn discord_release_first_click_waits_only_for_its_own_posted_card() {
    let temporary = Temp::new();
    let store = Arc::new(Store::open(&temporary.0).unwrap());
    let policy = json!({"discord":{"releaseUpdates":true}});
    let (first_receipt, first_gate) = oneshot::channel();
    let (second_receipt, second_gate) = oneshot::channel();
    let receipts = DmPostReceipts::default();
    let (hub, ws, mut observed, card, server, _, state) = discord_fixture_with_dm_receipts(policy, &store, receipts.clone()).await;
    let _socket = start(&hub, &ws, false).await;

    state.notify_release(target()).await.unwrap();
    received(&mut observed, "/users/@me/channels").await;
    let original_notice = received(&mut observed, "/channels/99/messages").await;
    let original_source = card.lock().unwrap().clone();
    receipts.lock().unwrap().extend([DmPostReceipt::Held("701", first_gate), DmPostReceipt::Held("702", second_gate)]);

    let mut pending_target = target();
    pending_target.version = "4294967295.1.3".to_owned();
    let first = tokio::spawn({ let state = Arc::clone(&state); async move { state.notify_release(pending_target).await } });
    received(&mut observed, "/users/@me/channels").await;
    let notice = received(&mut observed, "/channels/99/messages").await;
    let first_source = card.lock().unwrap().clone();
    let first_id = fresh_id(10);
    let click = state.interaction(selection(&first_id, control(&notice), &first_source), true, true);
    tokio::pin!(click);
    assert!(futures_util::poll!(&mut click).is_pending());
    assert_eq!(store.pending().unwrap(), 0, "display alone does not prove delivery");
    assert!(observed.try_recv().is_err(), "no callback while the exact POST receipt is withheld");

    // An already-published card can still be selected while a different
    // card's HTTP response is held and the release POST decision is locked.
    let original_id = fresh_id(13);
    time::timeout(Duration::from_secs(1), state.interaction(
        selection(&original_id, control(&original_notice), &original_source), true, true,
    )).await.unwrap().unwrap();
    received(&mut observed, &format!("/interactions/{original_id}/offline-interaction/callback")).await;
    assert_eq!(event(&hub, &store).await["input"]["interactionId"], original_id);

    let mut writer = Connection::open(temporary.0.join("coordination.sqlite")).unwrap();
    let held = writer.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate).unwrap();
    let (clicked, sent, ()) = tokio::join!(click, first, async {
        first_receipt.send(()).unwrap();
        time::sleep(Duration::from_millis(25)).await;
        assert!(observed.try_recv().is_err(), "an HTTP receipt alone is not the persisted offer");
        held.rollback().unwrap();
    });
    sent.unwrap().unwrap();
    clicked.unwrap();
    received(&mut observed, &format!("/interactions/{first_id}/offline-interaction/callback")).await;
    assert_eq!(event(&hub, &store).await["input"]["interactionId"], first_id);

    let mut other = target();
    other.version = "4294967295.1.4".to_owned();
    let second = tokio::spawn({ let state = Arc::clone(&state); async move { state.notify_release(other).await } });
    received(&mut observed, "/users/@me/channels").await;
    let other_notice = received(&mut observed, "/channels/99/messages").await;
    let other_source = card.lock().unwrap().clone();
    let expiring = interaction_id(2_500, 11);
    let expired = state.interaction(selection(&expiring, control(&other_notice), &other_source), true, true);
    tokio::pin!(expired);
    assert!(futures_util::poll!(&mut expired).is_pending());
    expired.await.unwrap();
    second_receipt.send(()).unwrap();
    second.await.unwrap().unwrap();
    assert!(observed.try_recv().is_err(), "the first click on this card expired before its receipt");
    assert_eq!(store.get_meta(&selection_key(control(&other_notice))).unwrap(), None);
    assert_eq!(store.pending().unwrap(), 0);
    let fresh = fresh_id(12);
    state.interaction(selection(&fresh, control(&other_notice), &other_source), true, true).await.unwrap();
    received(&mut observed, &format!("/interactions/{fresh}/offline-interaction/callback")).await;
    assert_eq!(event(&hub, &store).await["input"]["interactionId"], fresh);
    hub.stop().await.unwrap();
    server.abort();
}

#[tokio::test]
async fn discord_release_selection_deadline_fences_sqlite_contention_without_blocking_transport() {
    let temporary = Temp::new();
    let store = Arc::new(Store::open(&temporary.0).unwrap());
    let policy = json!({"discord":{"releaseUpdates":true}});
    let (hub, ws, mut observed, card, server, responses, state) = discord_fixture_with_store(policy, &store).await;
    let mut socket = start(&hub, &ws, false).await;
    state.notify_release(target()).await.unwrap();
    received(&mut observed, "/users/@me/channels").await;
    let notice = received(&mut observed, "/channels/99/messages").await;
    let control = control(&notice);
    let source = card.lock().unwrap().clone();
    let key = selection_key(control);
    let mut writer = Connection::open(temporary.0.join("coordination.sqlite")).unwrap();
    let held = writer.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate).unwrap();
    let expiring = interaction_id(2_000, 20);
    let started = time::Instant::now();
    let late = selection(&expiring, control, &source);
    // Await a copy of the same interaction to inspect its final disposition,
    // as well as sending it over the actual authenticated fixture socket.
    let expired = state.interaction(late.clone(), true, true);
    let (result, ()) = tokio::join!(expired, async {
        dispatch(&mut socket, 3, "INTERACTION_CREATE", late).await;
        time::sleep(Duration::from_millis(25)).await;
        // The same socket processes heartbeats after receiving the click even
        // though neither copy can take the held SQLite write lock.
        time::timeout_at(started + Duration::from_millis(500), assert_checkpoint(&mut socket, 3)).await.unwrap();
        assert!(started.elapsed() < Duration::from_millis(500));
        assert!(observed.try_recv().is_err());
        time::sleep_until(started + Duration::from_millis(1_100)).await;
        held.rollback().unwrap();
    });
    result.unwrap();
    assert!(observed.try_recv().is_err(), "releasing the writer after the deadline never acknowledges");
    assert_eq!(store.get_meta(&key).unwrap(), None);
    assert_eq!(store.pending().unwrap(), 0);

    // A previous Gateway could commit only its reservation. It must not
    // poison a fresh click, and a callback 503 must not undo acceptance.
    store.set_meta(&key, &expiring).unwrap();
    let fresh = fresh_id(21);
    let callback = format!("/interactions/{fresh}/offline-interaction/callback");
    responses.lock().unwrap().insert(callback.clone(), (StatusCode::SERVICE_UNAVAILABLE, Value::Null));
    let held = writer.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate).unwrap();
    let clicked = state.interaction(selection(&fresh, control, &source), true, true);
    let (result, ()) = tokio::join!(clicked, async {
        time::sleep(Duration::from_millis(25)).await;
        held.rollback().unwrap();
    });
    assert_eq!(result.unwrap_err().certainty, "uncertain");
    assert_eq!(received(&mut observed, &callback).await["type"], 7);
    assert_eq!(store.get_meta(&key).unwrap().as_deref(), Some(fresh.as_str()));
    assert_eq!(event(&hub, &store).await["input"]["interactionId"], fresh);
    state.interaction(selection(&fresh_id(22), control, &source), true, true).await.unwrap();
    assert!(observed.try_recv().is_err(), "missing callback receipt never makes durable work replayable");
    assert_eq!(store.pending().unwrap(), 0);
    hub.stop().await.unwrap();
    server.abort();
}

#[tokio::test]
async fn discord_release_select_requires_the_original_bound_dm_and_admits_only_once() {
    let temporary = Temp::new();
    let store = Arc::new(Store::open(&temporary.0).unwrap());
    let policy = json!({"discord":{"releaseUpdates":true}});
    let (hub, ws, mut observed, card, server, _, state) =
        discord_fixture_with_store(policy.clone(), &store).await;
    let mut socket = start(&hub, &ws, false).await;
    state.notify_release(target()).await.unwrap();
    received(&mut observed, "/users/@me/channels").await;
    let notice = received(&mut observed, "/channels/99/messages").await;
    let control = &notice["components"][0]["components"][0];
    assert_eq!(control["type"], 3);
    let source = card.lock().unwrap().clone();

    for (index, (path, value)) in [
        ("/application_id", json!("73")),
        ("/user/id", json!("43")),
        ("/channel/id", json!("98")),
        ("/message/id", json!("701")),
        ("/message/author/id", json!("72")),
        ("/message/author/bot", json!(false)),
        ("/message/components", json!([])),
        ("/data/component_type", json!(2)),
        ("/data/values", json!(["install", "install"])),
        ("/id", json!("800")),
    ].into_iter().enumerate() {
        let mut attempted = selection(&fresh_id(index as u64), control, &source);
        *attempted.pointer_mut(path).unwrap() = value;
        state.interaction(attempted, true, true).await.unwrap();
    }
    let mut guild = selection(&fresh_id(21), control, &source);
    guild["guild_id"] = json!("77");
    state.interaction(guild, true, true).await.unwrap();
    state.interaction(selection(&fresh_id(22), control, &source), true, false).await.unwrap();
    assert!(observed.try_recv().is_err(), "invalid inputs do not acknowledge the action");
    assert_eq!(store.pending().unwrap(), 0);

    // The interaction handler can be reached while the live readiness gate
    // closes. It must not ACK or consume the offer before readiness returns.
    hub.ready.send_replace(false);
    assert!(state.interaction(selection(&fresh_id(23), control, &source), true, true).await.is_err());
    assert!(observed.try_recv().is_err());
    assert_eq!(store.pending().unwrap(), 0);
    assert_eq!(store.get_meta(&selection_key(control)).unwrap(), None);
    hub.ready.send_replace(true);

    let id = fresh_id(24);
    let selected = selection(&id, control, &source);
    dispatch(&mut socket, 3, "INTERACTION_CREATE", selected.clone()).await;
    let ack = received(&mut observed, &format!("/interactions/{id}/offline-interaction/callback")).await;
    // Observing the native callback implies the normal Gateway inbox row is
    // already durable, not just an adapter-only response or an install effect.
    let expected = json!({"kind":"message","input":{
        "text":COMMAND,"receivedAt":model::snowflake_time(&id).unwrap(),"interactionId":id,
        "id":format!("discord:71:interaction:{id}"),"messageId":null,"attachments":[],
        "route":{"platform":"discord","accountId":"71","authorityId":"42","guildId":null,"channelId":"99","threadId":null},
        "releaseUpdate":target(),
    }});
    assert_eq!(event(&hub, &store).await, expected);
    assert_eq!(ack["type"], 7);
    assert_eq!(ack["data"]["components"], json!([]));
    state.interaction(selected, true, true).await.unwrap();
    assert!(observed.try_recv().is_err(), "the same interaction cannot ACK twice");
    hub.stop().await.unwrap();
    server.abort();

    let (hub, ws, mut observed, card, server, _, state) = discord_fixture_with_store(policy, &store).await;
    let _socket = start(&hub, &ws, false).await;
    state.notify_release(target()).await.unwrap();
    state.interaction(selection(&fresh_id(25), control, &source), true, true).await.unwrap();
    assert!(observed.try_recv().is_err(), "a new interaction on the spent offer cannot ACK after restart");
    assert_eq!(store.pending().unwrap(), 0);

    state.releases.cache_target(target()).await;
    let refresh = fresh_id(26);
    state.interaction(interaction(&refresh, 2, json!({"type":1,"name":"update"})), true, true).await.unwrap();
    received(&mut observed, &format!("/interactions/{refresh}/offline-interaction/callback")).await;
    let new_notice = received(&mut observed, "/channels/99/messages").await;
    received(&mut observed, "/webhooks/72/offline-interaction/messages/@original").await;
    let new_control = &new_notice["components"][0]["components"][0];
    assert_ne!(new_control["custom_id"], control["custom_id"]);
    assert_eq!(store.pending().unwrap(), 0, "requesting a new card never admits an upgrade");
    let new_source = card.lock().unwrap().clone();
    let new_id = fresh_id(27);
    state.interaction(selection(&new_id, new_control, &new_source), true, true).await.unwrap();
    received(&mut observed, &format!("/interactions/{new_id}/offline-interaction/callback")).await;
    assert_eq!(event(&hub, &store).await["input"]["interactionId"], new_id);
    hub.stop().await.unwrap();
    server.abort();
}

#[tokio::test]
async fn discord_release_check_command_is_private_and_admits_no_work() {
    let temporary = Temp::new();
    let store = Arc::new(Store::open(&temporary.0).unwrap());
    let (hub, ws, mut observed, _, server, _, state) =
        discord_fixture_with_store(json!({"discord":{"releaseUpdates":true}}), &store).await;
    let mut socket = start(&hub, &ws, false).await;
    state.releases.cache_target(target()).await;
    let id = fresh_id(31);
    dispatch(&mut socket, 3, "INTERACTION_CREATE", interaction(&id, 2, json!({"type":1,"name":"update"}))).await;
    let ack = received(&mut observed, &format!("/interactions/{id}/offline-interaction/callback")).await;
    assert_eq!(ack, json!({"type":5,"data":{"flags":64}}));
    let card = received(&mut observed, "/channels/99/messages").await;
    assert_eq!(card["components"][0]["components"][0]["type"], 3);
    let response = received(&mut observed, "/webhooks/72/offline-interaction/messages/@original").await;
    let text = response["content"].as_str().unwrap();
    assert!(text.contains("Superagent v4294967295.1.2 is available"));
    assert!(text.contains("nothing was installed"));
    assert_eq!(store.pending().unwrap(), 0);
    assert!(observed.try_recv().is_err(), "a check posts only its own card");

    let id = fresh_id(32);
    let guild = json!({"application_id":"72","member":{"user":{"id":"42"}},"guild_id":"77",
        "channel":{"id":"88"},"token":"offline-interaction","type":2,"id":id,
        "data":{"type":1,"name":"update"}});
    dispatch(&mut socket, 4, "INTERACTION_CREATE", guild).await;
    let denied = received(&mut observed, &format!("/interactions/{id}/offline-interaction/callback")).await;
    assert_eq!(denied["data"]["flags"], 64);
    assert!(denied["data"]["content"].as_str().unwrap().contains("one-to-one DM"));
    assert!(observed.try_recv().is_err());
    assert_eq!(store.pending().unwrap(), 0);
    hub.stop().await.unwrap();
    server.abort();
}
