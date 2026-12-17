use super::*;
use std::{collections::HashMap, path::PathBuf, sync::{OnceLock, atomic::AtomicBool}};

use axum::{Json, Router, body::to_bytes, extract::{Request, State as HttpState}, http::StatusCode, response::{IntoResponse, Response}};
use tokio::{net::TcpListener, sync::{Mutex as AsyncMutex, RwLock}};
use tokio_util::task::AbortOnDropHandle;

use crate::{adapter::{Context, Hub}, server::tests::{GatewayClient, LifecycleFixture, SocketDir}, store::Store};
use crate::discord::{Cards, Config, Discord, Identity, Presence, releases, rest::Rest};

#[derive(Default)]
struct Remote {
    channel: Option<Value>,
    messages: Vec<Value>,
    mutations: Vec<(String, Value)>,
    denied: bool,
    uncertain_channel: bool,
    uncertain_message: bool,
    hide_history: bool,
    delay_message: bool,
}

fn error(status: StatusCode, code: u64) -> Response {
    (status, Json(json!({"code":code,"message":"Offline Discord fixture"}))).into_response()
}

async fn request(HttpState(remote): HttpState<Arc<Mutex<Remote>>>, request: Request) -> Response {
    assert_eq!(request.headers().get("authorization").unwrap(), "Bot offline-token");
    let method = request.method().as_str().to_owned();
    let path = request.uri().path().strip_prefix("/api/v10").unwrap().to_owned();
    let bytes = to_bytes(request.into_body(), 32 * 1024).await.unwrap();
    let body: Value = if bytes.is_empty() { Value::Null } else { serde_json::from_slice(&bytes).unwrap() };
    let (value, delay) = {
    let mut remote = remote.lock().unwrap();
    if remote.denied { return error(StatusCode::FORBIDDEN, 50013); }
    if method != "GET" { remote.mutations.push((format!("{method} {path}"), body.clone())); }
    let value = match (method.as_str(), path.as_str()) {
        ("GET", "/guilds/77/channels") => json!(remote.channel.iter().collect::<Vec<_>>()),
        ("POST", "/guilds/77/channels") => {
            let mut channel = body;
            channel["id"] = json!("100");
            channel["guild_id"] = json!("77");
            remote.channel = Some(channel.clone());
            if std::mem::take(&mut remote.uncertain_channel) { return Json(json!({"unverified":true})).into_response(); }
            channel
        }
        ("GET", "/channels/100") => match &remote.channel {
            Some(channel) => channel.clone(),
            None => return error(StatusCode::NOT_FOUND, 10003),
        },
        ("PATCH", "/channels/100") => {
            let channel = remote.channel.as_mut().unwrap();
            for (key, value) in body.as_object().unwrap() { channel[key] = value.clone(); }
            channel.clone()
        }
        ("GET", "/channels/100/messages") => {
            if remote.hide_history { json!([]) } else { json!(remote.messages) }
        }
        ("POST", "/channels/100/messages") => {
            let mut message = body;
            message["id"] = json!((101 + remote.mutations.len()).to_string());
            message["channel_id"] = json!("100");
            message["author"] = json!({"id":"71","bot":true});
            remote.messages.push(message.clone());
            if std::mem::take(&mut remote.uncertain_message) { return Json(json!({"unverified":true})).into_response(); }
            message
        }
        (method @ ("GET" | "PATCH"), path) if path.starts_with("/channels/100/messages/") => {
            let id = path.rsplit('/').next().unwrap();
            let Some(message) = remote.messages.iter_mut().find(|message| message["id"] == id) else {
                return error(StatusCode::NOT_FOUND, 10008);
            };
            if method == "PATCH" {
                for (key, value) in body.as_object().unwrap() { message[key] = value.clone(); }
            }
            message.clone()
        }
        _ => panic!("unexpected dashboard REST operation {method} {path}"),
    };
    (value, remote.delay_message && method == "POST" && path == "/channels/100/messages")
    };
    if delay { time::sleep(Duration::from_millis(100)).await; }
    Json(value).into_response()
}

struct Fixture {
    root: SocketDir,
    store: Arc<Store>,
    adapters: Arc<Hub>,
    state: Arc<State>,
    remote: Arc<Mutex<Remote>>,
    _http: AbortOnDropHandle<()>,
}

