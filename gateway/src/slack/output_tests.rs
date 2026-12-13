use super::*;
use crate::server::tests::{GatewayClient, LifecycleFixture, SocketDir};

fn route() -> Value {
    json!({
        "platform":"slack", "accountId":"TLOCAL:UBOT", "authorityId":"UOWNER",
        "guildId":"TLOCAL", "channelId":"CALLOWED", "threadId":"1000.000001"
    })
}

fn repair_output(text: impl AsRef<str>) -> Value {
    json!({"id":"repair:diagnosis","route":route(),"text":text.as_ref()})
}

#[tokio::test]
async fn slack_repair_thread_requires_an_exact_post_or_authenticated_readback() -> anyhow::Result<()> {
    let mut fixture = Fixture::new().await;
    let (_peer, started) = fixture.start("ALOCAL").await;
    started?;
    let output = repair_output("Verified diagnosis");
    assert_eq!(fixture.hub.send_repair(&output).await?, "2000.000001");
    let post = fixture.called("chat.postMessage").await;
    assert_eq!(post["thread_ts"], "1000.000001");
    assert_eq!(post["blocks"][0]["text"]["text"], "Verified diagnosis");

    let bare = json!({"ok":true,"channel":"CALLOWED","ts":"2000.000009"});
    let proved = json!({"type":"message","channel":"CALLOWED","ts":"2000.000009",
        "thread_ts":"1000.000001","user":"UBOT","bot_id":"BBOT","team":"TLOCAL"});
    for (field, changed) in [
        (None, Value::Null),
        (Some("thread_ts"), json!("1000.000002")),
        (Some("bot_id"), json!("BOTHER")),
        (Some("channel"), json!("COTHER")),
        (Some("ts"), json!("2000.000010")),
    ] {
        let mut message = proved.clone();
        if let Some(field) = field {
            message[field] = changed;
        }
        let mut api = fixture.state.api_overrides.lock().await;
        api.insert("chat.postMessage", Json(bare.clone()).into_response());
        api.insert("conversations.replies", Json(json!({"ok":true,"messages":[message]})).into_response());
        drop(api);
        let result = fixture.hub.send_repair(&output).await;
        if field.is_none() {
            assert_eq!(result?, "2000.000009");
        } else {
            assert_eq!(result.unwrap_err().certainty, "uncertain");
        }
        let post = fixture.called("chat.postMessage").await;
        assert_eq!(post["channel"], "CALLOWED");
        assert_eq!(post["thread_ts"], "1000.000001");
        let read = fixture.called("conversations.replies").await;
        assert_eq!(read["ts"], "1000.000001");
        assert_eq!(read["oldest"], "2000.000009");
        assert_eq!(read["latest"], "2000.000009");
        assert!(fixture.traces.try_recv().is_err(), "no second post to resolve receipt ambiguity");
    }

    let mut contradicted = bare.clone();
    contradicted["message"] = json!({"thread_ts":"1000.000002"});
    fixture.state.api_overrides.lock().await.insert("chat.postMessage", Json(contradicted).into_response());
    assert_eq!(fixture.hub.send_repair(&output).await.unwrap_err().certainty, "uncertain");
    let _ = fixture.called("chat.postMessage").await;
    assert!(fixture.traces.try_recv().is_err(), "a contradictory receipt cannot be reinterpreted");

    fixture.state.api_overrides.lock().await.insert("chat.postMessage", Json(bare).into_response());
    assert_eq!(fixture.hub.effect("send", &[output]).await?, "2000.000009");
    let _ = fixture.called("chat.postMessage").await;
    assert!(fixture.traces.try_recv().is_err(), "ordinary messages do not require new readback");
    fixture.hub.stop().await?;
    Ok(())
}

#[tokio::test]
async fn slack_repair_multipart_needs_every_part_confirmed() -> anyhow::Result<()> {
    let mut fixture = Fixture::new().await;
    let (_peer, started) = fixture.start("ALOCAL").await;
    started?;
    fixture.state.rate_limited_post.store(2, Ordering::Relaxed);
    let result = fixture.hub.send_repair(&repair_output("x".repeat(6_001))).await.unwrap_err();
    assert_eq!(result.certainty, "uncertain");
    for _ in 0..2 {
        let post = fixture.called("chat.postMessage").await;
        assert_eq!(post["thread_ts"], "1000.000001");
        assert_eq!(post["blocks"][0]["text"]["text"], "x".repeat(3_000));
    }
    assert_eq!(fixture.state.posts.load(Ordering::Relaxed), 2);
    assert_eq!(fixture.store.get_meta("slack:output-last:repair:diagnosis")?, None);
    fixture.hub.stop().await?;
    Ok(())
}

