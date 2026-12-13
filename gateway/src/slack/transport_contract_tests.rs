use super::*;

fn route() -> Value {
    json!({"platform":"slack","accountId":"TLOCAL:UBOT","authorityId":"UOWNER",
        "guildId":"TLOCAL","channelId":"CALLOWED","threadId":null})
}

pub(super) async fn download(State(state): State<SlackFixture>, headers: HeaderMap) -> Response {
    assert_eq!(headers["authorization"], "Bearer xoxb-fixture");
    state.traces.send(("private-download".into(), json!({}))).unwrap();
    state.api_overrides.lock().await.remove("private-download")
        .unwrap_or_else(|| "contents".into_response())
}

fn owned_file() -> Value {
    json!({"id":"FFILE","user":"UOWNER","team_id":"TLOCAL","mode":"hosted","is_external":false,
        "shares":{"private":{"CALLOWED":[{"team_id":"TLOCAL","ts":"1000.000001","thread_ts":"1000.000001"}]}},
        "url_private_download":"https://files.slack.com/files-pri/TLOCAL-FFILE/file.txt"})
}

#[tokio::test]
async fn native_slack_rejects_invalid_startup_identities_before_opening_socket_mode() {
    for (method, field, invalid) in [
        ("auth.test", "team_id", json!("TOTHER")), ("auth.test", "bot_id", Value::Null),
        ("auth.test", "user_id", Value::Null), ("bots.info", "id", json!("BOTHER")),
        ("bots.info", "user_id", json!("UOTHER")), ("bots.info", "team_id", json!("TOTHER")),
        ("bots.info", "app_id", Value::Null), ("users.info", "team_id", json!("TOTHER")),
        ("users.info", "is_bot", json!(true)), ("users.info", "is_app_user", json!(true)),
        ("users.info", "deleted", json!(true)),
    ] {
        let mut fixture = Fixture::new().await;
        let mut reply = match method {
            "auth.test" => json!({"ok":true,"team_id":"TLOCAL","user_id":"UBOT","bot_id":"BBOT"}),
            "bots.info" => json!({"ok":true,"bot":{"id":"BBOT","user_id":"UBOT","app_id":"ALOCAL","team_id":"TLOCAL"}}),
            _ => json!({"ok":true,"user":{"id":"UOWNER","team_id":"TLOCAL","is_bot":false}}),
        };
        let record = match method {
            "bots.info" => &mut reply["bot"],
            "users.info" => &mut reply["user"],
            _ => &mut reply,
        };
        record[field] = invalid;
        fixture.state.api_overrides.lock().await.insert(method, Json(reply).into_response());
        assert!(timeout(LIMIT, fixture.hub.start()).await.unwrap().is_err(), "{method}.{field}");
        while let Ok((called, _)) = fixture.traces.try_recv() {
            assert!(!matches!(called.as_str(), "apps.connections.open" | "chat.postMessage"));
        }
        assert_eq!(fixture.store.pending().unwrap(), 0);
        fixture.hub.stop().await.unwrap();
    }
}

