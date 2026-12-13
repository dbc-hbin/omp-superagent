use super::*;
use axum::{
    Json, Router,
    routing::post,
};
use tokio::{net::TcpListener, task::JoinSet};
use tokio_tungstenite::accept_async;

const SDP: &str = "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n";
const TOKEN: &str = "offline.jwt.fixture";
const ACCOUNT: &str = "fixture-account";

type Peer = WebSocketStream<TcpStream>;

async fn bounded<T>(operation: impl Future<Output = T>) -> T {
    timeout(Duration::from_secs(3), operation)
        .await
        .expect("loopback operation timed out")
}

#[tokio::test]
async fn redirected_offer_does_not_contact_alternate_origin() {
    let source = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let alternate = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}/calls", source.local_addr().unwrap());
    let destination = format!("http://{}/redirected", alternate.local_addr().unwrap());
    let app = Router::new().route(
        "/calls",
        post(
            move |headers: HeaderMap, Json(data): Json<Value>| async move {
                assert_eq!(headers[AUTHORIZATION], format!("Bearer {TOKEN}"));
                assert_eq!(headers["chatgpt-account-id"], ACCOUNT);
                assert_eq!(headers["openai-alpha"], "quicksilver=v2");
                assert_eq!(headers[ACCEPT_ENCODING], "identity");
                assert_eq!(data["sdp"], SDP);
                assert_eq!(data["session"]["model"], "gpt-live-1-codex");
                assert_eq!(data["session"]["audio"]["output"]["voice"], "cove");
                assert_eq!(data["session"]["delegation"], json!({"type":"client"}));
                (StatusCode::TEMPORARY_REDIRECT, [(LOCATION, destination)])
            },
        ),
    );
    let mut server = JoinSet::new();
    server.spawn(async { axum::serve(source, app).await.unwrap() });
    let login = Login::fixture(TOKEN, ACCOUNT);
    let control = format!("ws://{}/v1/live", alternate.local_addr().unwrap());
    let result = bounded(async {
        tokio::select! {
            biased;
            accepted = alternate.accept() => panic!("alternate origin was contacted: {accepted:?}"),
            result = Control::open_loopback(SDP, &login, (&origin, &control)) => result,
        }
    })
    .await;
    let Err(error) = result else {
        panic!("redirected offer was accepted");
    };
    assert!(error.to_string().contains("redirect was refused"));
}

async fn socket_pair() -> (Socket, Peer) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("ws://{}", listener.local_addr().unwrap());
    bounded(async {
        let (client, server) = tokio::join!(
            connect_async_with_config(url.as_str(), Some(sideband_config()), true),
            async { accept_async(listener.accept().await.unwrap().0).await },
        );
        (client.unwrap().0, server.unwrap())
    })
    .await
}

fn control(socket: Socket) -> Control {
    Control::new(socket, TOKEN, ACCOUNT)
}

async fn send(peer: &mut Peer, event: Value) {
    bounded(peer.send(Message::text(event.to_string())))
        .await
        .unwrap();
}

fn delegation(id: &str, content: Value) -> Value {
    json!({"type":"delegation.created","item":{
        "id":id,"target":"client","type":"delegation","content":content
    }})
}