#[tokio::test]
async fn slack_long_repair_requires_the_matching_bot_file_share_not_just_upload_completion() -> anyhow::Result<()> {
    let mut fixture = Fixture::new().await;
    let (_peer, started) = fixture.start("ALOCAL").await;
    started?;
    let text = "가".repeat(15_001);
    let output = repair_output(&text);
    let file = |share: Value| {
        Json(json!({"ok":true,"file":{"id":"FOUTPUT","user":"UBOT","mode":"hosted","is_external":false,
            "shares":{"public":{"CALLOWED":[share]}}}})).into_response()
    };
    for thread in [None, Some("1000.000002"), Some("1000.000001")] {
        let mut share = json!({"ts":"2000.000009","team_id":"TLOCAL"});
        if let Some(thread) = thread {
            share["thread_ts"] = json!(thread);
        }
        fixture.state.api_overrides.lock().await.insert("files.info", file(share));
        let result = fixture.hub.send_repair(&output).await;
        if thread == Some("1000.000001") {
            assert_eq!(result?, "file:FOUTPUT");
        } else {
            assert_eq!(result.unwrap_err().certainty, "uncertain");
        }
        assert_eq!(fixture.called("files.getUploadURLExternal").await["length"], text.len().to_string());
        assert_eq!(fixture.called("upload-output").await, text);
        let completed = fixture.called("files.completeUploadExternal").await;
        assert_eq!(completed["channel_id"], "CALLOWED");
        assert_eq!(completed["thread_ts"], "1000.000001");
        assert_eq!(fixture.called("files.info").await["file"], "FOUTPUT");
        assert!(fixture.traces.try_recv().is_err(), "a missing proof does not upload again");
    }
    assert_eq!(fixture.state.posts.load(Ordering::Relaxed), 0);
    fixture.hub.stop().await?;
    Ok(())
}