#[tokio::test]
async fn native_slack_revalidates_each_destination_and_preserves_read_rejections() {
    let mut fixture = Fixture::new().await;
    let (_peer, started) = fixture.start("ALOCAL").await;
    started.unwrap();
    while fixture.traces.try_recv().is_ok() {}
    let mut parent = route();
    parent["channelId"] = json!("CWAIT");
    let mut pending = Vec::new();
    for name in ["first", "second", "thread"] {
        let mut destination = parent.clone();
        if name == "second" { destination["topicId"] = json!("another-logical-topic"); }
        if name == "thread" { destination["threadId"] = json!("1000.000001"); }
        let hub = fixture.hub.clone();
        pending.push(tokio::spawn(async move {
            hub.effect("send", &[json!({"id":name,"route":destination,"text":name})]).await.unwrap()
        }));
    }
    for _ in 0..3 { fixture.called("conversations.info").await; }
    assert_eq!(fixture.state.posts.load(Ordering::Relaxed), 0);
    assert!(fixture.traces.try_recv().is_err());
    fixture.state.hold_channel.add_permits(3);
    let mut receipts = std::collections::HashSet::new();
    for task in pending { assert!(receipts.insert(task.await.unwrap().as_str().unwrap().to_owned())); }
    let mut posts = 0;
    while let Ok((method, args)) = fixture.traces.try_recv() {
        assert_ne!(method, "conversations.info", "an authorization read was automatically retried");
        if method == "chat.postMessage" {
            posts += 1;
            if args["text"] == "thread" { assert_eq!(args["thread_ts"], "1000.000001"); }
        }
    }
    assert_eq!(posts, 3);
    fixture.state.api_overrides.lock().await.insert("conversations.info", (
        StatusCode::TOO_MANY_REQUESTS, [("retry-after", "2")],
        Json(json!({"ok":false,"error":"ratelimited"})),
    ).into_response());
    let limited = fixture.hub.effect("send",
        &[json!({"id":"limited","route":parent,"text":"limited"})]).await.unwrap_err();
    assert_eq!(limited.certainty, "rejected");
    assert_eq!(limited.retry_after_ms, Some(2_000));
    assert_eq!(fixture.state.posts.load(Ordering::Relaxed), 3);
    fixture.called("conversations.info").await;
    assert!(fixture.traces.try_recv().is_err());
    fixture.state.api_overrides.lock().await.insert("conversations.info",
        Json(json!({"ok":false,"error":"not_in_channel"})).into_response());
    let error = fixture.hub.effect("send",
        &[json!({"id":"revoked","route":parent,"text":"revoked"})]).await.unwrap_err();
    assert_eq!(error.certainty, "rejected");
    assert_eq!(fixture.state.posts.load(Ordering::Relaxed), 3);
    fixture.state.hold_channel.add_permits(1);
    fixture.hub.effect("send", &[json!({"id":"restored","route":parent,"text":"restored"})]).await.unwrap();
    assert_eq!(fixture.state.posts.load(Ordering::Relaxed), 4);
    assert_eq!(fixture.state.card.lock().await["text"], "restored");
    fixture.hub.stop().await.unwrap();
}

#[tokio::test]
async fn native_slack_private_download_requires_exact_file_share_and_never_follows_redirects() {
    let mut fixture = Fixture::new().await;
    let (_peer, started) = fixture.start("ALOCAL").await;
    started.unwrap();
    let mut route = route();
    route["threadId"] = json!("1000.000001");
    let attachment = json!({"id":"FFILE","url":"slack-file:FFILE","name":"file.txt","size":8});
    let install = |file| Json(json!({"ok":true,"file":file})).into_response();
    fixture.state.api_overrides.lock().await.insert("files.info", install(owned_file()));
    let response = fixture.hub.attachment(&route, &attachment).await.unwrap();
    assert_eq!(response.text().await.unwrap(), "contents");
    fixture.called("private-download").await;

    for (field, invalid) in [
        ("id", json!("FOTHER")), ("user", json!("UOTHER")), ("team_id", json!("TOTHER")),
        ("mode", json!("external")), ("is_external", json!(true)), ("file_access", json!("check_file_info")),
        ("shares", json!({"public":{"COTHER":[{"team_id":"TLOCAL","ts":"1000.000001"}]}})),
        ("shares", json!({"private":{"CALLOWED":[{"team_id":"TLOCAL","ts":"2000.000001","thread_ts":"1000.000002"}]}})),
        ("url_private_download", json!("https://files.slack.com/files-pri/TOTHER-FFILE/file.txt")),
        ("url_private_download", json!("https://files.slack.com/files-pri/TLOCAL-FOTHER/file.txt")),
        ("url_private_download", json!("https://files.slack.com/files-pri/TLOCAL-FFILE/a%2ffile.txt")),
        ("url_private_download", json!("https://files.slack.com.attacker.invalid/files-pri/TLOCAL-FFILE/file.txt")),
    ] {
        let mut file = owned_file();
        file[field] = invalid;
        fixture.state.api_overrides.lock().await.insert("files.info", install(file));
        let error = fixture.hub.attachment(&route, &attachment).await.unwrap_err();
        assert_eq!(error.certainty, "rejected", "{field}");
        while let Ok((method, _)) = fixture.traces.try_recv() {
            assert_ne!(method, "private-download", "rejected {field} reached credentialed download");
        }
    }
    for (field, invalid) in [
        ("id", json!("../secret")), ("url", json!("https://files.slack.com/file")),
        ("size", json!(9_007_199_254_740_992_u64)),
    ] {
        let mut forged = attachment.clone();
        forged[field] = invalid;
        assert!(fixture.hub.attachment(&route, &forged).await.is_err());
        while let Ok((method, _)) = fixture.traces.try_recv() {
            assert!(!matches!(method.as_str(), "files.info" | "private-download"));
        }
    }
    fixture.state.api_overrides.lock().await.insert("files.info", install(owned_file()));
    fixture.state.api_overrides.lock().await.insert("private-download",
        (StatusCode::FOUND, [("location", "https://attacker.invalid/credential-target")]).into_response());
    let error = fixture.hub.attachment(&route, &attachment).await.unwrap_err();
    assert_eq!(error.certainty, "rejected");
    assert!(!error.message.contains("xoxb-"));
    fixture.called("private-download").await;
    assert!(fixture.traces.try_recv().is_err());
    fixture.hub.stop().await.unwrap();
}

