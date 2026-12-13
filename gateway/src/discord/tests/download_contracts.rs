use super::{addressing_tests::{parent, respond, start}, *};
use axum::Extension;

#[derive(Default)]
struct DownloadFixture {
    requests: Vec<String>,
    channel_reads: usize,
    status: StatusCode,
    hold: Option<oneshot::Receiver<()>>,
}

async fn download_rest(
    AxumState(fixture): AxumState<RestFixture>,
    Extension(download): Extension<Arc<SyncMutex<DownloadFixture>>>,
    request: Request,
) -> Response {
    if request.uri().path().starts_with("/attachments/") || request.uri().path() == "/followed" {
        assert_eq!(request.method(), "GET");
        assert!(request.headers().get("authorization").is_none(), "CDN must not receive the bot credential");
        assert!(request.headers().get("cookie").is_none());
        let (status, hold) = {
            let mut download = download.lock().unwrap();
            download.requests.push(request.uri().to_string());
            (download.status, download.hold.take())
        };
        if let Some(hold) = hold { let _ = hold.await; }
        if status.is_redirection() {
            return (status, [("location", "/followed")], "private fixture failure").into_response();
        }
        return (status, if status.is_success() { vec![0, b'a', b'b'] } else { b"private fixture failure".to_vec() }).into_response();
    }
    if request.method() == "GET" && request.uri().path().starts_with("/api/v10/channels/") {
        download.lock().unwrap().channel_reads += 1;
    }
    rest(AxumState(fixture), request).await
}

fn attachment(channel: &str, host: &str) -> Value {
    json!({"id":"200","size":3,"name":"file.bin",
        "url":format!("https://{host}/attachments/{channel}/200/file.bin?ex=a&is=b&hm=c")})
}

#[tokio::test]
async fn downloads_preserve_original_resource_authority_credentials_cancellation_and_no_retry() {
    let temp = Temp::new();
    let store = Arc::new(Store::open(&temp.0).unwrap());
    let download = Arc::new(SyncMutex::new(DownloadFixture::default()));
    let (hub, ws, _, _, server, replies, state) = discord_fixture_with_http(
        json!({"discord":{}}), &store, DmPostReceipts::default(),
        Router::new().fallback(download_rest).layer(Extension(download.clone())),
    ).await;
    let mut socket = start(&hub, &ws, false).await;
    addressing_recovery_tests::assert_checkpoint(&mut socket, 2).await;
    // Exercise a cold channel resolution, as after reconnect; cached identity is also valid.
    state.channels.write().await.remove("90");
    let mut thread = parent(); thread["threadId"] = json!("90");
    let file = attachment("90", "cdn.discordapp.com");
    assert_eq!(hub.attachment(&thread, &file).await.unwrap().bytes().await.unwrap().as_ref(), &[0, b'a', b'b']);
    assert_eq!(download.lock().unwrap().channel_reads, 1);
    assert_eq!(download.lock().unwrap().requests, ["/attachments/90/200/file.bin?ex=a&is=b&hm=c"]);

    let mut dm = parent(); dm["guildId"] = Value::Null; dm["channelId"] = json!("99");
    for topic in ["old-topic", "new-topic"] {
        dm["topicId"] = json!(topic);
        assert_eq!(hub.attachment(&dm, &attachment("99", "media.discordapp.net")).await.unwrap().bytes().await.unwrap().as_ref(), &[0, b'a', b'b']);
    }
    let requests = download.lock().unwrap().requests.len();
    let reads = download.lock().unwrap().channel_reads;
    for (field, value) in [("platform","slack"),("accountId","72"),("authorityId","43"),("guildId","78")] {
        let mut forged = thread.clone(); forged[field] = json!(value);
        assert_eq!(hub.attachment(&forged, &file).await.unwrap_err().certainty, "rejected");
    }
    let mut wrong_id = file.clone(); wrong_id["id"] = json!("201");
    assert_eq!(hub.attachment(&thread, &wrong_id).await.unwrap_err().certainty, "rejected");
    for size in [Value::Null, json!(-1), json!(0.5), json!(9_007_199_254_740_992_u64)] {
        let mut invalid = file.clone(); invalid["size"] = size;
        assert_eq!(hub.attachment(&thread, &invalid).await.unwrap_err().certainty, "rejected");
    }
    for url in [
        "http://cdn.discordapp.com/attachments/90/200/file.bin",
        "https://other.invalid/attachments/90/200/file.bin",
        "https://cdn.discordapp.com/attachments/91/200/file.bin",
        "https://cdn.discordapp.com/not-attachments/90/200/file.bin",
        "https://unused@cdn.discordapp.com/attachments/90/200/file.bin",
        "https://cdn.discordapp.com:444/attachments/90/200/file.bin",
        "https://cdn.discordapp.com/attachments/90/200/file.bin#fragment",
        "https://cdn.discordapp.com/attachments/90/200/file%2Fname.bin",
        "https://cdn.discordapp.com/attachments/90/200/file%5Cname.bin",
    ] {
        let mut invalid = file.clone(); invalid["url"] = json!(url);
        assert_eq!(hub.attachment(&thread, &invalid).await.unwrap_err().certainty, "rejected", "{url}");
    }
    assert_eq!(download.lock().unwrap().requests.len(), requests);
    assert_eq!(download.lock().unwrap().channel_reads, reads, "invalid resource metadata is rejected before lookup");
    respond(&replies, "/channels/90", StatusCode::OK,
        json!({"id":"90","guild_id":"77","parent_id":"89","type":11}));
    state.channels.write().await.remove("90");
    assert_eq!(hub.attachment(&thread, &file).await.unwrap_err().certainty, "rejected");
    replies.lock().unwrap().remove("/channels/90");
    state.channels.write().await.remove("90");
    respond(&replies, "/channels/99", StatusCode::OK,
        json!({"id":"99","type":1,"recipients":[{"id":"43"}]}));
    state.channels.write().await.remove("99");
    assert_eq!(hub.attachment(&dm, &attachment("99", "media.discordapp.net")).await.unwrap_err().certainty, "rejected");
    assert_eq!(download.lock().unwrap().requests.len(), requests);
    replies.lock().unwrap().remove("/channels/99");

    for status in [StatusCode::FOUND, StatusCode::FORBIDDEN, StatusCode::TOO_MANY_REQUESTS, StatusCode::SERVICE_UNAVAILABLE] {
        download.lock().unwrap().status = status;
        let count = download.lock().unwrap().requests.len();
        let error = hub.attachment(&thread, &file).await.unwrap_err();
        assert_eq!(error.certainty, "rejected");
        assert!(!format!("{error:?}").contains("private fixture failure"));
        assert!(std::error::Error::source(&error).is_none());
        assert_eq!(download.lock().unwrap().requests.len(), count + 1, "no redirect following or HTTP retry");
    }
    download.lock().unwrap().status = StatusCode::OK;
    let (release, held) = oneshot::channel();
    download.lock().unwrap().hold = Some(held);
    let count = download.lock().unwrap().requests.len();
    let pending = tokio::spawn({
        let hub = hub.clone();
        async move { hub.attachment(&thread, &file).await }
    });
    time::timeout(Duration::from_secs(5), async {
        while download.lock().unwrap().requests.len() == count { tokio::task::yield_now().await; }
    }).await.expect("held download never reached HTTP");
    pending.abort();
    assert!(pending.await.unwrap_err().is_cancelled());
    let _ = release.send(());
    assert_eq!(download.lock().unwrap().requests.len(), count + 1);
    hub.stop().await.unwrap(); server.abort();
}