fn native(ctx: Context, rest: Arc<Rest>) -> Arc<State> {
    Arc::new(State {
        ctx, rest,
        config: Config::deserialize(json!({"tokenEnv":"OFFLINE","ownerId":"42",
            "allowedGuildIds":["77"],"allowedChannelIds":["88"]})).unwrap(),
        identity: OnceLock::from(Identity { account:"71".into(), application:"72".into() }),
        channels: RwLock::new(HashMap::new()), excluded_owner_log: AsyncMutex::new(None),
        voice: None, cards: Cards::default(), purpose_lock: AsyncMutex::new(()),
        presence: Presence::default(), releases: releases::ReleaseUpdates::new().unwrap(),
        typing: Arc::default(),
        stopping: AtomicBool::new(false), dashboard: Dashboard::default(),
    })
}

impl Fixture {
    async fn new() -> Self {
        let root = SocketDir::new().unwrap();
        let store = Arc::new(Store::open(&root.0).unwrap());
        let remote = Arc::new(Mutex::new(Remote::default()));
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let api = format!("http://{}", listener.local_addr().unwrap());
        let router = Router::new().fallback(request).with_state(remote.clone());
        let http = tokio::spawn(async move { axum::serve(listener, router).await.unwrap(); });
        let mut state = None;
        let adapters = Hub::with_factory(&json!({"discord":{}}), store.clone(), |_, _, ctx| {
            let mut rest = Rest::new(ctx.http.clone(), "offline-token".into())?;
            rest.set_api(api.clone());
            let current = native(ctx, Arc::new(rest));
            state = Some(current.clone());
            Ok(Box::new(Discord { state: current, task: AsyncMutex::new(None) }))
        }).unwrap();
        Self { root, store, adapters, state: state.unwrap(), remote, _http: AbortOnDropHandle::new(http) }
    }

    async fn publish(&self, card: &Value) -> Effect<()> {
        self.state.publish_dashboard("77", card, &CancellationToken::new()).await
    }
}

