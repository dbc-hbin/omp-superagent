use std::collections::{HashMap, VecDeque};
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Json, Response};
use axum::{Router, routing::post};
use rusqlite::Connection;
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::sync::{Mutex, Semaphore, mpsc};
use tokio::task::JoinHandle;
use tokio_tungstenite::accept_async;
use tokio_tungstenite::{WebSocketStream, tungstenite::Message};
use futures_util::{SinkExt, StreamExt};
use tokio::net::TcpStream;
use tokio::time::timeout;

use crate::adapter::Hub;
use crate::store::Store;

use super::*;
use crate::slack::{Config, Slack, api::Api};

#[path = "card_tests.rs"]
mod cards;
#[path = "command_tests.rs"]
mod commands;
#[path = "context_tests.rs"]
mod context;
#[path = "group_tests.rs"]
mod group;
#[path = "history_contract_tests.rs"]
mod history_contracts;
#[path = "output_tests.rs"]
mod output;
#[path = "picker_tests.rs"]
mod picker;
#[path = "result_attachment_tests.rs"]
mod result_attachment;
#[path = "thread_tests.rs"]
mod thread_titles;
#[path = "transport_contract_tests.rs"]
mod transport_contracts;

const LIMIT: Duration = Duration::from_secs(5);
type Peer = WebSocketStream<TcpStream>;

#[derive(Clone)]
struct SlackFixture {
    websocket: SocketAddr,
    traces: mpsc::UnboundedSender<(String, Value)>,
    card: Arc<Mutex<Value>>,
    history: Arc<Mutex<Vec<Value>>>,
    history_pages: Arc<Mutex<VecDeque<Value>>>,
    api_overrides: Arc<Mutex<HashMap<&'static str, Response>>>,
    hold_channel: Arc<Semaphore>,
    posts: Arc<AtomicUsize>,
    rate_limited_post: Arc<AtomicUsize>,
    update_thread: Arc<Mutex<Option<&'static str>>>,
    root_update_mode: Arc<AtomicUsize>,
}

