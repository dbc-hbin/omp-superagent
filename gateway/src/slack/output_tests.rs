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