#[tokio::test]
async fn sideband_keeps_verbatim_drafts_and_only_acknowledges_safe_correlations() {
    let (socket, mut peer) = socket_pair().await;
    let mut client = control(socket);
    send(&mut peer, json!({"type":"session.started"})).await;
    assert_eq!(bounded(client.recv()).await.unwrap(), ControlEvent::Started);

    send(
        &mut peer,
        json!({"type":"session.delegation.created","delegation":{
            "id":"draft_one","type":"delegation","target":"client"
        }}),
    )
    .await;
    assert_eq!(bounded(client.recv()).await.unwrap(), ControlEvent::Other);

    let request = r#"src/GPUPath.ts에서 dispatch("keep_case")를 확인해 줘."#;
    let content = json!([
        {"type":"input_text","text":format!("  {request}\n")},
        {"type":"output_text","text":"NOT owner speech"},
        {"type":"input_text","text":"테스트 2개만 추가해.  "},
    ]);
    send(&mut peer, delegation("draft_one", content.clone())).await;
    assert_eq!(
        bounded(client.recv()).await.unwrap(),
        ControlEvent::Draft {
            id: "draft_one".to_owned(),
            text: Some(format!("{request}\n테스트 2개만 추가해.")),
        },
    );
    bounded(client.draft_result("draft_one", DraftResult::Posted))
        .await
        .unwrap();
    let posted = bounded(peer.next()).await.unwrap().unwrap();
    let posted: Value = serde_json::from_str(posted.to_text().unwrap()).unwrap();
    assert_eq!(posted["type"], "delegation.context.append");
    assert_eq!(posted["delegation_item_id"], "draft_one");
    assert_eq!(posted["channel"], "speakable");
    assert_eq!(posted["content"][0]["type"], "input_text");
    assert!(
        posted["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("written confirmation")
    );
    assert!(
        bounded(client.draft_result("draft_one", DraftResult::Posted))
            .await
            .is_err()
    );

    send(&mut peer, delegation("draft_one", content)).await;
    assert_eq!(bounded(client.recv()).await.unwrap(), ControlEvent::Other);

    send(
        &mut peer,
        json!({"type":"session.delegation.created","delegation":{
            "id":"compact_with_text","type":"delegation","target":"client",
            "content":[{"type":"input_text","text":"Read the README"}]
        }}),
    )
    .await;
    assert_eq!(
        bounded(client.recv()).await.unwrap(),
        ControlEvent::Draft {
            id: "compact_with_text".to_owned(),
            text: Some("Read the README".to_owned()),
        }
    );
    bounded(client.draft_result("compact_with_text", DraftResult::NotPosted))
        .await
        .unwrap();
    let rejected = bounded(peer.next()).await.unwrap().unwrap();
    let rejected: Value = serde_json::from_str(rejected.to_text().unwrap()).unwrap();
    assert_eq!(rejected["delegation_item_id"], "compact_with_text");
    assert!(
        rejected["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("did not confirm posting")
    );
    bounded(client.close()).await;
    assert_session_close(&mut peer).await;
}

async fn assert_session_close(peer: &mut Peer) {
    let close = bounded(peer.next()).await.unwrap().unwrap();
    let close: Value = serde_json::from_str(close.to_text().unwrap()).unwrap();
    assert_eq!(close["type"], "session.close");
    assert!(matches!(
        bounded(peer.next()).await.unwrap().unwrap(),
        Message::Close(_)
    ));
}

#[tokio::test]
async fn sideband_heartbeat_survives_select_cancellation_and_requires_a_pong() {
    let (socket, mut peer) = socket_pair().await;
    let mut client = control(socket);
    // Advance deadlines explicitly, but never let Tokio auto-advance a pong
    // deadline while the kernel still has a loopback frame to deliver.
    let elapse = |duration| async move {
        tokio::time::pause();
        tokio::time::advance(duration).await;
        tokio::time::resume();
    };

    elapse(PING_INTERVAL).await;
    let mut receive = Box::pin(client.recv());
    let ping = bounded(async {
        tokio::select! {
            message = peer.next() => message.unwrap().unwrap(),
            result = &mut receive => panic!("sideband terminated before first ping: {result:?}"),
        }
    })
    .await;
    assert!(matches!(ping, Message::Ping(_)));
    // Tungstenite queues a matching pong on the server when the ping is read.
    // Cancel the in-flight recv before flushing it, as the media select can.
    drop(receive);
    bounded(peer.flush()).await.unwrap();
    send(&mut peer, json!({"type":"session.started"})).await;
    // Observing the following frame proves the client consumed the pong in
    // wire order before the clock is moved to the next heartbeat.
    assert_eq!(bounded(client.recv()).await.unwrap(), ControlEvent::Started);

    elapse(PING_INTERVAL).await;
    let mut receive = Box::pin(client.recv());
    let next_ping = bounded(async {
        tokio::select! {
            message = peer.next() => message.unwrap().unwrap(),
            result = &mut receive => panic!("matching pong did not renew the sideband: {result:?}"),
        }
    })
    .await;
    assert!(matches!(next_ping, Message::Ping(_)));
    assert_ne!(ping, next_ping);

    // Do not flush the automatic second pong.
    drop(receive);
    elapse(PONG_TIMEOUT).await;
    let error = bounded(client.recv()).await.unwrap_err();
    assert!(error.to_string().contains("heartbeat timed out"));
}

#[tokio::test]
async fn terminal_application_events_refuse_receipts_but_still_close_the_session() {
    for event in [
        json!({"type":"error", "message":format!("Reflected {TOKEN} for {ACCOUNT}")}),
        json!({"type":"session.closed"}),
        json!({"type":{"session.started":null}}),
        json!(["session.started"]),
        json!({"type":"delegation.created","item":[
            "positional_draft","delegation","client",[{"type":"input_text","text":"Do not post"}]
        ]}),
        json!({"type":"session.delegation.created","delegation":[
            "positional_compact","delegation","client",[]
        ]}),
        json!({"type":"session.delegation.created","delegation":{
            "id":"positional_part","type":"delegation","target":"client",
            "content":[["input_text","Do not post"]]
        }}),
        delegation("../../malformed", json!([])),
        delegation(
            "too_many",
            json!(vec![json!({"type":"input_text","text":"a"}); MAX_PARTS + 1]),
        ),
    ] {
        let (socket, mut peer) = socket_pair().await;
        let mut client = control(socket);
        send(&mut peer, delegation("pending", json!([]))).await;
        assert_eq!(
            bounded(client.recv()).await.unwrap(),
            ControlEvent::Draft {
                id: "pending".to_owned(),
                text: None,
            },
        );
        send(&mut peer, event).await;
        let error = format!("{:#}", bounded(client.recv()).await.unwrap_err());
        assert!(!error.contains(TOKEN) && !error.contains(ACCOUNT));
        assert!(
            bounded(client.recv())
                .await
                .unwrap_err()
                .to_string()
                .contains("sideband closed")
        );
        assert!(
            bounded(client.draft_result("pending", DraftResult::NoText))
                .await
                .is_err()
        );
        bounded(client.close()).await;
        assert_session_close(&mut peer).await;
    }
}
