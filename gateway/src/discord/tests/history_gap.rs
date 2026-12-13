use super::{
    *,
    addressing_recovery_tests::assert_checkpoint,
};

const STAGED: &str = "gateway:discord-history-staged";

async fn replace_session(mut socket: FixtureSocket, listener: &TcpListener) -> FixtureSocket {
    wire(&mut socket, json!({"op":9,"d":false})).await;
    drop(socket);
    let (mut replacement, identify) = time::timeout(Duration::from_secs(8), gateway_login(listener))
        .await.expect("Discord did not re-identify after invalidating its old session");
    assert_eq!(identify["op"], 2);
    dispatch(&mut replacement, 1, "READY", json!({"user":{"id":"71","bot":true},
        "application":{"id":"72"},"session_id":"replacement-session",
        "resume_gateway_url":format!("ws://{}/", listener.local_addr().unwrap())})).await;
    replacement
}

async fn resume_replacement(mut socket: FixtureSocket, listener: &TcpListener) -> FixtureSocket {
    wire(&mut socket, json!({"op":7})).await;
    drop(socket);
    let (resumed, resume) = time::timeout(Duration::from_secs(5), gateway_login(listener))
        .await.expect("Discord did not resume the replacement session");
    assert_eq!(resume["op"], 6);
    assert_eq!(resume["d"]["session_id"], "replacement-session");
    assert_eq!(resume["d"]["seq"], 1);
    resumed
}

#[tokio::test]
async fn discord_history_gap_survives_interrupted_supervisor_and_waits_for_initial_approvals() {
    let temporary = Temp::new();
    let config = json!({"discord":{}});
    let store = Arc::new(Store::open(&temporary.0).unwrap());
    let (hub, ws, _, _, server, _, _) = discord_fixture_with_store(config.clone(), &store).await;
    let (started, socket) = time::timeout(Duration::from_secs(5), async {
        tokio::join!(hub.start(), identify(&ws, false))
    }).await.unwrap();
    started.unwrap();
    // The approval barrier is intentionally unopened even though the adapter
    // authenticated. READY and RESUMED must still complete on their sockets.
    let replacement = replace_session(socket, &ws).await;
    let mut resumed = resume_replacement(replacement, &ws).await;
    dispatch(&mut resumed, 2, "RESUMED", json!({})).await;
    assert_checkpoint(&mut resumed, 2).await;
    assert_eq!(store.pending().unwrap(), 0);
    assert!(!store.has_wake_input().unwrap());
    assert_eq!(store.get_meta(STAGED).unwrap().as_deref(), Some("1"));
    hub.stop().await.unwrap();
    server.abort();
    drop(hub);
    drop(store);

    let store = Arc::new(Store::open(&temporary.0).unwrap());
    let (hub, ws, _, _, server, _, _) = discord_fixture_with_store(config, &store).await;
    let (started, mut socket) = time::timeout(Duration::from_secs(5), async {
        tokio::join!(hub.start(), identify(&ws, false))
    }).await.unwrap();
    started.unwrap();
    assert_eq!(store.pending().unwrap(), 0);
    hub.ready.send_replace(true);
    let gap = event(&hub, &store).await;
    assert_eq!(gap["historyRecovery"], true);
    assert_eq!(gap["historyPlatform"], "discord");
    assert!(store.get_meta(STAGED).unwrap().is_none());
    dispatch(&mut socket, 2, "MESSAGE_CREATE", message("205", None, "99", "42", "new work")).await;
    assert_eq!(event(&hub, &store).await["input"]["messageId"], "205");
    hub.stop().await.unwrap();
    server.abort();
}