#[tokio::test]
async fn native_slack_activity_and_topic_probes_revalidate_original_physical_authority() {
    let mut fixture = Fixture::new().await;
    let (_peer, started) = fixture.start("ALOCAL").await;
    started.unwrap();
    let parent = route();
    let mut dm = parent.clone();
    dm["guildId"] = Value::Null;
    dm["channelId"] = json!("DOWNER");
    for destination in [&parent, &dm] {
        assert_eq!(fixture.hub.effect("canCreateThread", &[destination.clone()]).await.unwrap(), true);
    }
    let mut nested = parent.clone();
    nested["threadId"] = json!("1000.000001");
    assert_eq!(fixture.hub.effect("canCreateThread", &[nested]).await.unwrap(), false);
    assert_eq!(fixture.state.posts.load(Ordering::Relaxed), 0);
    while fixture.traces.try_recv().is_ok() {}

    for (field, value) in [
        ("accountId", "TOTHER:UBOT"), ("authorityId", "UOTHER"),
        ("guildId", "TOTHER"), ("channelId", "COTHER"),
    ] {
        let mut forged = parent.clone();
        forged[field] = json!(value);
        for op in ["canCreateThread", "setActivity"] {
            let args = if op == "setActivity" {
                vec![json!({"route":forged,"messageId":"1000.000001"}), json!("thinking")]
            } else { vec![forged.clone()] };
            assert!(fixture.hub.effect(op, &args).await.is_err());
        }
        assert!(fixture.traces.try_recv().is_err(), "forged {field} reached Slack");
    }
    for message_id in ["", "interaction:1000.000001", "1000", "1e3.000001"] {
        assert!(fixture.hub.effect("setActivity",
            &[json!({"route":parent,"messageId":message_id}),json!("thinking")]).await.is_err());
    }
    for (activity, method, reaction, harmless) in [
        ("received", "reactions.add", "eyes", "already_reacted"),
        ("thinking", "reactions.add", "thought_balloon", "already_reacted"),
        ("idle", "reactions.remove", "thought_balloon", "no_reaction"),
    ] {
        fixture.state.api_overrides.lock().await.insert(method,
            Json(json!({"ok":false,"error":harmless})).into_response());
        fixture.hub.effect("setActivity",
            &[json!({"route":parent,"messageId":"1000.000001"}),json!(activity)]).await.unwrap();
        let sent = fixture.called(method).await;
        assert_eq!(sent["channel"], "CALLOWED");
        assert_eq!(sent["timestamp"], "1000.000001");
        assert_eq!(sent["name"], reaction);
    }
    fixture.state.api_overrides.lock().await.insert("reactions.add",
        (StatusCode::INTERNAL_SERVER_ERROR, "xoxb-private-error").into_response());
    let error = fixture.hub.effect("setActivity",
        &[json!({"route":parent,"messageId":"1000.000001"}),json!("thinking")]).await.unwrap_err();
    assert_eq!(error.certainty, "uncertain");
    assert!(!error.message.contains("xoxb-"));
    fixture.called("reactions.add").await;
    assert!(fixture.traces.try_recv().is_err(), "uncertain mutation was retried");

    fixture.state.api_overrides.lock().await.insert("conversations.info",
        Json(json!({"ok":true,"channel":{"id":"CALLOWED","is_member":false,"context_team_id":"TLOCAL"}})).into_response());
    assert!(fixture.hub.effect("canCreateThread", &[parent]).await.is_err());
    assert_eq!(fixture.state.posts.load(Ordering::Relaxed), 0);
    fixture.hub.stop().await.unwrap();
}
