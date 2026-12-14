use super::{
    *,
    addressing_recovery_tests::{assert_checkpoint, journal},
    addressing_tests::{bot_message, mention, reply, respond, start},
};

const REPLY_LOOKUP: &str = "/channels/88/messages/111";

#[tokio::test]
async fn restart_cannot_promote_unresolved_thread_to_owner_after_policy_changes() {
    let ordinary = json!({"discord":{"requireAddressing":true,"allowedChannelIds":["88","89"]}});
    for old_policy in [
        json!({"discord":{"requireAddressing":true,"allowedChannelIds":["88","89"]},
            "groupRooms":[{"platform":"discord","guildId":"77","channelId":"89",
                "userIds":["42"],"mode":"work","revision":"live","dailyLimit":1}]}),
        json!({"discord":{"requireAddressing":true,"allowedChannelIds":["88"]}}),
    ] {
        let temporary = Temp::new();
        let store = Arc::new(Store::open(&temporary.0).unwrap());
        let (hub, ws, mut observed, _, server, responses, _) =
            discord_fixture_with_store(old_policy, &store).await;
        let mut socket = start(&hub, &ws, false).await;
        respond(&responses, REPLY_LOOKUP, StatusCode::TOO_MANY_REQUESTS, json!({"retry_after":300}));
        dispatch(&mut socket, 3, "MESSAGE_CREATE", reply("202", "verified after restart")).await;
        received(&mut observed, REPLY_LOOKUP).await;
        let unresolved = message("203", Some("77"), "92", "42", "/restart");
        dispatch(&mut socket, 4, "MESSAGE_CREATE", unresolved.clone()).await;
        assert_checkpoint(&mut socket, 4).await;
        assert_eq!(journal(&temporary).len(), 2);
        hub.stop().await.unwrap();
        server.abort();
        drop(hub);
        drop(store);

        let store = Arc::new(Store::open(&temporary.0).unwrap());
        let (hub, ws, _, _, server, responses, _) =
            discord_fixture_with_store(ordinary.clone(), &store).await;
        respond(&responses, REPLY_LOOKUP, StatusCode::OK, bot_message());
        respond(&responses, "/channels/92", StatusCode::OK,
            json!({"id":"92","type":11,"guild_id":"77","parent_id":"89","owner_id":"71"}));
        respond(&responses, "/channels/92/messages/203", StatusCode::OK, unresolved);
        let mut socket = start(&hub, &ws, false).await;
        dispatch(&mut socket, 3, "MESSAGE_CREATE", mention("204", "<@71> allowed work")).await;
        assert_eq!(event(&hub, &store).await["input"]["messageId"], "202");
        assert_eq!(event(&hub, &store).await["input"]["messageId"], "204");
        assert!(journal(&temporary).is_empty());
        hub.stop().await.unwrap();
        server.abort();
    }
}
