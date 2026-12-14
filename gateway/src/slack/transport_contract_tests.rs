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
    while fixture.traces.try_recv().is_ok() {}
    fixture.state.hold_channel.add_permits(1);
    fixture.state.api_overrides.lock().await.insert("chat.postMessage", (
        StatusCode::TOO_MANY_REQUESTS, [("retry-after", "2")],
        vec![b'x'; 16 * 1024 * 1024 + 1],
    ).into_response());
    let oversized = fixture.hub.effect("send",
        &[json!({"id":"oversized-429","route":parent,"text":"bounded response"})]).await.unwrap_err();
    assert_eq!(oversized.certainty, "uncertain");
    assert_eq!(oversized.retry_after_ms, None);
    fixture.called("conversations.info").await;
    fixture.called("chat.postMessage").await;
    assert!(fixture.traces.try_recv().is_err(), "an oversized mutation response must not be retried");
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
