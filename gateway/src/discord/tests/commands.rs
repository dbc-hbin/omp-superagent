use super::{
    *,
    addressing_tests::{mention, start},
};

#[tokio::test]
async fn discord_repair_preserves_live_route_without_using_normalized_text_as_authority() {
    let (_temporary, store, hub, ws, mut observed, _, server) =
        discord_fixture(json!({"discord":{"requireAddressing":true}})).await;
    let mut socket = start(&hub, &ws, false).await;
    let first = super::super::model::snowflake_before(crate::store::now().unwrap() * 1000).unwrap();
    let id = |offset: u64| (first + offset).to_string();
    let mut derived = mention(&id(1), "<@71> /repair close");
    derived["channel_id"] = json!("90");
    dispatch(&mut socket, 3, "MESSAGE_CREATE", derived).await;
    assert_eq!(event(&hub, &store).await["input"]["text"], "/repair close");
    assert!(store.claim_repair().unwrap().is_none());

    let live = message(&id(2), Some("77"), "90", "42", "/repair\tCompare  two lines:\n  details");
    let mut forwarded = live.clone();
    forwarded["id"] = json!(id(3));
    forwarded["message_snapshots"] = json!([{"message":{"content":"other text"}}]);
    dispatch(&mut socket, 4, "MESSAGE_CREATE", live.clone()).await;
    dispatch(&mut socket, 5, "MESSAGE_CREATE", live).await;
    dispatch(&mut socket, 6, "MESSAGE_CREATE", forwarded).await;
    assert_eq!(event(&hub, &store).await["input"]["messageId"], id(3));
    let claimed = store.claim_repair().unwrap().expect("original text command");
    assert_eq!(claimed["messageId"], id(2));
    assert_eq!(claimed["routingText"], "/repair Compare  two lines:\n  details");
    assert_eq!(claimed["route"]["channelId"], "88");
    assert_eq!(claimed["route"]["threadId"], "90");
    assert!(store.claim_repair().unwrap().is_none());

    let invocation = id(4);
    dispatch(&mut socket, 7, "INTERACTION_CREATE", interaction(&invocation, 2, json!({
        "type":1,"name":"repair","options":[{"type":3,"name":"text","value":"answer ticket two  words"}]
    }))).await;
    let path = format!("/interactions/{invocation}/offline-interaction/callback");
    let callback = time::timeout(Duration::from_secs(5), async {
        loop {
            let (target, body) = observed.recv().await.expect("Discord REST recorder");
            if target == path { break body; }
        }
    }).await.unwrap();
    assert!(callback["data"]["content"].as_str().unwrap().contains("accepted"));
    let claimed = store.claim_repair().unwrap().expect("native slash command");
    assert!(claimed["messageId"].is_null());
    assert_eq!(claimed["interactionId"], invocation);
    assert_eq!(claimed["text"], "/repair answer ticket two  words");
    assert_eq!(claimed["route"]["channelId"], "99");
    assert!(store.next(None).unwrap().is_none());
    hub.stop().await.unwrap();
    server.abort();
}
