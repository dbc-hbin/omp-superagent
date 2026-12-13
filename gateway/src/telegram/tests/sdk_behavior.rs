use super::*;
use crate::telegram::{ingress::{Message, normalize}, model::{Identity, Policy}};

fn input(patch: Value) -> Value {
    let mut value = json!({"message_id":10,"date":100,"chat":group(),"message_thread_id":7,
        "from":{"id":42,"is_bot":false},"text":"hello"});
    value.as_object_mut().unwrap().extend(patch.as_object().unwrap().clone());
    value
}

fn normalized(patch: Value) -> Result<Option<Value>> {
    let policy = Policy::new("42", &["-100".to_owned()])?;
    let me = Identity { id: 900, is_bot: true, username: Some("room_bot".to_owned()), has_topics_enabled: true };
    let message: Message = serde_json::from_value(input(patch))?;
    normalize(&policy, &me, &message).map(serde_json::to_value).transpose().map_err(Into::into)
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

#[test]
fn owner_identity_reply_and_media_contracts_use_production_normalization() -> Result<()> {
    for patch in [
        json!({"from":{"id":43,"is_bot":false}}), json!({"from":{"id":42,"is_bot":true}}),
        json!({"from":null}), json!({"sender_chat":group()}), json!({"forward_origin":{"type":"user"}}),
        json!({"forward_sender_name":"Owner"}), json!({"via_bot":{"id":42}}),
        json!({"business_connection_id":"business"}), json!({"chat":{"id":43,"type":"private"}}),
        json!({"chat":{"id":-101,"type":"supergroup"}}), json!({"chat":{"id":-100,"type":"channel"}}),
        json!({"chat":{"id":-100,"type":"group"}}),
    ] { assert!(normalized(patch.clone())?.is_none(), "{patch}"); }
    let original = normalized(json!({}))?.unwrap();
    assert_eq!(original["id"], "telegram:900:-100:10:original");
    assert_eq!(original["route"], route());
    let quoted = input(json!({"message_id":9,"from":{"id":43,"is_bot":false},"text":"/restart quoted instruction",
        "document":{"file_id":"quoted_file","file_unique_id":"quoted"}}));
    let first = normalized(json!({"edit_date":102,"reply_to_message":quoted,"quote":{"text":"/restart"}}))?.unwrap();
    assert_eq!(first["text"], "hello");
    assert_eq!(first["attachments"], json!([]));
    assert_eq!(first["reply"], json!({"messageId":"9","authorId":"43","text":"/restart quoted instruction","quote":"/restart"}));
    for reply in [
        json!({"message_id":8,"text":"changed"}),
        json!({"message_id":9,"date":0,"from":null,"text":null}),
        json!({"message_id":9,"chat":{"id":-101,"type":"supergroup"}}),
        json!({"message_id":9,"message_thread_id":8}),
    ] {
        let next = normalized(json!({"edit_date":102,"reply_to_message":input(reply)}))?.unwrap();
        assert_eq!(next["id"], first["id"]);
    }
    assert_ne!(normalized(json!({"edit_date":102,"text":"changed"}))?.unwrap()["id"], first["id"]);
    let media = json!({"file_id":"file_1","file_unique_id":"unique","file_name":"original.txt","mime_type":"text/plain","file_size":8});
    for kind in ["document", "audio", "video"] {
        let next = normalized(json!({"text":null,"caption":"caption",kind:media}))?.unwrap();
        assert_eq!(next["text"], "caption");
        assert_eq!(next["attachments"], json!([{"id":"file_1","name":"original.txt","url":"telegram-file:file_1","size":8,"contentType":"text/plain"}]));
    }
    let voice = json!({"file_id":"voice_1","file_unique_id":"voice_unique","duration":2,"mime_type":"audio/ogg"});
    let next = normalized(json!({"text":null,"voice":voice}))?.unwrap();
    assert_eq!(next["attachments"], json!([{"id":"voice_1","name":"voice-voice_unique.ogg","url":"telegram-file:voice_1","size":null,
        "contentType":"audio/ogg","voice":true,"durationSeconds":2.0}]));
    for size in [json!(-1), json!(0.5), Value::Null, json!("8"), json!(9_007_199_254_740_992u64)] {
        let mut invalid = voice.clone(); invalid["file_size"] = size;
        assert!(normalized(json!({"voice":invalid})).is_err());
    }
    for (kind, is_voice) in [("voice", true), ("audio", false), ("video_note", false)] {
        let next = normalized(json!({kind:voice}))?.unwrap();
        assert_eq!(next["attachments"][0]["durationSeconds"], 2.0);
        assert_eq!(next["attachments"][0].get("voice").is_some(), is_voice);
    }
    let next = normalized(json!({"text":null,"photo":[
        {"file_id":"small","file_unique_id":"s","width":10,"height":10,"file_size":1},
        {"file_id":"large","file_unique_id":"l","width":100,"height":100,"file_size":8}]}))?.unwrap();
    assert_eq!(next["attachments"][0]["id"], "large");
    Ok(())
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
async fn sdk_activity_rechecks_physical_identity_and_never_retries_uncertain_effects() -> Result<()> {
    let fixture = Fixture::start().await?;
    let mut parent = route(); parent["threadId"] = Value::Null;
    let mut dm = parent.clone(); dm["guildId"] = Value::Null; dm["channelId"] = json!("42"); dm["topicId"] = json!("logical");
    for destination in [parent.clone(), route(), dm.clone()] {
        let reference = json!({"route":destination,"messageId":"123"});
        for state in ["received", "thinking"] { fixture.hub.effect("setActivity", &[reference.clone(), json!(state)]).await?; }
        let mut edit = reference.clone();
        if destination["guildId"].is_null() { edit["route"]["topicId"] = json!("changed"); }
        fixture.hub.effect("setActivity", &[edit, json!("received")]).await?;
        fixture.hub.effect("setActivity", &[reference, json!("idle")]).await?;
    }
    let reactions = calls(&fixture.remote, "setMessageReaction");
    assert_eq!(reactions.len(), 9);
    for (index, body) in reactions.iter().enumerate() {
        assert_eq!(body["reaction"], json!([{"type":"emoji","emoji":if index % 3 == 1 {"🤔"} else {"👀"}}]));
        assert_eq!(body["message_id"], 123);
    }
    for (field, value) in [("platform", "discord"), ("accountId", "901"), ("authorityId", "43"),
        ("guildId", "-101"), ("channelId", "-101"), ("threadId", "invalid-thread")] {
        let mut foreign = route(); foreign[field] = json!(value);
        let error = fixture.hub.effect("setActivity", &[json!({"route":foreign,"messageId":"123"}), json!("thinking")]).await.unwrap_err();
        assert_eq!(error.certainty, "rejected");
    }
    for id in ["", "0", "-1", "1.5", "123/other", "9007199254740992"] {
        assert!(fixture.hub.effect("setActivity", &[json!({"route":route(),"messageId":id}), json!("received")]).await.is_err());
    }
    assert_eq!(calls(&fixture.remote, "setMessageReaction").len(), 9);
    response(&fixture.remote, "getChat", json!({"ok":true,"result":{"id":-101,"type":"supergroup","is_forum":true}}));
    assert!(fixture.hub.effect("setActivity", &[json!({"route":route(),"messageId":"123"}), json!("thinking")]).await.is_err());
    fixture.remote.responses.lock().unwrap().clear();
    for (code, certainty, retry) in [(400, "rejected", None), (429, "rejected", Some(2000)), (500, "uncertain", None)] {
        response(&fixture.remote, "setMessageReaction", json!({"ok":false,"error_code":code,
            "description":"secret 900:LOCAL_TEST_ONLY","parameters":{"retry_after":2}}));
        let before = calls(&fixture.remote, "setMessageReaction").len();
        let error = fixture.hub.effect("setActivity", &[json!({"route":route(),"messageId":"123"}), json!("thinking")]).await.unwrap_err();
        assert_eq!(error.certainty, certainty); assert_eq!(error.retry_after_ms, retry);
        assert!(!error.message.contains("LOCAL_TEST_ONLY"));
        assert_eq!(calls(&fixture.remote, "setMessageReaction").len(), before + 1);
    }
    assert!(calls(&fixture.remote, "sendChatAction").is_empty());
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
