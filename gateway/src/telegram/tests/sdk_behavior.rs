use super::*;

fn input(patch: Value) -> Value {
    let mut value = json!({"message_id":10,"date":100,"chat":group(),"message_thread_id":7,
        "from":{"id":42,"is_bot":false},"text":"hello"});
    value.as_object_mut().unwrap().extend(patch.as_object().unwrap().clone());
    value
}

fn calls(remote: &Remote, method: &str) -> Vec<Value> {
    remote.requests.lock().unwrap().iter()
        .filter(|(name, _)| name == method).map(|(_, value)| value.clone()).collect()
}

fn response(remote: &Remote, method: &str, value: Value) {
    remote.responses.lock().unwrap().insert(method.to_owned(), value);
}

async fn sent(hub: Arc<Hub>, destination: Value, text: &str) -> Result<Value> {
    Ok(hub.effect("send", &[json!({"id":text,"route":destination,"text":text})]).await?)
}

#[tokio::test]
async fn sdk_sends_revalidate_each_destination_and_keep_output_and_forum_contracts() -> Result<()> {
    let fixture = Fixture::start().await?;
    let mut parent = route(); parent["threadId"] = Value::Null;
    fixture.remote.chat_open.send_replace(false);
    let mut sends = JoinSet::new();
    for (destination, text) in [(parent.clone(), "first"), (parent.clone(), "second"), (route(), "topic")] {
        let hub = fixture.hub.clone();
        sends.spawn(async move { sent(hub, destination, text).await });
    }
    timeout(WAIT, async {
        while calls(&fixture.remote, "getChat").len() != 3 { tokio::task::yield_now().await; }
    }).await?;
    fixture.remote.chat_open.send_replace(true);
    let mut receipts = std::collections::HashSet::new();
    while let Some(result) = sends.join_next().await { receipts.insert(result??.to_string()); }
    assert_eq!(receipts.len(), 3);
    assert_eq!(calls(&fixture.remote, "getChat").len(), 3);
    response(&fixture.remote, "getChat", json!({"ok":false,"error_code":429,"parameters":{"retry_after":2}}));
    let limited = fixture.hub.effect("send",
        &[json!({"id":"limited","route":parent,"text":"limited"})]).await.unwrap_err();
    assert_eq!(limited.certainty, "rejected");
    assert_eq!(limited.retry_after_ms, Some(2_000));
    assert_eq!(calls(&fixture.remote, "getChat").len(), 4);
    assert_eq!(calls(&fixture.remote, "sendMessage").len(), 3);
    response(&fixture.remote, "getChat", json!({"ok":false,"error_code":403}));
    assert!(sent(fixture.hub.clone(), parent.clone(), "revoked").await.is_err());
    assert_eq!(calls(&fixture.remote, "sendMessage").len(), 3);
    fixture.remote.responses.lock().unwrap().clear();
    sent(fixture.hub.clone(), parent.clone(), "restored").await?;
    assert_eq!(calls(&fixture.remote, "getChat").len(), 6);

    sent(fixture.hub.clone(), route(), "**literal** https://example.invalid").await?;
    let payload = calls(&fixture.remote, "sendMessage").pop().unwrap();
    assert!(payload.get("parse_mode").is_none());
    assert_eq!(payload["link_preview_options"], json!({"is_disabled":true}));
    assert_eq!(payload["allow_paid_broadcast"], false);
    assert_eq!(payload["message_thread_id"], 7);
    let text = "😀".repeat(2049);
    sent(fixture.hub.clone(), route(), &text).await?;
    {
        let uploads = fixture.remote.uploads.lock().unwrap();
        assert_eq!(uploads.len(), 1);
        assert_eq!(uploads[0].bytes, text.as_bytes());
        assert_eq!(uploads[0].fields["message_thread_id"], "7");
        assert_eq!(uploads[0].fields["allow_paid_broadcast"], "false");
        assert_eq!(uploads[0].fields["caption"], "Full output is attached.");
    }
    let created = fixture.hub.effect("createThread", &[parent.clone(), json!("Independent")]).await?;
    assert_eq!(created["threadId"], "88");
    assert!(fixture.hub.effect("createThread", &[route(), json!("Nested")]).await.is_err());
    let mut dm = parent.clone(); dm["guildId"] = Value::Null; dm["channelId"] = json!("42");
    assert_eq!(fixture.hub.effect("canCreateThread", &[dm.clone()]).await?, true);
    assert_eq!(fixture.hub.effect("createThread", &[dm.clone(), json!("Private topic")]).await?["threadId"], "88");
    response(&fixture.remote, "getMe", json!({"ok":true,"result":{"id":900,"is_bot":true,"has_topics_enabled":false}}));
    assert_eq!(fixture.hub.effect("canCreateThread", &[dm.clone()]).await?, false);
    assert!(fixture.hub.effect("createThread", &[dm, json!("Disabled")]).await.is_err());
    response(&fixture.remote, "getChat", json!({"ok":true,"result":{"id":-100,"type":"group"}}));
    assert!(fixture.hub.effect("createThread", &[parent, json!("Not forum")]).await.is_err());
    assert_eq!(calls(&fixture.remote, "createForumTopic").len(), 2);
    fixture.hub.stop().await?;
    Ok(())
}