fn rendered() -> String {
    let output = std::process::Command::new("bun").args(["--no-env-file","-e",r#"
        import { renderDashboard } from './src/runtime/dashboard.ts';
        const now = Date.UTC(2026, 11, 14, 3);
        console.log(renderDashboard({
            head: { state: '작업 중', model: 'provider/head-model' },
            lanes: [{ title: '검증 🔧 <@42>', state: '대기', model: 'provider/lane-model' }],
            laneCount: 1, usage: 'provider — 82% 남음',
            jobs: [
                { id: 'once', label: '예약 확인', state: 'scheduled', lastRun: 'none',
                  schedule: { kind: 'once', at: now + 60000 }, nextAt: now + 60000 },
                { id: 'cron', label: '정기 확인', state: 'scheduled', lastRun: 'none',
                  schedule: { kind: 'calendar', expression: '0 * * * *', timezone: 'Asia/Seoul' },
                  nextAt: now + 3600000 },
            ],
        }));
    "#]).current_dir(PathBuf::from(env!("CARGO_MANIFEST_DIR")).parent().unwrap())
        .output().expect("run actual dashboard renderer");
    assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
    String::from_utf8(output.stdout).unwrap()
}

#[tokio::test]
async fn native_dashboard_reuses_private_board_and_requires_ready_controller() {
    let fixture = Fixture::new().await;
    let text = rendered();
    let client = GatewayClient::with_adapters(&fixture.root, fixture.store.clone(),
        Arc::new(LifecycleFixture), fixture.adapters.clone()).await.unwrap();
    assert_eq!(client.call("/dashboard/guild", &json!({"text":text,"guildId":"77"})).await.unwrap()["ok"], false);
    let stream = client.events(&fixture.root).await.unwrap();
    assert_eq!(client.call("/dashboard/guild", &json!({"text":text,"guildId":"77"})).await.unwrap()["ok"], false);
    assert_eq!(client.call("/ready", &json!({})).await.unwrap()["ok"], true);
    for text in ["not a card".to_owned(), "x".repeat(16 * 1024 + 1)] {
        assert_eq!(client.call("/dashboard/guild", &json!({"text":text,"guildId":"77"})).await.unwrap()["ok"], false);
    }
    assert_eq!(client.call("/dashboard/guild", &json!({"text":text,"guildId":"77"})).await.unwrap()["ok"], true);
    let mut card = fixture.state.dashboard.snapshot(&fixture.state.ctx, "77").unwrap();
    assert_eq!(card["fields"].as_array().unwrap().len(), 5);
    for (field, name) in card["fields"].as_array().unwrap().iter()
        .zip(["HEAD","레인 (1)","남은 사용량","예약 작업","크론잡"]) { assert_eq!(field["name"], name); }
    assert!(card["fields"][3]["value"].as_str().unwrap().contains("예약 확인"));
    assert!(card["fields"][4]["value"].as_str().unwrap().contains("TZ=Asia/Seoul 0 * * * *"));
    assert!(card.get("image").is_none() && card.get("thumbnail").is_none());

    fixture.publish(&card).await.unwrap();
    let message_id = {
        let remote = fixture.remote.lock().unwrap();
        assert_eq!(remote.mutations.len(), 2);
        assert_eq!(remote.channel.as_ref().unwrap()["name"], NAME);
        assert!(private(remote.channel.as_ref().unwrap(), &permissions("77","71","42")));
        assert_eq!(remote.messages[0]["allowed_mentions"], no_mentions());
        assert_eq!(remote.messages[0]["content"], "");
        assert_eq!(remote.messages[0]["enforce_nonce"], true);
        remote.messages[0]["id"].clone()
    };
    fixture.publish(&card).await.unwrap();
    assert_eq!(fixture.remote.lock().unwrap().mutations.len(), 2);
    card["fields"][0]["value"] = json!("대기");
    fixture.publish(&card).await.unwrap();
    assert_eq!(fixture.remote.lock().unwrap().messages[0]["id"], message_id);
    assert_eq!(fixture.remote.lock().unwrap().mutations.len(), 3);

    // A fresh adapter has no in-memory publication state; it reads the persisted IDs.
    let restarted = native(fixture.state.ctx.clone(), fixture.state.rest.clone());
    let saved = fixture.store.get_meta("discord:dashboard:71:77").unwrap().unwrap();
    assert_eq!(serde_json::from_str::<Value>(&saved).unwrap()["message"], message_id);
    restarted.publish_dashboard("77", &card, &CancellationToken::new()).await.unwrap();
    assert_eq!(fixture.remote.lock().unwrap().mutations.len(), 3);
    fixture.remote.lock().unwrap().messages[0]["embeds"][0]["image"] = json!({"url":"https://example.com/old.png"});
    fixture.publish(&card).await.unwrap();
    assert!(fixture.remote.lock().unwrap().messages[0]["embeds"][0].get("image").is_none());
    fixture.remote.lock().unwrap().channel.as_mut().unwrap()["permission_overwrites"] = json!([]);
    fixture.publish(&card).await.unwrap();
    assert!(private(fixture.remote.lock().unwrap().channel.as_ref().unwrap(), &permissions("77","71","42")));

    fixture.remote.lock().unwrap().messages.clear();
    fixture.publish(&card).await.unwrap();
    assert_eq!(fixture.remote.lock().unwrap().messages.len(), 1);
    assert_ne!(fixture.remote.lock().unwrap().messages[0]["id"], message_id);
    fixture.state.dashboard.0.lock().unwrap().get_mut("77").unwrap().0 = Instant::now() - STALE;
    let stale = fixture.state.dashboard.snapshot(&fixture.state.ctx, "77").unwrap();
    assert_eq!(stale["description"], "HEAD 연결 확인 중");
    fixture.publish(&stale).await.unwrap();
    assert_eq!(fixture.remote.lock().unwrap().messages[0]["embeds"][0], stale);
    let checkpoint = json!({
        "id":"be10f3c2-4bad-4330-8310-fdc3c0acae18","mode":"hibernate","stage":"sleeping",
        "original":{"pid":10,"ownerPid":11,"sessionId":"head","sessionFile":"/fixture/session.jsonl","dev":1,"ino":2},
        "sessionFile":"/fixture/session.jsonl","configHash":"fixture","resumeProfileHash":"fixture",
        "stopBoundary":"prior-stop","replacementSessionId":null,"replacementOwnerPid":null,
        "attestation":{"generation":0,"nativeRun":0,"idleMs":1_800_000,"residents":[],
            "selection":{"provider":"fixture","modelId":"head","reasoning":false,"modelSettings":{}},
            "hibernation":{"version":2,"agentDir":"/fixture/agent","dataDir":"/fixture/data","sessionsDir":"/fixture/sessions"}}
    }).to_string();
    fixture.store.set_meta(crate::store::HEAD_ROTATION, &checkpoint).unwrap();
    fixture.store.set_meta("gateway:head", "null").unwrap();
    fixture.store.set_meta("gateway:operator-stop", "prior-stop").unwrap();
    fixture.store.set_meta("main:sessionId", "head").unwrap();
    fixture.store.set_meta("main:generation", "0").unwrap();
    let sleeping = fixture.state.dashboard.snapshot(&fixture.state.ctx, "77").unwrap();
    assert_eq!(sleeping["description"], "HEAD 절전 대기");
    assert!(sleeping["fields"][0]["value"].as_str().unwrap().contains("메시지"));
    fixture.publish(&sleeping).await.unwrap();
    assert_eq!(fixture.remote.lock().unwrap().messages[0]["embeds"][0], sleeping);
    for (key, invalid) in [("gateway:head", "{}"), ("main:generation", "1"),
        ("gateway:operator-stop", "new-stop"), (crate::store::HEAD_ROTATION, "{")] {
        let previous = fixture.store.get_meta(key).unwrap().unwrap();
        fixture.store.set_meta(key, invalid).unwrap();
        assert_eq!(fixture.state.dashboard.snapshot(&fixture.state.ctx, "77").unwrap()["description"], "HEAD 연결 확인 중");
        fixture.store.set_meta(key, &previous).unwrap();
    }
    fixture.state.dashboard.update(&text, "77").unwrap();
    assert_ne!(fixture.state.dashboard.snapshot(&fixture.state.ctx, "77").unwrap()["description"], "HEAD 절전 대기");
    assert_eq!(client.call("/detach", &json!({})).await.unwrap()["ok"], true);
    assert_eq!(client.call("/dashboard/guild", &json!({"text":text,"guildId":"77"})).await.unwrap()["ok"], false);
    drop(stream);
    client.server.close().await.unwrap();
}

#[tokio::test]
async fn native_dashboard_reconciles_uncertain_creation_without_duplicate_posts() {
    let fixture = Fixture::new().await;
    let card = fixture.state.dashboard.snapshot(&fixture.state.ctx, "77").unwrap();
    fixture.remote.lock().unwrap().uncertain_channel = true;
    assert!(fixture.publish(&card).await.is_err());
    assert_eq!(fixture.remote.lock().unwrap().mutations.len(), 1);
    fixture.remote.lock().unwrap().uncertain_message = true;
    assert!(fixture.publish(&card).await.is_err());
    assert_eq!(fixture.remote.lock().unwrap().mutations.len(), 2);
    fixture.remote.lock().unwrap().hide_history = true;
    assert!(fixture.publish(&card).await.is_err());
    assert_eq!(fixture.remote.lock().unwrap().mutations.len(), 2);
    fixture.remote.lock().unwrap().hide_history = false;
    fixture.publish(&card).await.unwrap();
    assert_eq!(fixture.remote.lock().unwrap().mutations.len(), 2);
    assert_eq!(fixture.remote.lock().unwrap().messages.len(), 1);

    let unrelated = Fixture::new().await;
    unrelated.remote.lock().unwrap().channel = Some(json!({"id":"100","guild_id":"77","type":0,"name":NAME,"topic":"someone else's channel"}));
    assert_eq!(unrelated.publish(&card).await.unwrap_err().certainty, "rejected");
    assert!(unrelated.remote.lock().unwrap().mutations.is_empty());
    unrelated.remote.lock().unwrap().channel = None;
    unrelated.remote.lock().unwrap().denied = true;
    assert_eq!(unrelated.publish(&card).await.unwrap_err().certainty, "rejected");
    assert!(unrelated.remote.lock().unwrap().mutations.is_empty());
    unrelated.remote.lock().unwrap().denied = false;
    unrelated.publish(&card).await.unwrap();

    let cancel = CancellationToken::new();
    cancel.cancel();
    let count = unrelated.remote.lock().unwrap().mutations.len();
    assert!(unrelated.state.publish_dashboard("77", &card, &cancel).await.is_err());
    assert_eq!(unrelated.remote.lock().unwrap().mutations.len(), count);

    let crowded = Fixture::new().await;
    crowded.remote.lock().unwrap().channel = Some(json!({"id":"100","guild_id":"77","type":0,"name":NAME,
        "topic":"omp-superagent dashboard · bot 71","permission_overwrites":permissions("77","71","42")}));
    crowded.remote.lock().unwrap().messages = vec![json!({"author":{"id":"42"}}); 100];
    assert!(crowded.publish(&card).await.is_err(), "a full history page cannot prove the board is absent");
    assert!(crowded.remote.lock().unwrap().mutations.is_empty());

    let stopping = Fixture::new().await;
    stopping.remote.lock().unwrap().delay_message = true;
    let cancel = CancellationToken::new();
    let task = tokio::spawn(stopping.state.clone().poll_dashboard(cancel.clone()));
    time::timeout(Duration::from_secs(3), async {
        while stopping.remote.lock().unwrap().messages.is_empty() { tokio::task::yield_now().await; }
    }).await.unwrap();
    cancel.cancel();
    time::timeout(Duration::from_secs(3), task).await.unwrap().unwrap();
    let saved: Publication = serde_json::from_str(&stopping.store.get_meta("discord:dashboard:71:77").unwrap().unwrap()).unwrap();
    assert!(saved.message.is_some() && saved.pending.is_none(), "shutdown must retain the in-flight POST receipt");
    assert_eq!(stopping.remote.lock().unwrap().mutations.len(), 2);
}
