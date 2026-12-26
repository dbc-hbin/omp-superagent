use rusqlite::Connection;

use super::{
    *,
    addressing_tests::{bot_message, mention, owner, reply, respond, start},
};

const REFERENCE: &str = "/channels/88/messages/111";

pub(super) fn journal(temporary: &Temp) -> Vec<String> {
    let db = Connection::open(temporary.0.join("coordination.sqlite")).unwrap();
    let mut read = db.prepare("SELECT data FROM discord_owner_intake ORDER BY sequence").unwrap();
    read.query_map([], |row| row.get(0)).unwrap().collect::<Result<_, _>>().unwrap()
}

pub(super) async fn assert_checkpoint(socket: &mut FixtureSocket, sequence: u64) {
    wire(socket, json!({"op":1,"d":null})).await;
    time::timeout(Duration::from_secs(5), async {
        loop {
            let frame = socket.next().await.expect("socket ended").unwrap();
            let packet: Value = serde_json::from_str(frame.to_text().unwrap()).unwrap();
            if packet["op"] == 3 { continue; }
            assert_eq!(packet["op"], 1);
            wire(socket, json!({"op":11,"d":null})).await;
            if packet["d"] == sequence {
                break;
            }
        }
    }).await.expect("heartbeat did not acknowledge the queued dispatch");
}

#[tokio::test]
async fn sustained_rest_outage_recovers_without_reconnecting_or_skipping_queued_input() {
    async fn during_backoff<T>(wait: impl Future<Output = T>) -> T {
        tokio::pin!(wait);
        loop {
            tokio::select! {
                result = &mut wait => return result,
                _ = time::sleep(Duration::from_millis(20)) => {
                    // The fixture observes a GET before the client reads its 503.
                    // Step the clock between real I/O windows, never while awaiting TCP.
                    time::pause();
                    time::advance(Duration::from_millis(500)).await;
                    time::resume();
                }
            }
        }
    }

    let temporary = Temp::new();
    let store = Arc::new(Store::open(&temporary.0).unwrap());
    let (hub, ws, mut observed, _, server, responses, _) =
        discord_fixture_with_store(json!({"discord":{"requireAddressing":true}}), &store).await;
    let mut socket = start(&hub, &ws, false).await;
    respond(&responses, REFERENCE, StatusCode::SERVICE_UNAVAILABLE, Value::Null);
    dispatch(&mut socket, 3, "MESSAGE_CREATE", reply("202", "held work")).await;
    received(&mut observed, REFERENCE).await;
    dispatch(&mut socket, 4, "MESSAGE_CREATE", mention("203", "<@71> next work")).await;
    for attempt in 2..=7 {
        let (path, _) = during_backoff(time::timeout(Duration::from_secs(15), observed.recv()))
            .await.unwrap_or_else(|_| panic!("REST lookup stopped retrying at attempt {attempt}"))
            .unwrap();
        assert_eq!(path, REFERENCE);
    }
    assert_checkpoint(&mut socket, 4).await;
    assert_eq!(store.pending().unwrap(), 0);
    respond(&responses, REFERENCE, StatusCode::OK, bot_message());
    during_backoff(time::timeout(Duration::from_secs(25), hub.changed.notified())).await.unwrap();
    assert_eq!(event(&hub, &store).await["input"]["messageId"], "202");
    assert_eq!(event(&hub, &store).await["input"]["messageId"], "203");
    assert!(journal(&temporary).is_empty());
    hub.stop().await.unwrap();
    server.abort();
}

#[tokio::test]
async fn restart_keeps_checkpointed_owner_candidates_in_order_even_on_unseen_thread_and_dm() {
    let temporary = Temp::new();
    let store = Arc::new(Store::open(&temporary.0).unwrap());
    let (hub, ws, mut observed, _, server, responses, _) =
        discord_fixture_with_store(json!({"discord":{"requireAddressing":true}}), &store).await;
    let mut socket = start(&hub, &ws, false).await;
    respond(&responses, REFERENCE, StatusCode::TOO_MANY_REQUESTS, json!({"retry_after":300.0}));
    let mut held = reply("202", "first source without a history cursor");
    held["unrelated_payload"] = json!({"token":"do not record unrelated wire fields"});
    dispatch(&mut socket, 3, "MESSAGE_CREATE", held).await;
    received(&mut observed, REFERENCE).await;
    let thread = message("203", Some("77"), "92", "42", "first work in unseen thread");
    let dm = message("204", None, "99", "42", "first work in unseen DM");
    dispatch(&mut socket, 4, "MESSAGE_CREATE", thread.clone()).await;
    dispatch(&mut socket, 5, "MESSAGE_CREATE", dm.clone()).await;
    assert_checkpoint(&mut socket, 5).await;
    assert_eq!(store.pending().unwrap(), 0);
    let pending = journal(&temporary);
    assert_eq!(pending.len(), 3);
    assert!(!pending[0].contains("do not record unrelated wire fields"));
    assert!(!pending[1].contains("first work in unseen thread"));
    assert!(!pending[2].contains("first work in unseen DM"));
    hub.stop().await.unwrap();
    server.abort();
    drop(hub);
    drop(store);

    // Disabling addressing must not authorize the still-unadmitted reply.
    let store = Arc::new(Store::open(&temporary.0).unwrap());
    let (hub, ws, _, _, server, responses, _) =
        discord_fixture_with_store(json!({"discord":{"requireAddressing":false}}), &store).await;
    respond(&responses, REFERENCE, StatusCode::OK, bot_message());
    respond(&responses, "/channels/92", StatusCode::OK,
        json!({"id":"92","guild_id":"77","type":11,"parent_id":"88","owner_id":"71"}));
    respond(&responses, "/channels/92/messages/203", StatusCode::OK, thread);
    respond(&responses, "/channels/99/messages/204", StatusCode::OK, dm);
    let mut socket = start(&hub, &ws, false).await;
    dispatch(&mut socket, 3, "MESSAGE_CREATE", owner("205", "post-restart work")).await;
    let first = event(&hub, &store).await;
    assert_eq!(first["input"]["messageId"], "202");
    assert_eq!(first["input"]["reply"]["authorId"], "71");
    let thread = event(&hub, &store).await;
    assert_eq!(thread["input"]["messageId"], "203");
    assert_eq!(thread["input"]["route"]["threadId"], "92");
    let dm = event(&hub, &store).await;
    assert_eq!(dm["input"]["messageId"], "204");
    assert_eq!(dm["input"]["route"]["channelId"], "99");
    assert!(dm["input"]["route"]["guildId"].is_null());
    assert_eq!(event(&hub, &store).await["input"]["messageId"], "205");
    assert!(journal(&temporary).is_empty());
    hub.stop().await.unwrap();
    server.abort();
}
