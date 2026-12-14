use std::{
    path::PathBuf,
    sync::{Arc, Mutex},
    time::Duration,
};

use anyhow::{Result, ensure};
use axum::{
    Json, Router,
    extract::State,
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use serde_json::{Value, json};
use tokio::{net::TcpListener, task::JoinSet, time::timeout};
use uuid::Uuid;

use crate::{adapter::Hub, store::Store};

use super::{CHUNK_CHARS, InboxItem, Kakao, Policy, loopback_url};

struct Scratch(PathBuf);

impl Scratch {
    fn new() -> Result<Self> {
        let path = std::env::temp_dir().join(format!("omp-kakao-{}", Uuid::new_v4()));
        std::fs::create_dir(&path)?;
        Ok(Self(path))
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[derive(Clone, Default)]
struct Bridge {
    pushes: Arc<Mutex<Vec<Value>>>,
    seen_push_ids: Arc<Mutex<Vec<String>>>,
    push_attempts: Arc<Mutex<usize>>,
    refuse_after: Arc<Mutex<Option<usize>>>,
}

fn authorized(headers: &HeaderMap) -> bool {
    headers
        .get("X-Superagent-Token")
        .is_some_and(|value| value == "test-token")
}

async fn inbox(headers: HeaderMap) -> Response {
    if !authorized(&headers) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    Json(json!({"generation":"gen-1","latest":0,"messages":[]})).into_response()
}

fn fixed_destination() -> Value {
    json!({"botUserId":"900","ownerId":"42","chatId":"777"})
}

async fn destination(headers: HeaderMap) -> Response {
    if !authorized(&headers) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    Json(fixed_destination()).into_response()
}

async fn push(State(bridge): State<Bridge>, headers: HeaderMap, Json(body): Json<Value>) -> Response {
    if !authorized(&headers) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    *bridge.push_attempts.lock().expect("attempts") += 1;
    let destination = fixed_destination();
    if body["expectedDestination"] != destination {
        return StatusCode::FORBIDDEN.into_response();
    }
    if bridge.refuse_after.lock().expect("refuse after").is_some_and(|count|
        bridge.pushes.lock().expect("pushes").len() >= count)
    {
        return StatusCode::CONFLICT.into_response();
    }
    let id = body["pushId"].as_str().unwrap_or_default().to_owned();
    let mut seen = bridge.seen_push_ids.lock().expect("seen");
    let message_id = if let Some(index) = seen.iter().position(|previous| previous == &id) {
        index + 1
    } else {
        seen.push(id.clone());
        bridge.pushes.lock().expect("pushes").push(body);
        seen.len()
    };
    Json(json!({
        "ok":true,"state":"delivered","pushId":id,"destination":destination,"messageId":message_id.to_string()
    })).into_response()
}

struct Fixture {
    hub: Arc<Hub>,
    bridge: Bridge,
    _server: JoinSet<()>,
    _scratch: Scratch,
}

impl Fixture {
    async fn start() -> Result<Self> {
        let scratch = Scratch::new()?;
        let store = Arc::new(Store::open(&scratch.0)?);
        let bridge = Bridge::default();
        let listener = TcpListener::bind(("127.0.0.1", 0)).await?;
        let base = format!("http://{}", listener.local_addr()?);
        let service = Router::new()
            .route("/superagent/inbox", get(inbox))
            .route("/superagent/v2/destination", get(destination))
            .route("/superagent/v2/send", post(push))
            .with_state(bridge.clone());
        let mut server = JoinSet::new();
        server.spawn(async move {
            axum::serve(listener, service).await.expect("Kakao fixture HTTP server");
        });
        let hub = Hub::with_factory(&json!({"kakao":{}}), store.clone(), |platform, _, ctx| {
            ensure!(platform == "kakao");
            Ok(Box::new(Kakao::test_instance(ctx, &base)?))
        })?;
        hub.start().await?;
        hub.ready.send_replace(true);
        Ok(Self { hub, bridge, _server: server, _scratch: scratch })
    }

}

const CURSOR: &str = "kakao:900:777:inbox-cursor";

#[test]
fn code_samples_preserve_literal_tildes() {
    for (code, expected) in [
        ("`~/project`", "~/project"),
        ("```sh\ncd ~/project\n```", "cd ~/project"),
        ("    cd ~/project\n", "cd ~/project"),
    ] {
        assert_eq!(super::plain_text(code), expected);
    }
    assert_eq!(super::plain_text("3~4잔"), "3∼4잔");
}

fn route() -> Value {
    json!({"platform":"kakao","accountId":"900","authorityId":"42","guildId":null,"channelId":"777","threadId":null})
}

#[tokio::test]
async fn later_refusal_does_not_erase_a_confirmed_first_chunk() -> Result<()> {
    let fixture = Fixture::start().await?;
    *fixture.bridge.refuse_after.lock().expect("refuse after") = Some(1);
    let error = fixture.hub.effect("send", &[json!({
        "id":"partial","route":route(),"text":"가".repeat(CHUNK_CHARS * 2 + 1)
    })]).await.expect_err("only one chunk delivered");
    assert_eq!(error.certainty, "uncertain");
    assert_eq!(error.retry_after_ms, None);
    assert_eq!(*fixture.bridge.push_attempts.lock().expect("attempts"), 2);
    assert_eq!(fixture.bridge.pushes.lock().expect("pushes").len(), 1);
    fixture.hub.stop().await
}

#[test]
fn inbound_requires_exact_owner_identity() -> Result<()> {
    let policy = Policy::new("900", "42", "777")?;
    let item = |chat: &str, sender: &str, log: &str, text: &str| InboxItem {
        id: 1,
        stale: false,
        log_id: log.into(),
        chat_id: chat.into(),
        sender_id: sender.into(),
        text: text.into(),
        received_at_ms: 1,
        original_text: Value::Null,
    };
    assert!(policy.inbound(&item("777", "42", "5", "hi")).is_some());
    assert!(policy.inbound(&item("777", "43", "5", "hi")).is_none());
    assert!(policy.inbound(&item("777", "42", "05", "hi")).is_none());
    assert!(policy.inbound(&item("777", "42", "5", "   ")).is_none());
    assert!(Policy::new("42", "42", "777").is_err());
    let directive = "/head worker-path: lab ~/😀\nRead the notes.";
    let written = policy.inbound(&item("777", "42", "5", &format!(" \t{directive} "))).unwrap();
    assert_eq!(written["input"]["text"], directive);
    assert_eq!(written["input"]["ownerWrittenPrefix"], directive.encode_utf16().count());
    let promoted = policy.inbound(&item("777", "42", "5", &format!("\n{directive}"))).unwrap();
    assert_eq!(promoted["input"]["text"], directive);
    assert_eq!(promoted["input"]["ownerWrittenPrefix"], 0);
    let path_only = "/head worker-path: lab ~/notes";
    let changed_path = policy.inbound(&item("777", "42", "5", &format!("{path_only} "))).unwrap();
    assert_eq!(changed_path["input"]["text"], path_only);
    assert_eq!(changed_path["input"]["ownerWrittenPrefix"], 0);
    let unchanged_path = policy.inbound(&item("777", "42", "5", &format!("{path_only}\r\n"))).unwrap();
    assert_eq!(unchanged_path["input"]["ownerWrittenPrefix"], path_only.encode_utf16().count());
    Ok(())
}

#[test]
fn bridge_url_must_be_literal_loopback() {
    let ok = |raw: &str| loopback_url(&url::Url::parse(raw).expect("url"));
    assert!(ok("http://127.0.0.1:8080"));
    assert!(ok("http://127.0.0.1:8080/kakao/"));
    assert!(ok("http://[::1]:8080"));
    assert!(ok("http://127.0.0.1"));
    for bad in [
        "http://localhost:8080",
        "http://0.0.0.0:8080",
        "http://[::]:8080",
        "http://127.0.0.2:8080",
        "http://[::ffff:127.0.0.1]:8080",
        "https://127.0.0.1:8080",
        "http://user:pass@127.0.0.1:8080",
        "http://127.0.0.1:8080/?token=x",
        "http://127.0.0.1:8080/#x",
        "http://bridge.example:8080",
    ] {
        assert!(!ok(bad), "{bad} must be refused");
    }
}

/// Protocol interop: drive this adapter against the TypeScript reference bridge
/// (scripts/kakao-reference-bridge.ts) as a separate process. Needs Bun on PATH;
/// run with `KAKAO_REFERENCE_BRIDGE=1 cargo test kakao::tests::reference_bridge`.
#[tokio::test]
async fn reference_bridge_round_trip() -> Result<()> {
    if std::env::var_os("KAKAO_REFERENCE_BRIDGE").is_none() {
        return Ok(());
    }
    use tokio::io::{AsyncBufReadExt, BufReader};
    let script = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../scripts/kakao-reference-bridge.ts");
    let mut child = tokio::process::Command::new("bun")
        .arg(&script)
        .env("KAKAO_SUPERAGENT_TOKEN", "reference-demo-token-0123456789")
        .env("KAKAO_OWNER_CHAT_ID", "777")
        .env("KAKAO_OWNER_ID", "42")
        .env("KAKAO_BOT_USER_ID", "900")
        .stdout(std::process::Stdio::piped())
        .kill_on_drop(true)
        .spawn()?;
    let mut lines = BufReader::new(child.stdout.take().expect("stdout")).lines();
    let base = timeout(Duration::from_secs(10), lines.next_line()).await??.expect("bridge URL");
    let scratch = Scratch::new()?;
    let store = Arc::new(Store::open(&scratch.0)?);
    let url = base.clone();
    let hub = Hub::with_factory(&json!({"kakao":{}}), store.clone(), move |_, _, ctx| {
        Ok(Box::new(Kakao::test_instance_with_token(ctx, &url, "reference-demo-token-0123456789")?))
    })?;
    hub.start().await?;
    hub.ready.send_replace(true);
    // Wait for the baseline, then inject an owner message through the demo endpoint.
    timeout(Duration::from_secs(10), async {
        while store.get_meta(CURSOR)?.is_none() {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        Ok::<_, anyhow::Error>(())
    })
    .await??;
    let client = reqwest::Client::builder().no_proxy().build()?;
    let injected = client
        .post(format!("{base}/demo/owner-message"))
        .header("X-Superagent-Token", "reference-demo-token-0123456789")
        .json(&json!({"logId":"5001","text":"ping from the owner"}))
        .send()
        .await?;
    ensure!(injected.status().is_success());
    let event = timeout(Duration::from_secs(10), async {
        loop {
            if let Some(event) = store.next(None)? {
                return Ok::<_, anyhow::Error>(event.event);
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await??;
    assert_eq!(event["input"]["id"], "kakao:900:777:5001");
    assert_eq!(event["input"]["text"], "ping from the owner");
    let output = json!({"id":"reply-1","route":route(),"text":"**pong** from HEAD"});
    let first = hub.effect("send", &[output.clone()]).await.map_err(|e| anyhow::anyhow!(e.message))?;
    let again = hub.effect("send", &[output]).await.map_err(|e| anyhow::anyhow!(e.message))?;
    assert_eq!(first, again);
    let reply = timeout(Duration::from_secs(10), lines.next_line()).await??.expect("reply line");
    assert!(reply.ends_with("] pong from HEAD"), "{reply}");
    // The duplicate send must not print a second reply.
    assert!(timeout(Duration::from_millis(1200), lines.next_line()).await.is_err());
    hub.stop().await?;
    child.kill().await?;
    Ok(())
}