#[tokio::test]
async fn slack_wire_effect_cannot_forge_a_repair_exemption_during_hibernation() -> anyhow::Result<()> {
    let fixture = Fixture::new().await;
    let (_peer, started) = fixture.start("ALOCAL").await;
    started?;
    let root = SocketDir::new()?;
    let client = GatewayClient::with_adapters(
        &root, fixture.store.clone(), Arc::new(LifecycleFixture), fixture.hub.clone(),
    ).await?;
    let input = json!({"id":"original-repair","route":route(),"receivedAt":crate::store::now()?,"text":"/repair"});
    assert!(fixture.store.admit_repair(&json!({"kind":"message","input":input}))?);
    assert_eq!(fixture.store.claim_repair()?, Some(input.clone()));
    fixture.store.set_meta(crate::store::HEAD_ROTATION, r#"{"mode":"hibernate","stage":"sleeping"}"#)?;
    let mut forged = repair_output("Forged report");
    forged["repair"] = json!(true);
    forged["sourceId"] = input["id"].clone();
    for (operation, error) in [("repair-report", "Unknown Gateway effect"), ("send", "HEAD is not awake")] {
        let result = client.call("/effect", &json!({
            "id":uuid::Uuid::new_v4().to_string(),"operation":operation,"repair":true,"args":[forged],
        })).await?;
        assert_eq!(result["certainty"], "rejected");
        assert!(result["error"].as_str().is_some_and(|message| message.contains(error)), "{result}");
    }
    assert_eq!(fixture.state.posts.load(Ordering::Relaxed), 0);
    client.server.close().await?;
    fixture.hub.stop().await?;
    Ok(())
}

pub(super) async fn upload(
    State(state): State<SlackFixture>,
    headers: HeaderMap,
    mut multipart: axum::extract::Multipart,
) -> StatusCode {
    assert!(!headers.contains_key("authorization"));
    let field = multipart.next_field().await.unwrap().expect("SDK upload file");
    assert_eq!(field.name(), Some("body"));
    let body = field.bytes().await.unwrap();
    assert!(multipart.next_field().await.unwrap().is_none());
    let text = std::str::from_utf8(&body).expect("complete UTF-8 output file");
    state.traces.send(("upload-output".to_owned(), json!(text))).expect("upload trace");
    StatusCode::OK
}

#[tokio::test]
async fn slack_multipart_posts_in_order_in_the_original_thread_and_maps_later_receipts() {
    let mut fixture = Fixture::new().await;
    let (_peer, started) = fixture.start("ALOCAL").await;
    started.expect("authenticated Slack workspace");
    let left = format!("{}\r\n\r\n", "가".repeat(2_000));
    let right = format!("{}\nword🦀 & <!channel>", "x".repeat(1_200));
    let remote = fixture.hub.effect("send", &[json!({
        "id":"split", "route":route(), "text":format!("{left}{right}")
    })]).await.expect("two authoritative posts");
    assert_eq!(remote, "2000.000001");
    for expect in [&left, &right] {
        let request = fixture.called("chat.postMessage").await;
        assert_eq!(request["channel"], "CALLOWED");
        assert_eq!(request["thread_ts"], "1000.000001");
        assert_eq!(request["blocks"][0]["text"]["type"], "plain_text");
        assert_eq!(request["blocks"][0]["text"]["text"], expect.as_str());
        assert_eq!(request["mrkdwn"], "false");
        assert_eq!(request["unfurl_links"], "false");
        assert_eq!(request["unfurl_media"], "false");
    }
    assert_eq!(fixture.store.get_meta(r#"slack:output-part:["TLOCAL:UBOT","CALLOWED","2000.000002"]"#).unwrap().as_deref(), Some("split"));
    assert_eq!(fixture.store.get_meta("slack:output-last:split").unwrap().as_deref(), Some("2000.000002"));
    assert_eq!(fixture.state.posts.load(Ordering::Relaxed), 2);
    fixture.hub.stop().await.expect("stop Slack adapter");
}

#[tokio::test]
async fn slack_multipart_terminal_receipt_conflict_does_not_publish_part_mappings() {
    let fixture = Fixture::new().await;
    let (_peer, started) = fixture.start("ALOCAL").await;
    started.expect("authenticated Slack workspace");
    let key = "slack:output-last:conflict";
    fixture.store.set_meta(key, "1000.000006").expect("pre-existing immutable receipt");
    let result = fixture.hub.effect("send", &[json!({
        "id":"conflict","route":route(),"text":"a".repeat(3_001)
    })]).await.unwrap_err();
    assert_eq!(result.certainty, "uncertain");
    assert_eq!(fixture.state.posts.load(Ordering::Relaxed), 2);
    assert_eq!(fixture.store.get_meta(r#"slack:output-part:["TLOCAL:UBOT","CALLOWED","2000.000002"]"#).unwrap(), None);
    assert_eq!(fixture.store.get_meta(key).unwrap().as_deref(), Some("1000.000006"));
    fixture.hub.stop().await.expect("stop Slack adapter");
}

#[tokio::test]
async fn slack_partial_post_with_rate_limit_is_uncertain_and_the_gateway_does_not_replay() -> anyhow::Result<()> {
    let mut fixture = Fixture::new().await;
    let (_peer, started) = fixture.start("ALOCAL").await;
    started?;
    fixture.state.rate_limited_post.store(2, Ordering::Relaxed);
    let root = SocketDir::new()?;
    let client = GatewayClient::with_adapters(
        &root, fixture.store.clone(), Arc::new(LifecycleFixture), fixture.hub.clone(),
    ).await?;
    let request = json!({
        "id": uuid::Uuid::new_v4().hyphenated().to_string(),
        "operation":"send",
        "args":[{"id":"split-failed","route":route(),"text":"x".repeat(6_001)}]
    });
    let receipt = client.call("/effect", &request).await?;
    assert_eq!(receipt["certainty"], "uncertain");
    assert!(receipt.get("retryAfterMs").is_none());
    assert_eq!(client.call("/effect", &request).await?, receipt);
    assert_eq!(fixture.state.posts.load(Ordering::Relaxed), 2);
    assert_eq!(fixture.store.get_meta(r#"slack:output-part:["TLOCAL:UBOT","CALLOWED","2000.000002"]"#)?, None);
    assert_eq!(fixture.store.get_meta("slack:output-last:split-failed")?, None);
    assert_eq!(fixture.called("chat.postMessage").await["blocks"][0]["text"]["text"], "x".repeat(3_000));
    assert_eq!(fixture.called("chat.postMessage").await["blocks"][0]["text"]["text"], "x".repeat(3_000));
    client.server.close().await?;
    fixture.hub.stop().await?;
    Ok(())
}

#[tokio::test]
async fn slack_publishes_one_exact_text_file_only_after_the_inline_budget_is_exceeded() {
    let mut fixture = Fixture::new().await;
    let (_peer, started) = fixture.start("ALOCAL").await;
    started.expect("authenticated Slack workspace");
    let text = format!(
        "```card\n{{\"root\":\"c\",\"elements\":{{\"c\":{{\"type\":\"Card\",\"props\":{{\"title\":\"Retain source\"}}}}}}}}\n```\n{}🦀",
        "가".repeat(15_000)
    );
    let remote = fixture.hub.effect("send", &[json!({
        "id":"too-long", "route":route(), "text":text
    })]).await.expect("file published in original thread");
    assert_eq!(remote, "file:FOUTPUT");
    let ticket = fixture.called("files.getUploadURLExternal").await;
    let filename = ticket["filename"].as_str().expect("deterministic text filename");
    assert!(filename.starts_with("omp-") && filename.ends_with(".txt"));
    assert_eq!(ticket["length"], text.len().to_string());
    assert_eq!(fixture.called("upload-output").await, text);
    let completed = fixture.called("files.completeUploadExternal").await;
    assert_eq!(completed["channel_id"], "CALLOWED");
    assert_eq!(completed["thread_ts"], "1000.000001");
    assert_eq!(completed["files"], json!([{"id":"FOUTPUT","title":filename}]));
    assert_eq!(fixture.state.posts.load(Ordering::Relaxed), 0);
    fixture.hub.stop().await.expect("stop Slack adapter");
}

#[tokio::test]
async fn slack_posts_actionless_native_blocks_and_preserves_invalid_card_source() {
    let mut fixture = Fixture::new().await;
    let (_peer, started) = fixture.start("ALOCAL").await;
    started.expect("authenticated Slack workspace");
    let cases: Value = serde_json::from_str(include_str!("../../../test/fixtures/discord-cards.json"))
        .expect("shared json-render input fixtures");
    let full = cases[0]["text"].as_str().expect("full card")
        .replace("All checks finished.", "All checks finished. <!channel>");
    for (id, invalid) in [
        ("action", json!({"type":"Text","props":{"text":"do not render"},"on":{"press":{"action":"restart"}}})),
        ("http", json!({"type":"Image","props":{"url":"http://example.com/insecure.png"}})),
        ("limit", json!({"type":"Section","props":{"title":"🦀".repeat(76)}})),
    ] {
        let invalid = format!("```card\n{}\n```", json!({"root":"outer","elements":{
            "outer":{"type":"Card","children":["invalid"]},"invalid":invalid
        }}));
        fixture.hub.effect("send", &[json!({
            "id":id, "route":route(), "text":format!("{full}\n\n{invalid}")
        })]).await.expect("Slack card posted");
        let post = fixture.called("chat.postMessage").await;
        assert!(post.get("text").is_none(), "Slack derives accessibility text for native blocks");
        let blocks = post["blocks"].as_array().expect("native Slack blocks");
        let prose = blocks[0]["text"]["text"].as_str().expect("source fallback");
        assert!(prose.starts_with("Summary below."));
        assert!(prose.ends_with(&invalid));
        assert_eq!(blocks[1], json!({"type":"header","text":{"type":"plain_text","text":"Build report","emoji":false}}));
        assert!(blocks.iter().any(|block| block["text"]["text"] == "All checks finished. <!channel>"
            && block["text"]["type"] == "plain_text"));
        assert!(blocks.iter().any(|block| block["type"] == "section" && block["fields"][0]["text"] == "Passed\n42"));
        assert!(blocks.iter().any(|block| block["type"] == "divider"));
        let table = blocks.iter().find(|block| block["type"] == "table").expect("native table");
        assert_eq!(table["rows"][1], json!([{"type":"raw_text","text":"unit"},{"type":"raw_text","text":"1s"}]));
        assert!(blocks.iter().any(|block| block["type"] == "image"
            && block["image_url"] == "https://example.com/chart.png" && block["alt_text"] == "chart"));
        assert!(blocks.iter().all(|block| block["type"] != "actions"
            && block.get("accessory").is_none()));
    }
    fixture.hub.stop().await.expect("stop Slack adapter");
}

#[tokio::test]
async fn slack_image_cards_enforce_alt_text_and_url_budgets_independently() {
    let mut fixture = Fixture::new().await;
    let (_peer, started) = fixture.start("ALOCAL").await;
    started.expect("authenticated Slack workspace");
    let prefix = "https://example.com/";
    let alt = "🦀".repeat(1_000);
    let url = format!("{prefix}{}", "x".repeat(3_000 - prefix.len()));
    for (id, url, alt, fallback_posts) in [
        ("image-at-limits", url.clone(), alt.clone(), 0),
        ("image-alt-over", format!("{prefix}image.png"), format!("{alt}a"), 1),
        ("image-url-over", format!("{url}x"), "A chart".to_owned(), 2),
    ] {
        let text = format!("```card\n{}\n```", json!({"root":"card","elements":{
            "card":{"type":"Card","children":["image"]},
            "image":{"type":"Image","props":{"url":url,"alt":alt}}
        }}));
        fixture.hub.effect("send", &[json!({"id":id,"route":route(),"text":text})])
            .await.expect("deliver card or literal source");
        if fallback_posts == 0 {
            let post = fixture.called("chat.postMessage").await;
            assert_eq!(post["blocks"], json!([{"type":"image","image_url":url,"alt_text":alt}]));
        } else {
            let mut literal = String::new();
            for _ in 0..fallback_posts {
                let post = fixture.called("chat.postMessage").await;
                let [section] = post["blocks"].as_array().expect("literal Slack blocks").as_slice()
                    else { panic!("expected one literal block per post: {id}") };
                assert_eq!(section["type"], "section", "{id}");
                assert_eq!(section["text"]["type"], "plain_text", "{id}");
                literal.push_str(section["text"]["text"].as_str().expect("plain fallback text"));
            }
            assert_eq!(literal, text, "{id}");
        }
    }
    assert_eq!(fixture.state.posts.load(Ordering::Relaxed), 4);
    fixture.hub.stop().await.expect("stop Slack adapter");
}

#[tokio::test]
async fn slack_status_updates_only_the_exact_bot_authored_plain_status() {
    let mut fixture = Fixture::new().await;
    let (_peer, started) = fixture.start("ALOCAL").await;
    started.expect("authenticated Slack workspace");
    let route = route();
    let remote = fixture.hub.effect("send", &[json!({
        "id":"status-post", "route":route, "text":"Starting", "status":true
    })]).await.expect("post status");
    let posted = fixture.called("chat.postMessage").await;
    let original = fixture.state.card.lock().await.clone();
    let output = |id: &str, text: &str, target_route: &Value| json!({
        "id":id,"route":route,"text":text,"status":true,
        "editOf":{"route":target_route,"messageId":remote}
    });
    let update = fixture.hub.effect("send", &[output("status-edit", "Working", &route)])
        .await.expect("edit status in place");
    assert_eq!(update, remote);
    let history = fixture.called("conversations.replies").await;
    assert_eq!(history["oldest"], remote);
    assert_eq!(history["latest"], remote);
    assert_eq!(history["ts"], route["threadId"]);
    let patched = fixture.called("chat.update").await;
    assert_eq!(patched["channel"], route["channelId"]);
    assert_eq!(patched["ts"], remote);
    assert_eq!(patched["blocks"][0]["text"]["text"], "Working");
    assert_ne!(patched["blocks"][0]["block_id"], posted["blocks"][0]["block_id"]);

    let mut wrong_route = route.clone();
    wrong_route["threadId"] = json!("1000.000002");
    for invalid in [
        output("wrong-destination", "Wrong", &wrong_route),
        output("oversized-edit", &"x".repeat(3_001), &route),
        json!({"id":"oversized-status","route":route,"text":"🦀".repeat(1_501),"status":true}),
    ] {
        assert_eq!(fixture.hub.effect("send", &[invalid]).await.unwrap_err().certainty, "rejected");
    }
    for (path, bad) in [
        ("/user", json!("UOTHER")),
        ("/thread_ts", json!("1000.000002")),
        ("/blocks/0/block_id", json!("omp:approval:closed")),
    ] {
        let mut other = original.clone();
        *other.pointer_mut(path).expect("known target evidence") = bad;
        *fixture.state.card.lock().await = other;
        assert_eq!(fixture.hub.effect("send", &[output("unverified", "Do not mutate", &route)])
            .await.unwrap_err().certainty, "rejected");
    }
    assert!(!std::iter::from_fn(|| fixture.traces.try_recv().ok())
        .any(|(method, _)| matches!(method.as_str(), "chat.postMessage" | "chat.update" | "files.getUploadURLExternal")));

    *fixture.state.card.lock().await = original;
    *fixture.state.update_thread.lock().await = Some("1000.000002");
    let uncertain = fixture.hub.effect("send", &[output("bad-receipt", "Not confirmed", &route)])
        .await.unwrap_err();
    assert_eq!(uncertain.certainty, "uncertain");
    assert_eq!(fixture.called("chat.update").await["ts"], remote);
    assert_eq!(fixture.state.posts.load(Ordering::Relaxed), 1, "no fallback posts");
    fixture.hub.stop().await.expect("stop Slack adapter");
}