async fn api(
    State(state): State<SlackFixture>,
    Path(method): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let authorization = if method == "apps.connections.open" {
        "Bearer xapp-fixture"
    } else {
        "Bearer xoxb-fixture"
    };
    if headers
        .get("authorization")
        .and_then(|value| value.to_str().ok())
        != Some(authorization)
    {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({"ok": false, "error": "invalid_auth"})),
        )
            .into_response();
    }
    let args = Value::Object(
        url::form_urlencoded::parse(&body)
            .map(|(key, value)| {
                let parsed = match key.as_ref() {
                    "blocks" | "view" | "files" => {
                        serde_json::from_str(&value).expect("structured Slack form argument")
                    }
                    _ => Value::String(value.into_owned()),
                };
                (key.into_owned(), parsed)
            })
            .collect(),
    );
    if method != "apps.connections.open" && args["team_id"] != "TLOCAL" {
        return Json(json!({"ok":false,"error":"team_not_found"})).into_response();
    }
    state
        .traces
        .send((method.clone(), args.clone()))
        .expect("fixture trace receiver");
    if let Some(reply) = state.api_overrides.lock().await.remove(method.as_str()) {
        return reply;
    }
    if matches!(method.as_str(), "conversations.history" | "conversations.replies")
        && let Some(page) = state.history_pages.lock().await.pop_front()
    {
        return Json(page).into_response();
    }
    let mut reply = match method.as_str() {
        "auth.test" => json!({"team_id":"TLOCAL","user_id":"UBOT","bot_id":"BBOT"}),
        "bots.info" if args["bot"] == "BBOT" => {
            json!({"bot":{"id":"BBOT","app_id":"ALOCAL","user_id":"UBOT"}})
        }
        "users.info" if args["user"] == "UOWNER" => {
            json!({"user":{"id":"UOWNER","is_bot":false,"team_id":"TLOCAL"}})
        }
        "apps.connections.open" => {
            json!({"url":format!("ws://{}/socket?ticket=fixture",state.websocket)})
        }
        "conversations.info" if args["channel"] == "CWAIT" => {
            state
                .hold_channel
                .acquire()
                .await
                .expect("fixture channel permit")
                .forget();
            json!({"channel":{"id":"CWAIT","is_member":true,"context_team_id":"TLOCAL"}})
        }
        "conversations.info" if args["channel"] == "CALLOWED" => {
            json!({"channel":{
                "id":"CALLOWED","is_member":true,"context_team_id":"TLOCAL","name":"workroom",
                "topic":{"value":""},"purpose":{"value":"Native Slack purpose"}
            }})
        }
        "conversations.info" if args["channel"] == "DOWNER" => {
            json!({"channel":{"id":"DOWNER","is_im":true,"user":"UOWNER","context_team_id":"TLOCAL"}})
        }
        "reactions.add" => json!({}),
        "chat.postMessage" => {
            let post = state.posts.fetch_add(1, Ordering::Relaxed) + 1;
            if post == state.rate_limited_post.load(Ordering::Relaxed) {
                return (
                    StatusCode::TOO_MANY_REQUESTS,
                    [("retry-after", "1")],
                    Json(json!({"ok":false,"error":"ratelimited"})),
                ).into_response();
            }
            let mut card = args;
            card["ts"] = json!(format!("2000.{post:06}"));
            card["type"] = json!("message");
            card["user"] = json!("UBOT");
            card["bot_id"] = json!("BBOT");
            card["team"] = json!("TLOCAL");
            let result = json!({"channel":card["channel"],"ts":card["ts"],"message":card});
            *state.card.lock().await = card;
            result
        }
        "conversations.replies" if args["ts"] == "1000.000001" => {
            let history = state.history.lock().await;
            if let Some(exact) = history.iter().find(|message| message["ts"] == args["oldest"]) {
                json!({"messages":[exact]})
            } else {
                json!({"messages":[state.card.lock().await.clone()]})
            }
        }
        "conversations.history" if args["channel"] == "CALLOWED" => {
            let card = state.card.lock().await;
            json!({"messages": [*card]})
        }
        "conversations.history" if args["channel"] == "DOWNER" => {
            json!({"messages": &*state.history.lock().await})
        }
        "chat.update" => {
            let mut card = state.card.lock().await;
            let mode = state.root_update_mode.load(Ordering::Relaxed);
            if mode != 2 {
                let old_id = (mode == 3).then(|| card["blocks"][0]["block_id"].clone());
                card["blocks"] = args["blocks"].clone();
                card["text"] = args["text"].clone();
                if let Some(id) = old_id {
                    card["blocks"][0]["block_id"] = id;
                }
            }
            if mode == 0 {
                let mut receipt = card.clone();
                if let Some(thread) = *state.update_thread.lock().await {
                    receipt["thread_ts"] = json!(thread);
                }
                json!({"channel":args["channel"],"ts":args["ts"],"message":receipt})
            } else if mode == 1 {
                json!({"channel":args["channel"],"ts":args["ts"],"text":args["text"],
                    "message":{"text":args["text"],"user":"UBOT"}})
            } else {
                json!({"channel":args["channel"],"ts":args["ts"],"text":args["text"]})
            }
        }
        "chat.getPermalink" if args["channel"] == "CALLOWED" && args.get("conversation_id").is_none() => {
            let ts = args["message_ts"].as_str().expect("message timestamp");
            json!({"channel":"CALLOWED",
                "permalink":format!("https://workspace.slack.com/archives/CALLOWED/p{}?thread_ts=1000.000001&cid=CALLOWED", ts.replace('.', ""))})
        }
        "views.open" => json!({"view":{"id":"VMODAL"}}),
        "files.getUploadURLExternal" if args["filename"].as_str().is_some_and(|name| name.ends_with(".txt")) => {
            json!({"file_id":"FOUTPUT","upload_url":"https://files.slack.com/upload/v1/output"})
        }
        "files.getUploadURLExternal" => json!({
            "file_id":"FRESULT","upload_url":"https://files.slack.com/upload/v1/result"
        }),
        "files.completeUploadExternal" => json!({"files":[{"id":args["files"][0]["id"]}]}),
        _ => return Json(json!({"ok":false,"error":"invalid_arguments"})).into_response(),
    };
    reply["ok"] = json!(true);
    Json(reply).into_response()
}