#[tokio::test]
async fn sdk_downloads_keep_admitted_resource_identity_and_safe_metadata() -> Result<()> {
    let mut fixture = Fixture::start().await?;
    fixture.hub.ready.send_replace(true);
    let (_, reply) = fixture.poll().await?;
    reply.send(json!([{"update_id":1,"message":input(json!({"text":null,
        "voice":{"file_id":"voice_1","file_unique_id":"voice_unique","duration":2,"mime_type":"audio/ogg"}}))}])).unwrap();
    let (_, _pending) = fixture.poll().await?;
    let event = fixture.store.next(None)?.context("admitted voice")?;
    let file = event.event["input"]["attachments"][0].clone();
    assert_eq!(fixture.hub.attachment(&route(), &file).await?.text().await?, "contents");
    let mut contextual = file.clone(); contextual["durationSeconds"] = json!(3);
    assert_eq!(fixture.hub.attachment(&route(), &contextual).await?.text().await?, "contents");
    let mut changed_route = route(); changed_route["threadId"] = json!("8");
    assert!(fixture.hub.attachment(&changed_route, &file).await.is_err());
    for (field, value) in [("size", json!(0)), ("url", json!("https://attacker.invalid/file")), ("id", json!("foreign"))] {
        let mut changed = file.clone(); changed[field] = value;
        assert!(fixture.hub.attachment(&route(), &changed).await.is_err());
    }
    let downloads = fixture.remote.downloads.load(Ordering::Relaxed);
    for size in [json!(-1), json!(0.5), Value::Null, json!("8"), json!(20 * 1024 * 1024 + 1)] {
        response(&fixture.remote, "getFile", json!({"ok":true,"result":{"file_id":"voice_1","file_size":size,"file_path":"documents/file_1.txt"}}));
        assert_eq!(fixture.hub.attachment(&route(), &file).await.unwrap_err().certainty, "rejected");
    }
    for path in ["../secret", "documents/../secret", "https://attacker.invalid/file", "/absolute",
        "documents/%2e%2e/secret", "documents/file?token=bad", "documents/./file"] {
        response(&fixture.remote, "getFile", json!({"ok":true,"result":{"file_id":"voice_1","file_path":path}}));
        assert_eq!(fixture.hub.attachment(&route(), &file).await.unwrap_err().certainty, "rejected");
    }
    assert_eq!(fixture.remote.downloads.load(Ordering::Relaxed), downloads);
    response(&fixture.remote, "getFile", json!({"ok":true,"result":{"file_id":"voice_1","file_path":"documents/file_1.txt"}}));
    assert_eq!(fixture.hub.attachment(&route(), &file).await?.text().await?, "contents");
    for (status, certainty) in [
        (StatusCode::BAD_REQUEST, "rejected"), (StatusCode::FORBIDDEN, "rejected"),
        (StatusCode::REQUEST_TIMEOUT, "uncertain"), (StatusCode::TOO_MANY_REQUESTS, "rejected"),
        (StatusCode::INTERNAL_SERVER_ERROR, "uncertain"),
    ] {
        *fixture.remote.download_status.lock().unwrap() = status;
        let error = fixture.hub.attachment(&route(), &file).await.unwrap_err();
        assert_eq!(error.certainty, certainty);
        assert_eq!(error.retry_after_ms, None);
    }
    *fixture.remote.download_status.lock().unwrap() = StatusCode::FOUND;
    assert_eq!(fixture.hub.attachment(&route(), &file).await.unwrap_err().certainty, "rejected");
    fixture.hub.stop().await?;
    Ok(())
}

#[tokio::test]
async fn sdk_startup_preserves_webhook_and_poll_ownership() -> Result<()> {
    let fixture = Fixture::start().await?;
    assert!(calls(&fixture.remote, "getUpdates").is_empty());
    fixture.hub.stop().await?;
    response(&fixture.remote, "getWebhookInfo", json!({"ok":true,"result":{"url":"https://existing.invalid/hook"}}));
    assert!(test_hub(&fixture.store, &fixture.base).await.is_err());
    assert!(calls(&fixture.remote, "getUpdates").is_empty());
    assert!(calls(&fixture.remote, "deleteWebhook").is_empty());
    fixture.remote.responses.lock().unwrap().clear();
    response(&fixture.remote, "getUpdates", json!({"ok":false,"error_code":409}));
    let hub = test_hub(&fixture.store, &fixture.base).await?;
    hub.ready.send_replace(true);
    timeout(WAIT, async { while calls(&fixture.remote, "getUpdates").is_empty() { tokio::task::yield_now().await; } }).await?;
    hub.stop().await?;
    assert_eq!(calls(&fixture.remote, "getUpdates").len(), 1);
    assert!(fixture.store.get_meta("telegram:900:offset")?.is_none());
    Ok(())
}
