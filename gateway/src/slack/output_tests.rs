use super::*;
use crate::server::tests::{GatewayClient, LifecycleFixture, SocketDir};

fn route() -> Value {
    json!({
        "platform":"slack", "accountId":"TLOCAL:UBOT", "authorityId":"UOWNER",
        "guildId":"TLOCAL", "channelId":"CALLOWED", "threadId":"1000.000001"
    })
}

pub(super) async fn upload(
    State(state): State<SlackFixture>,
    headers: HeaderMap,
    body: Bytes,
) -> StatusCode {
    assert!(!headers.contains_key("authorization"));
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