struct Fixture {
    api: Api,
    root: PathBuf,
    store: Arc<Store>,
    hub: Arc<Hub>,
    websocket: TcpListener,
    traces: mpsc::UnboundedReceiver<(String, Value)>,
    state: SlackFixture,
    server: JoinHandle<()>,
}

impl Fixture {
    async fn new() -> Self {
        Self::with_config(json!({"slack":{}})).await
    }

    async fn with_config(config: Value) -> Self {
        let root = std::env::temp_dir().join(format!("omp-slack-rust-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&root).expect("fixture state directory");
        let store = Arc::new(Store::open(&root).expect("fixture durable store"));
        let websocket = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("fixture WebSocket port");
        let api_listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("fixture API port");
        let api_addr = api_listener.local_addr().expect("fixture API address");
        let (trace_tx, traces) = mpsc::unbounded_channel();
        let state = SlackFixture {
            websocket: websocket.local_addr().expect("fixture websocket address"),
            traces: trace_tx,
            card: Arc::new(Mutex::new(Value::Null)),
            history: Arc::new(Mutex::new(Vec::new())),
            history_pages: Arc::new(Mutex::new(VecDeque::new())),
            api_overrides: Arc::new(Mutex::new(HashMap::new())),
            hold_channel: Arc::new(Semaphore::new(0)),
            posts: Arc::new(AtomicUsize::new(0)),
            rate_limited_post: Arc::new(AtomicUsize::new(0)),
            update_thread: Arc::new(Mutex::new(None)),
            root_update_mode: Arc::new(AtomicUsize::new(0)),
        };
        let app = Router::new()
            .route("/api/{method}", post(api))
            .route("/upload/v1/result", post(result_attachment::upload))
            .route("/upload/v1/output", post(output::upload))
            .route("/files-pri/TLOCAL-FFILE/file.txt", axum::routing::get(transport_contracts::download))
            .with_state(state.clone());
        let server = tokio::spawn(async move {
            axum::serve(api_listener, app)
                .await
                .expect("fixture API server")
        });
        let mut sdk_api = None;
        let hub = Hub::with_factory(&config, store.clone(), |name, settings, ctx| {
            assert_eq!(name, "slack");
            let config = Config {
                bot_token_env: String::new(),
                app_token_env: String::new(),
                owner_id: "UOWNER".into(),
                team_id: "TLOCAL".into(),
                allowed_channel_ids: ["CALLOWED".into(), "CWAIT".into()].into_iter().collect(),
                require_addressing: settings["requireAddressing"] == true,
            };
            let api = Api::local(ctx.http.clone(), api_addr);
            sdk_api = Some(api.clone());
            Ok(Box::new(Slack::with_api(config, ctx, api)))
        })
        .expect("fixture hub");
        Self {
            api: sdk_api.expect("fixture SDK API"),
            root,
            store,
            hub,
            websocket,
            traces,
            state,
            server,
        }
    }

    async fn start(&self, app: &str) -> (Peer, anyhow::Result<()>) {
        let client = self.hub.start();
        let server = self.accept(app);
        timeout(LIMIT, async {
            let (result, peer) = tokio::join!(client, server);
            (peer, result)
        })
        .await
        .expect("fixture app handshake")
    }

    async fn accept(&self, app: &str) -> Peer {
        let (stream, _) = self
            .websocket
            .accept()
            .await
            .expect("Slack adapter connects");
        let mut peer = accept_async(stream).await.expect("upgrade Slack adapter");
        send(
            &mut peer,
            json!({"type":"hello","connection_info":{"app_id":app}}),
        )
        .await;
        peer
    }

    async fn called(&mut self, name: &str) -> Value {
        timeout(LIMIT, async {
            while let Some((method, args)) = self.traces.recv().await {
                if method == name {
                    return args;
                }
            }
            panic!("fixture trace stream closed");
        })
        .await
        .expect("expected Slack API request")
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        self.server.abort();
        if let Err(error) = std::fs::remove_dir_all(&self.root) {
            eprintln!("Could not remove Slack fixture directory: {error}");
        }
    }
}

async fn send(peer: &mut Peer, body: Value) {
    peer.send(Message::Text(body.to_string().into()))
        .await
        .expect("send Slack envelope");
}

async fn ack(peer: &mut Peer) -> Value {
    timeout(LIMIT, async {
        loop {
            match peer
                .next()
                .await
                .expect("active Slack connection")
                .expect("Slack WebSocket frame")
            {
                Message::Text(text) => {
                    return serde_json::from_str(&text).expect("Slack wire ACK JSON");
                }
                Message::Ping(_) => peer.flush().await.expect("pong"),
                frame => panic!("unexpected Slack wire frame: {frame:?}"),
            }
        }
    })
    .await
    .expect("Slack envelope ACK")
}

fn message(envelope: &str, channel: &str, text: &str) -> Value {
    json!({
        "type":"events_api", "envelope_id":envelope, "accepts_response_payload":false,
        "payload": {"type":"event_callback","team_id":"TLOCAL","api_app_id":"ALOCAL",
            "event":{"type":"message","channel":channel,"user":"UOWNER","ts":"1000.000001","text":text}},
    })
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn sdk_child_exit_restores_intake_without_replaying_an_uncertain_post() {
    let mut fixture = Fixture::new().await;
    let (_old_peer, started) = fixture.start("ALOCAL").await;
    started.unwrap();
    fixture.hub.ready.send_replace(true);
    let old = fixture.api.sdk().await.unwrap_or_else(|_| panic!("original SDK"));
    let card = fixture.state.card.clone();
    let held = card.lock().await;
    let hub = fixture.hub.clone();
    let posted = tokio::spawn(async move {
        hub.effect("send", &[json!({"id":"interrupted-post","route":{
            "platform":"slack","accountId":"TLOCAL:UBOT","authorityId":"UOWNER",
            "guildId":"TLOCAL","channelId":"CALLOWED","threadId":null
        },"text":"one attempted post"})]).await
    });
    fixture.called("chat.postMessage").await;
    fixture.state.api_overrides.lock().await.insert("auth.test", (
        StatusCode::SERVICE_UNAVAILABLE, Json(json!({"ok":false,"error":"service_unavailable"})),
    ).into_response());
    nix::sys::signal::kill(nix::unistd::Pid::from_raw(old.pid() as i32), nix::sys::signal::Signal::SIGKILL)
        .expect("kill only the captured fixture SDK child");
    let error = timeout(LIMIT, posted).await.unwrap().unwrap().expect_err("lost post response is uncertain");
    assert_eq!(error.certainty, "uncertain");
    drop(held);
    let mut restored = timeout(LIMIT, fixture.accept("ALOCAL")).await.expect("replacement SDK socket");
    fixture.called("auth.test").await;
    fixture.called("auth.test").await;
    assert!(!fixture.state.api_overrides.lock().await.contains_key("auth.test"));
    assert_ne!(fixture.api.sdk().await.unwrap_or_else(|_| panic!("replacement SDK")).pid(), old.pid());
    send(&mut restored, message("after-crash", "CALLOWED", "fresh request")).await;
    assert_eq!(ack(&mut restored).await["envelope_id"], "after-crash");
    send(&mut restored, message("redelivered", "CALLOWED", "fresh request")).await;
    assert_eq!(ack(&mut restored).await["envelope_id"], "redelivered");
    let db = Connection::open(fixture.root.join("coordination.sqlite")).unwrap();
    let count: i64 = db.query_row(
        "SELECT COUNT(*) FROM gateway_events WHERE json_extract(data,'$.kind')='message'",
        [], |row| row.get(0)).unwrap();
    assert_eq!(count, 1);
    assert_eq!(fixture.state.posts.load(Ordering::Relaxed), 1, "uncertain send must never be replayed");
    fixture.hub.stop().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn real_socket_waits_for_ready_and_sqlite_then_acks_exact_delivery() {
    let mut fixture = Fixture::new().await;
    let (mut peer, started) = fixture.start("ALOCAL").await;
    started.expect("authenticated Slack adapter");
    send(&mut peer, message("first", "CWAIT", "!help")).await;
    peer.send(Message::Ping(vec![41].into()))
        .await
        .expect("server ping");
    let frame = timeout(LIMIT, peer.next())
        .await
        .expect("peer heartbeat")
        .expect("pong frame")
        .expect("pong response");
    assert_eq!(frame, Message::Pong(vec![41].into()));
    assert!(
        fixture
            .store
            .next(None)
            .expect("read durable queue")
            .is_none()
    );
    fixture.hub.ready.send(true).expect("open native readiness");
    fixture.called("conversations.info").await;
    let mut writer = Connection::open(fixture.root.join("coordination.sqlite"))
        .expect("independent SQLite writer");
    let transaction = writer
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .expect("block admission");
    fixture.state.hold_channel.add_permits(1);
    assert!(
        timeout(Duration::from_millis(200), peer.next())
            .await
            .is_err(),
        "ACK arrived before SQLite commit"
    );
    transaction
        .rollback()
        .expect("let durable admission commit");
    assert_eq!(ack(&mut peer).await, json!({"envelope_id":"first","payload":{}}));
    let row = fixture
        .store
        .next(None)
        .expect("read admitted event")
        .expect("durable input");
    assert_eq!(
        row.event["input"]["id"],
        "slack:TLOCAL:UBOT:CWAIT:1000.000001:original"
    );
    assert_eq!(row.event["input"]["messageId"], "1000.000001");
    assert_eq!(row.event["input"]["text"], "/help");
    fixture.state.hold_channel.add_permits(2);
    send(&mut peer, message("retry", "CWAIT", "!help")).await;
    assert_eq!(ack(&mut peer).await, json!({"envelope_id":"retry","payload":{}}));
    assert_eq!(fixture.store.pending().expect("read pending count"), 1);
    let mut command = json!({
        "type":"slash_commands", "envelope_id":"slash", "accepts_response_payload":true,
        "payload":{
            "api_app_id":"ALOCAL", "team_id":"TLOCAL", "channel_id":"CALLOWED", "user_id":"UOWNER",
            "command":"/superagent-model", "text":" inspect preset ", "trigger_id":"opaque-private-trigger",
            "response_url":"https://hooks.slack.com/private-response", "token":"legacy-private-token",
        },
    });
    send(&mut peer, command.clone()).await;
    let response = ack(&mut peer).await;
    assert_eq!(response["envelope_id"], "slash");
    assert_eq!(response["payload"]["response_type"], "ephemeral");
    let slash = fixture
        .store
        .next(Some(row.sequence + 1))
        .expect("look for command")
        .expect("durable slash command");
    let input = &slash.event["input"];
    assert_eq!(
        input["id"],
        "slack:TLOCAL:UBOT:CALLOWED:invocation:4be65ca744d2fd22157216f5fc34a722497147182acdce731a5c598496d83a57"
    );
    assert!(input["messageId"].is_null());
    assert_eq!(input["text"], "/model inspect preset");
    assert!(!input.to_string().contains("private-"));
    command["envelope_id"] = json!("slash-retry");
    command["accepts_response_payload"] = json!(false);
    send(&mut peer, command).await;
    assert_eq!(ack(&mut peer).await, json!({"envelope_id":"slash-retry","payload":{}}));
    assert_eq!(fixture.store.pending().expect("deduped slash command"), 2);

    let mut share = message("share", "CALLOWED", "From now on, answer like a mentor.");
    share["payload"]["event"]["attachments"] = json!([{"is_msg_unfurl":true,"text":"copied content"}]);
    send(&mut peer, share).await;
    assert_eq!(ack(&mut peer).await, json!({"envelope_id":"share","payload":{}}));
    let shared = fixture
        .store
        .next(Some(slash.sequence + 1))
        .expect("read share admission")
        .expect("durable share");
    assert_eq!(shared.event["input"]["text"], "From now on, answer like a mentor.");
    assert_eq!(shared.event["input"]["unresolvedReply"], true);
    assert!(!shared.event.to_string().contains("copied content"));
    writer.execute_batch("CREATE TRIGGER fail_input BEFORE INSERT ON gateway_events
        BEGIN SELECT RAISE(ABORT, 'fixture input admission failure'); END;").unwrap();
    let mut retryable = message("failed-input", "CALLOWED", "retryable owner input");
    retryable["payload"]["event"]["ts"] = json!("1009.000001");
    send(&mut peer, retryable.clone()).await;
    assert!(timeout(Duration::from_millis(100), peer.next()).await.is_err());
    assert_eq!(fixture.store.pending().unwrap(), 3);
    writer.execute_batch("DROP TRIGGER fail_input").unwrap();
    retryable["envelope_id"] = json!("retryable-input");
    send(&mut peer, retryable.clone()).await;
    assert_eq!(ack(&mut peer).await, json!({"envelope_id":"retryable-input","payload":{}}));
    let recovered = fixture.store.next(Some(shared.sequence + 1)).unwrap().unwrap();
    assert_eq!(recovered.event["input"]["messageId"], "1009.000001");
    assert_eq!(recovered.event["input"]["text"], "retryable owner input");
    retryable["envelope_id"] = json!("input-duplicate");
    send(&mut peer, retryable).await;
    assert_eq!(ack(&mut peer).await, json!({"envelope_id":"input-duplicate","payload":{}}));
    assert_eq!(fixture.store.pending().unwrap(), 4);
    fixture.hub.stop().await.expect("stop Slack adapter");
}

#[tokio::test]
async fn startup_and_reconnect_require_fresh_matching_slack_hello() {
    let bad = Fixture::new().await;
    let (_peer, result) = bad.start("AOTHER").await;
    assert!(
        result
            .expect_err("foreign application must not start")
            .to_string()
            .contains("does not match")
    );

    let fixture = Fixture::new().await;
    let (mut peer, result) = fixture.start("ALOCAL").await;
    result.expect("matching app starts");
    fixture.hub.ready.send(true).expect("open native readiness");
    peer.close(None)
        .await
        .expect("drop old Socket Mode transport");
    let mut replacement = timeout(Duration::from_secs(10), fixture.accept("AOTHER"))
        .await
        .expect("replacement socket");
    assert!(
        timeout(LIMIT, replacement.next())
            .await
            .expect("foreign connection closed")
            .is_none_or(|frame| !matches!(frame, Ok(Message::Text(_))))
    );
    assert!(fixture.store.next(None).expect("inspect ingress").is_none());
    let mut restored = timeout(Duration::from_secs(10), fixture.accept("ALOCAL"))
        .await
        .expect("matching replacement socket");
    send(&mut restored, message("restored", "CALLOWED", "authorized")).await;
    assert_eq!(ack(&mut restored).await, json!({"envelope_id":"restored","payload":{}}));
    let row = fixture
        .store
        .next(None)
        .expect("inspect ingress")
        .expect("reconnect marker");
    assert_eq!(row.event["kind"], "reconnect");
    assert_eq!(row.event["historyRecovery"], true);
    assert_eq!(row.event["historyPlatform"], "slack");
    assert!(row.event["historyBeforeUs"].as_i64().is_some());
    assert_eq!(fixture.store.pending().expect("inspect pending ingress"), 2);
    fixture.hub.stop().await.expect("stop Slack adapter");
}

#[tokio::test]
async fn slack_gateway_history_uses_the_cutoff_of_each_pending_gap() -> anyhow::Result<()> {
    use crate::server::tests::{GatewayClient, LifecycleFixture, SocketDir};

    let mut fixture = Fixture::new().await;
    let (_peer, started) = fixture.start("ALOCAL").await;
    started?;
    fixture.hub.ready.send_replace(true);
    let route = json!({"platform":"slack","accountId":"TLOCAL:UBOT","authorityId":"UOWNER",
        "guildId":null,"channelId":"DOWNER","threadId":null});
    let message = |ts: &str, text: &str| json!({"type":"message","user":"UOWNER","ts":ts,"text":text});
    let mut later_edit = message("1750000000.000100", "edited in gap B");
    later_edit["edited"] = json!({"user":"UOWNER","ts":"1750000000.000103"});
    *fixture.state.history.lock().await = vec![
        message("1750000000.000103", "gap B only"),
        message("1750000000.000101", "gap A only"),
        later_edit,
    ];
    let gap = |cutoff: i64| json!({"kind":"reconnect","historyRecovery":true,
        "historyPlatform":"slack","historyBeforeUs":cutoff});
    fixture.store.admit(&gap(1_750_000_000_000_102))?;
    let queue = fixture.store.next(None)?.expect("gap A");
    fixture.store.admit(&json!({"kind":"message","input":{"id":"slash","route":route,
        "messageId":null,"text":"/new","receivedAt":0,"attachments":[]}}))?;
    fixture.store.admit(&gap(1_750_000_000_000_104))?;
    let root = SocketDir::new()?;
    let client = GatewayClient::with_adapters(&root, fixture.store.clone(), Arc::new(LifecycleFixture), fixture.hub.clone()).await?;
    let read = |sequence| json!({"id":uuid::Uuid::new_v4().to_string(),"operation":"fetchAfter",
        "args":[route,"1750000000.000099",sequence]});

    let first = client.call("/effect", &read(queue.sequence)).await?;
    assert_eq!(first["ok"], true);
    assert_eq!(first["value"].as_array().expect("history inputs").iter().map(|input| &input["text"])
        .collect::<Vec<_>>(), [&json!("gap A only")]);
    assert_eq!(fixture.called("conversations.history").await["latest"], "1750000000.000102");
    fixture.store.receipt(queue.sequence, crate::store::GatewayReceipt::Accepted)?;
    let slash = fixture.store.next(None)?.expect("intervening slash command");
    assert_eq!(slash.event["input"]["id"], "slash");
    fixture.store.receipt(slash.sequence, crate::store::GatewayReceipt::Accepted)?;
    let queue = fixture.store.next(None)?.expect("gap B");
    let second = client.call("/effect", &read(queue.sequence)).await?;
    assert_eq!(second["ok"], true);
    assert_eq!(second["value"].as_array().expect("history inputs").iter().map(|input| &input["text"])
        .collect::<Vec<_>>(), [&json!("edited in gap B"), &json!("gap A only"), &json!("gap B only")]);
    assert_eq!(fixture.called("conversations.history").await["latest"], "1750000000.000104");

    client.server.close().await?;
    fixture.hub.stop().await
}

#[path = "ingress_parity_tests.rs"]
mod ingress_parity;

#[tokio::test]
async fn slack_joined_answer_links_only_verified_original_and_bot_messages() -> anyhow::Result<()> {
    use crate::server::tests::{GatewayClient, LifecycleFixture, SocketDir};

    let mut fixture = Fixture::new().await;
    let (_peer, started) = fixture.start("ALOCAL").await;
    started?;
    let root = SocketDir::new()?;
    let client = GatewayClient::with_adapters(&root, fixture.store.clone(), Arc::new(LifecycleFixture), fixture.hub.clone()).await?;
    let route = json!({
        "platform":"slack","accountId":"TLOCAL:UBOT","authorityId":"UOWNER",
        "guildId":"TLOCAL","channelId":"CALLOWED","threadId":"1000.000001"
    });
    let source = json!({"type":"message","user":"UOWNER","ts":"1000.000005",
        "thread_ts":"1000.000001","text":"Include this detail","channel":"CALLOWED","team":"TLOCAL"});
    let answer = fixture.hub.effect("send", &[json!({"id":"first-answer","route":route,"text":"Shared answer"})]).await?;
    let _post = fixture.called("chat.postMessage").await;
    let send = |output_id: &str| json!({
        "id":uuid::Uuid::new_v4().to_string(),"operation":"send",
        "args":[{"id":output_id,"route":route,"text":"","replyTo":{
            "route":route,"messageId":source["ts"],"requireExisting":true,"joinedAnswerId":answer
        }}]
    });

    let mut wrong_thread = source.clone();
    wrong_thread["thread_ts"] = json!("1000.000002");
    *fixture.state.history.lock().await = vec![wrong_thread];
    assert_eq!(client.call("/effect", &send("wrong-root")).await?["certainty"], "rejected");
    assert_eq!(fixture.state.posts.load(Ordering::Relaxed), 1);
    *fixture.state.history.lock().await = vec![source.clone()];
    let mut request = send("confirmed-joined");
    for method in ["conversations.info", "conversations.replies", "chat.getPermalink"] {
        fixture.state.api_overrides.lock().await.insert(method, (
            StatusCode::TOO_MANY_REQUESTS,
            [("retry-after", "7")],
            Json(json!({"ok":false,"error":"ratelimited"})),
        ).into_response());
        let rejected = client.call("/effect", &request).await?;
        assert_eq!(rejected["ok"], false, "{method}: {rejected}");
        assert_eq!(rejected["certainty"], "rejected", "{method}: {rejected}");
        assert_eq!(rejected["retryAfterMs"], 7_000, "{method}: {rejected}");
        let clock_key = format!(
            "gateway:slack-joined-rejected-at:{}",
            request["id"].as_str().context("Joined effect ID")?
        );
        let saved_clock = fixture
            .store
            .get_meta(&clock_key)?
            .context("Committed preflight clock")?;
        assert!(saved_clock.parse::<i64>()? > 0);
        assert_eq!(client.call("/effect", &request).await?, rejected);
        assert_eq!(fixture.store.get_meta(&clock_key)?.as_deref(), Some(saved_clock.as_str()));
        assert_eq!(fixture.state.posts.load(Ordering::Relaxed), 1);
        request["id"] = json!(uuid::Uuid::new_v4().to_string());
    }

    fixture.state.rate_limited_post.store(2, Ordering::Relaxed);
    let post_attempt = send("rate-limited-post");
    let rejected = client.call("/effect", &post_attempt).await?;
    assert_eq!(rejected["ok"], false);
    assert_eq!(rejected["certainty"], "rejected");
    assert!(rejected.get("retryAfterMs").is_none());
    let post_clock = format!(
        "gateway:slack-joined-rejected-at:{}",
        post_attempt["id"].as_str().context("Joined post effect ID")?
    );
    assert!(fixture.store.get_meta(&post_clock)?.is_none());
    assert_eq!(client.call("/effect", &post_attempt).await?, rejected);
    assert_eq!(fixture.state.posts.load(Ordering::Relaxed), 2);
    assert_eq!(fixture.state.card.lock().await["ts"], answer);
    fixture.called("chat.postMessage").await;

    let receipt = client.call("/effect", &request).await?;
    assert_eq!(receipt["ok"], true, "{receipt}");
    let post = fixture.called("chat.postMessage").await;
    assert_eq!(post["thread_ts"], route["threadId"]);
    let content = &post["blocks"][0]["elements"][0]["elements"];
    assert_eq!(content[0]["url"], "https://workspace.slack.com/archives/CALLOWED/p1000000005?thread_ts=1000.000001&cid=CALLOWED");
    assert_eq!(content[2]["url"], "https://workspace.slack.com/archives/CALLOWED/p2000000001?thread_ts=1000.000001&cid=CALLOWED");
    assert_eq!(client.call("/effect", &request).await?, receipt);
    assert_eq!(fixture.state.posts.load(Ordering::Relaxed), 3);
    client.server.close().await?;
    fixture.hub.stop().await
}
