use std::path::PathBuf;
use std::sync::{Arc, Mutex as SyncMutex};
use std::time::Duration;

use axum::{
    Json, Router,
    body::to_bytes,
    extract::{Request, State as AxumState},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::{
    net::{TcpListener, TcpStream},
    sync::{mpsc, oneshot},
    task::JoinHandle,
    time,
};
use tokio_tungstenite::{WebSocketStream, accept_async, tungstenite::Message};

use super::*;
use crate::{
    adapter::Hub,
    store::{GatewayReceipt, QueuedEvent, Store},
};

#[path = "tests/addressing.rs"]
mod addressing_tests;
#[path = "tests/addressing_authority.rs"]
mod addressing_authority_tests;
#[path = "tests/addressing_recovery.rs"]
mod addressing_recovery_tests;
#[path = "tests/approval_contracts.rs"]
mod approval_contracts;
#[path = "tests/collaboration.rs"]
mod collaboration_tests;
#[path = "tests/commands.rs"]
mod command_tests;
#[path = "tests/download_contracts.rs"]
mod download_contracts;
#[path = "tests/history_gap.rs"]
mod history_gap_tests;
#[path = "tests/model_picker.rs"]
mod model_picker_tests;
#[path = "tests/thread_contracts.rs"]
mod thread_contracts;

struct Temp(PathBuf);
impl Temp {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!("omp-discord-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&path).expect("create isolated Gateway state");
        Self(path)
    }
}
impl Drop for Temp {
    fn drop(&mut self) {
        if let Err(error) = std::fs::remove_dir_all(&self.0) {
            eprintln!("Could not remove Discord test state: {error}");
        }
    }
}

#[derive(Clone)]
struct RestFixture {
    socket: String,
    emitted: mpsc::UnboundedSender<(String, Value)>,
    last_card: Arc<SyncMutex<Value>>,
    responses: Responses,
}

type Responses = Arc<SyncMutex<HashMap<String, (StatusCode, Value)>>>;

async fn rest(AxumState(fixture): AxumState<RestFixture>, request: Request) -> Response {
    let path = request.uri().path().strip_prefix("/api/v10").unwrap().to_owned();
    let target = request.uri().to_string().strip_prefix("/api/v10").unwrap().to_owned();
    let method = request.method().as_str().to_owned();
    let authorized = request
        .headers()
        .get("authorization")
        .is_some_and(|value| value == "Bot offline-token");
    let bytes = to_bytes(request.into_body(), 64 * 1024).await.unwrap();
    // A multipart upload is recorded as raw text so its payload_json stays observable.
    let body: Value = serde_json::from_slice(&bytes)
        .unwrap_or_else(|_| Value::String(String::from_utf8_lossy(&bytes).into_owned()));
    if path.starts_with("/interactions/") || path.starts_with("/webhooks/") {
        assert!(!authorized, "interaction effects do not use the bot credential");
        fixture.emitted.send((path, body)).unwrap();
        if let Some((status, value)) = fixture.responses.lock().unwrap().get(&target) {
            return (*status, Json(value.clone())).into_response();
        }
        return StatusCode::NO_CONTENT.into_response();
    }
    if !authorized {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let override_response = fixture.responses.lock().unwrap().get(&target).cloned();
    if let Some((status, mut value)) = override_response {
        if status.is_client_error() && value.get("code").is_some() && value.get("message").is_none() {
            value["message"] = json!("Fixture Discord API rejection");
        }
        if method == "POST" && matches!(path.as_str(), "/users/@me/channels" | "/channels/99/messages") {
            fixture.emitted.send((path, body)).unwrap();
        } else if matches!(method.as_str(), "PUT" | "DELETE")
            && (path.contains("/reactions/") || path.contains("/thread-members/"))
            || method == "POST" && (path.ends_with("/threads") || path.ends_with("/typing"))
            || method == "GET"
                && (status.is_server_error()
                    || status == StatusCode::TOO_MANY_REQUESTS
                    || path.starts_with("/users/") && path != "/users/@me")
        {
            drop(fixture.emitted.send((path, Value::Null)));
        }
        let retry_after = value["retry_after_header"].as_str().map(str::to_owned)
            .or_else(|| value["retry_after"].as_f64().map(|delay| delay.to_string()))
            .map(|delay| delay.parse().unwrap());
        let mut response = (status, Json(value)).into_response();
        if let Some(header) = retry_after {
            response.headers_mut().insert("retry-after", header);
            response.headers_mut().insert("x-ratelimit-scope", "shared".parse().unwrap());
            response.headers_mut().insert("x-ratelimit-bucket", "fixture-bucket".parse().unwrap());
        }
        return response;
    }
    let result = match (method.as_str(), path.as_str()) {
        ("GET", "/gateway/bot") => json!({"url": fixture.socket, "shards": 1,
            "session_start_limit":{"total":1000,"remaining":1000,"reset_after":86_400_000_u64,"max_concurrency":1}}),
        ("GET", "/users/@me") => json!({"id":"71","bot":true}),
        ("GET", "/applications/72/commands") => json!(crate::operator::discord::definitions()
            .into_iter().enumerate().map(|(index, mut command)| {
                command["id"] = json!((1000 + index).to_string());
                command["application_id"] = json!("72");
                command
            }).collect::<Vec<_>>()),
        ("GET", path) if path.starts_with("/applications/72/guilds/") && path.ends_with("/commands") => json!([]),
        ("POST", "/users/@me/channels") => {
            fixture.emitted.send((path, body)).unwrap();
            json!({"id":"99", "type":1, "recipients":[{"id":"42"}]})
        }
        ("GET", "/channels/90") => {
            json!({"id":"90", "guild_id":"77", "type":11, "parent_id":"88", "name":"task thread"})
        }
        ("GET", "/channels/90/messages/206") => {
            json!({"id":"206","channel_id":"90","author":{"id":"42"},
            "type":0,"content":"edited by owner", "edited_timestamp":"2026-11-21T01:02:03.456000+00:00"})
        }
        ("GET", "/channels/88") => json!({"id":"88", "guild_id":"77", "type":0}),
        ("POST", "/channels/88/messages") => {
            let stamp = ::time::OffsetDateTime::now_utc()
                .format(&::time::format_description::well_known::Rfc3339).unwrap();
            let result = json!({"id":"700","guild_id":"77","channel_id":"88","author":{"id":"71","bot":true},
                "content":body["content"],"timestamp":stamp});
            fixture.emitted.send((path, body)).unwrap();
            result
        }
        ("POST", "/channels/88/threads") => {
            let name = body["name"].clone();
            fixture.emitted.send((path, body)).unwrap();
            json!({"id":"92","guild_id":"77","type":11,"parent_id":"88","name":name})
        }
        ("GET", "/channels/89") => json!({"id":"89", "guild_id":"77", "type":0}),
        ("POST", "/channels/89/messages") => {
            let nonce = body["nonce"].as_str().unwrap();
            let id = u64::from_str_radix(&nonce[..12], 16).unwrap().to_string();
            fixture.emitted.send((path, body)).unwrap();
            json!({"id":id,"guild_id":"77","channel_id":"89","author":{"id":"71","bot":true}})
        }
        ("POST", "/channels/90/messages") => {
            let components = body.get("components").cloned().unwrap_or_else(|| json!([]));
            fixture.emitted.send((path, body)).unwrap();
            json!({"id":"701","guild_id":"77","channel_id":"90","author":{"id":"71","bot":true},"components":components})
        }
        ("GET", "/channels/99") => json!({"id":"99", "type":1, "recipients":[{"id":"42"}]}),
        ("GET", "/channels/98") => {
            json!({"id":"98", "type":3, "recipients":[{"id":"42"},{"id":"43"}]})
        }
        ("POST", "/channels/99/messages") => {
            fixture.emitted.send((path, body.clone())).unwrap();
            let content = body["content"].as_str().unwrap_or_default();
            if content.starts_with("ambiguous") {
                return StatusCode::SERVICE_UNAVAILABLE.into_response();
            }
            if content.starts_with("reject") {
                return (StatusCode::BAD_REQUEST, Json(json!({"code":50035,"message":"Invalid request"}))).into_response();
            }
            if content.starts_with("deadline first") {
                time::sleep(Duration::from_secs(12)).await;
            } else if content.starts_with("deadline second") {
                time::sleep(Duration::from_secs(14)).await;
            }
            let id = content.strip_prefix("segment ")
                .and_then(|rest| rest.get(..1))
                .map_or_else(|| "700".to_owned(), |part| format!("80{part}"));
            let mut remote = json!({"id":id, "channel_id":"99", "author":{"id":"71","bot":true},
                "components":body.get("components").cloned().unwrap_or_else(|| json!([])) });
            if body.as_str().is_some_and(|body| body.contains("filename=\"result.bin\"")) {
                remote["attachments"] = json!([{"id":"364","filename":"result.bin",
                    "size":4,"url":"https://cdn.discordapp.com/attachments/99/364/result.bin"}]);
            }
            *fixture.last_card.lock().unwrap() = remote.clone();
            remote
        }
        ("GET", "/channels/99/messages/700") => fixture.last_card.lock().unwrap().clone(),
        ("PATCH", "/channels/99/messages/700") => {
            let mut card = fixture.last_card.lock().unwrap();
            if let Some(components) = body.get("components") {
                card["components"] = components.clone();
            }
            fixture.emitted.send((path, body)).unwrap();
            card.clone()
        }
        ("PUT" | "DELETE", path) if path.contains("/reactions/") => {
            return StatusCode::NO_CONTENT.into_response();
        }
        ("POST", path) if path.ends_with("/typing") => {
            return StatusCode::NO_CONTENT.into_response();
        }
        ("PUT", path) if path.contains("/thread-members/") => {
            fixture.emitted.send((path.to_owned(), body)).unwrap();
            return StatusCode::NO_CONTENT.into_response();
        }
        _ => return (StatusCode::NOT_FOUND, Json(json!({"code":10003,"message":"Unknown Channel"}))).into_response(),
    };
    Json(result).into_response()
}

type FixtureSocket = WebSocketStream<TcpStream>;

async fn wire(ws: &mut FixtureSocket, value: Value) {
    ws.send(Message::Text(value.to_string().into()))
        .await
        .unwrap();
}

async fn dispatch(ws: &mut FixtureSocket, sequence: u64, event: &str, data: Value) {
    wire(ws, json!({"op":0, "s":sequence, "t":event, "d":data})).await;
}

async fn gateway_login(listener: &TcpListener) -> (FixtureSocket, Value) {
    let (stream, _) = listener.accept().await.unwrap();
    let mut ws = accept_async(stream).await.unwrap();
    wire(&mut ws, json!({"op":10,"d":{"heartbeat_interval":60_000}})).await;
    loop {
        let packet: Value =
            serde_json::from_str(ws.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
        if packet["op"] != 1 { return (ws, packet); }
        // SDK heartbeats continue while its IDENTIFY queue waits for a slot.
        wire(&mut ws, json!({"op":11,"d":null})).await;
    }
}

async fn identify(listener: &TcpListener, voice: bool) -> FixtureSocket {
    let (mut ws, identify) = gateway_login(listener).await;
    assert_eq!(identify["op"], 2);
    let intents = identify["d"]["intents"].as_u64().unwrap();
    assert_eq!(
        intents & (1 << 7),
        u64::from(voice) << 7,
        "voice intent must match whether voice is configured"
    );
    assert_eq!(
        intents & (1 | 1 << 9 | 1 << 12 | 1 << 15),
        1 | 1 << 9 | 1 << 12 | 1 << 15
    );
    dispatch(
        &mut ws,
        1,
        "READY",
        json!({"user":{"id":"71","bot":true},
        "application":{"id":"72"}, "session_id":"test-session",
        "resume_gateway_url": format!("ws://{}/", listener.local_addr().unwrap())}),
    )
    .await;
    ws
}

async fn received(emitted: &mut mpsc::UnboundedReceiver<(String, Value)>, expected: &str) -> Value {
    let (path, body) = time::timeout(Duration::from_secs(5), emitted.recv())
        .await
        .expect("Discord REST operation never arrived")
        .expect("Discord REST recorder closed");
    assert_eq!(path, expected);
    body
}

async fn settled(state: &State) {
    time::timeout(Duration::from_secs(5), state.rest.settled())
        .await
        .expect("detached Discord request never settled");
}

async fn queued_event(hub: &Hub, store: &Store) -> QueuedEvent {
    time::timeout(Duration::from_secs(5), async {
        loop {
            let changed = hub.changed.notified();
            if let Some(next) = store.next(None).unwrap() {
                return next;
            }
            changed.await;
        }
    })
    .await
    .expect("Discord event was not admitted")
}

async fn event(hub: &Hub, store: &Store) -> Value {
    let next = queued_event(hub, store).await;
    store.receipt(next.sequence, GatewayReceipt::Accepted).unwrap();
    next.event
}

fn message(id: &str, guild: Option<&str>, channel: &str, owner: &str, text: &str) -> Value {
    let mut payload =
        json!({"id":id,"channel_id":channel,"author":{"id":owner},"type":0,"content":text});
    if let Some(guild) = guild {
        payload["guild_id"] = json!(guild);
    }
    payload
}

fn interaction(id: &str, kind: u8, data: Value) -> Value {
    json!({"application_id":"72","user":{"id":"42"},"channel":{"id":"99","type":1},
        "token":"offline-interaction","type":kind,"id":id,"data":data})
}

async fn discord_fixture(config: Value) -> (
    Temp, Arc<Store>, Arc<Hub>, TcpListener, mpsc::UnboundedReceiver<(String, Value)>,
    Arc<SyncMutex<Value>>, JoinHandle<()>,
) {
    let temporary = Temp::new();
    let store = Arc::new(Store::open(&temporary.0).unwrap());
    let (hub, ws, observed, last_card, server, _, _) = discord_fixture_with_store(config, &store).await;
    (temporary, store, hub, ws, observed, last_card, server)
}

async fn discord_fixture_with_store(config: Value, store: &Arc<Store>) -> (
    Arc<Hub>, TcpListener, mpsc::UnboundedReceiver<(String, Value)>,
    Arc<SyncMutex<Value>>, JoinHandle<()>, Responses, Arc<State>,
) {
    discord_fixture_with_http(config, store, Router::new().fallback(rest)).await
}

async fn discord_fixture_with_http(mut config: Value, store: &Arc<Store>, router: Router<RestFixture>) -> (
    Arc<Hub>, TcpListener, mpsc::UnboundedReceiver<(String, Value)>,
    Arc<SyncMutex<Value>>, JoinHandle<()>, Responses, Arc<State>,
) {
    let policy = config["discord"].as_object_mut().unwrap();
    for (key, value) in [
        ("ownerId", json!("42")),
        ("allowedGuildIds", json!(["77"])),
        ("allowedChannelIds", json!(["88"])),
    ] {
        policy.entry(key).or_insert(value);
    }
    let ws = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let http = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let api = format!("http://{}", http.local_addr().unwrap());
    let (emitted, observed) = mpsc::unbounded_channel();
    let last_card = Arc::new(SyncMutex::new(Value::Null));
    let responses = Responses::default();
    let router = router.with_state(RestFixture {
        socket: format!("ws://{}/", ws.local_addr().unwrap()),
        emitted,
        last_card: Arc::clone(&last_card),
        responses: Arc::clone(&responses),
    });
    let server: JoinHandle<()> = tokio::spawn(async move {
        axum::serve(http, router).await.unwrap();
    });
    let mut state = None;
    let hub = Hub::with_factory(&config, Arc::clone(store), |_, config, ctx| {
        let mut config = config.clone();
        config["tokenEnv"] = json!("DISCORD_TOKEN");
        let mut rest = Rest::new(ctx.http.clone(), "offline-token".to_owned())?;
        rest.set_api(api.clone());
        let rest = Arc::new(rest);
        let voice = config.get("voice")
            .map(|_| Voice::new(&config, ctx.clone(), Arc::clone(&rest)))
            .transpose()?;
        let adapter = Discord {
            state: Arc::new(State {
                ctx,
                rest,
                config: Config::deserialize(&config)?,
                stopping: AtomicBool::new(false),
                identity: OnceLock::new(),
                channels: RwLock::default(),
                excluded_owner_log: Mutex::new(None),
                voice,
                cards: Cards::default(),
                purpose_lock: Mutex::new(()),
                presence: Presence::default(),
                typing: Arc::default(),
                releases: releases::ReleaseUpdates::new()?,
                dashboard: dashboard::Dashboard::default(),
            }),
            task: Mutex::new(None),
        };
        state = Some(Arc::clone(&adapter.state));
        Ok(Box::new(adapter))
    })
    .unwrap();
    (hub, ws, observed, last_card, server, responses, state.unwrap())
}

#[tokio::test]
async fn discord_receipt_tracks_each_durable_message_without_waiting_for_head() {
    let temporary = Temp::new();
    let store = Arc::new(Store::open(&temporary.0).unwrap());
    let (hub, ws, mut observed, _, server, responses, _) =
        discord_fixture_with_store(json!({"discord":{}}), &store).await;
    let mut socket = addressing_tests::start(&hub, &ws, false).await;
    for (sequence, id) in [(3, "201"), (5, "202"), (7, "203")] {
        let reaction = format!("/channels/88/messages/{id}/reactions/%F0%9F%91%80/@me");
        addressing_tests::respond(&responses, &reaction, StatusCode::NO_CONTENT, Value::Null);
        let input = addressing_tests::owner(id, "owner request");
        dispatch(&mut socket, sequence, "MESSAGE_CREATE", input.clone()).await;
        received(&mut observed, &reaction).await;
        // No HEAD is attached or acting on these inputs.
        let row = queued_event(&hub, &store).await;
        assert_eq!(row.event["input"]["messageId"], id);
        dispatch(&mut socket, sequence + 1, "MESSAGE_CREATE", input).await;
        store.receipt(row.sequence, GatewayReceipt::Accepted).unwrap();
    }
    addressing_recovery_tests::assert_checkpoint(&mut socket, 8).await;
    hub.stop().await.unwrap();
    assert!(observed.is_empty());
    assert_eq!(store.pending().unwrap(), 0);
    server.abort();
}

#[tokio::test]
async fn websocket_ingress_and_rest_cards_keep_original_discord_identity() {
    let (_temporary, store, hub, ws, mut observed, last_card, server) =
        discord_fixture(json!({"discord":{}})).await;
    let (started, mut socket) = time::timeout(Duration::from_secs(5), async {
        tokio::join!(hub.start(), identify(&ws, false))
    })
    .await
    .unwrap();
    started.unwrap();
    dispatch(
        &mut socket,
        2,
        "GUILD_CREATE",
        json!({"id":"77",
        "channels":[{"id":"88","type":0,"name":"parent","topic":null},{"id":"89","type":0}],
        "threads":[{"id":"90","type":11,"parent_id":"88","name":"task thread"}]}),
    )
    .await;
    dispatch(
        &mut socket,
        3,
        "MESSAGE_CREATE",
        message("201", Some("77"), "90", "42", "owner thread"),
    )
    .await;
    dispatch(
        &mut socket,
        4,
        "INTERACTION_CREATE",
        interaction("501", 2, json!({"type":1,"name":"status"})),
    )
    .await;
    assert_eq!(
        received(
            &mut observed,
            "/interactions/501/offline-interaction/callback"
        )
        .await["data"]["flags"],
        64
    );
    assert_eq!(
        store.pending().unwrap(),
        0,
        "native approval barrier precedes normal intake"
    );
    hub.ready.send_replace(true);
    let thread = event(&hub, &store).await;
    assert_eq!(thread["input"]["route"]["threadId"], "90");
    assert_eq!(thread["input"]["route"]["channelId"], "88");
    assert_eq!(
        thread["input"]["discordContext"]["thread"]["name"],
        "task thread"
    );
    dispatch(
        &mut socket,
        5,
        "MESSAGE_CREATE",
        message("202", Some("77"), "90", "43", "wrong owner"),
    )
    .await;
    dispatch(
        &mut socket,
        6,
        "MESSAGE_CREATE",
        message("203", Some("77"), "89", "42", "wrong parent"),
    )
    .await;
    dispatch(
        &mut socket,
        7,
        "MESSAGE_UPDATE",
        json!({"channel_id":"90","id":"206",
        "edited_timestamp":"2026-11-21T01:02:03.456000+00:00"}),
    )
    .await;
    let edit = event(&hub, &store).await;
    assert_eq!(edit["input"]["messageId"], "206");
    assert_eq!(edit["input"]["text"], "edited by owner");
    assert_eq!(edit["input"]["route"]["threadId"], "90");
    dispatch(
        &mut socket,
        8,
        "MESSAGE_CREATE",
        message("204", None, "98", "42", "group DM"),
    )
    .await;
    dispatch(
        &mut socket,
        9,
        "MESSAGE_CREATE",
        message("205", None, "99", "42", "owner DM"),
    )
    .await;
    let dm = event(&hub, &store).await;
    assert_eq!(
        dm["input"]["messageId"], "205",
        "foreign events never enter ordered durable intake"
    );
    let mut route = dm["input"]["route"].clone();
    route["topicId"] = json!("original");
    dispatch(
        &mut socket,
        10,
        "INTERACTION_CREATE",
        interaction(
            "502",
            2,
            json!({"type":1,"name":"compact",
        "options":[{"type":3,"name":"text","value":" details "}]}),
        ),
    )
    .await;
    received(
        &mut observed,
        "/interactions/502/offline-interaction/callback",
    )
    .await;
    let command = event(&hub, &store).await;
    assert_eq!(command["input"]["interactionId"], "502");
    assert_eq!(command["input"]["messageId"], Value::Null);
    assert_eq!(command["input"]["text"], "/compact details");
    assert!(!command.to_string().contains("offline-interaction"));

    let mut approval_route = route.clone();
    approval_route["topicId"] = json!(r#"original/"review"\topic"#);
    let approval = json!({"id":"approval","target":"main","generation":1,"requestId":"request",
        "route":approval_route,"state":"pending","remoteId":null,
        "request":{"method":"confirm","title":"Check intent","message":"Allow?"}});
    assert_eq!(
        hub.effect("showApproval", &[approval]).await.unwrap(),
        "700"
    );
    let outgoing = received(&mut observed, "/channels/99/messages").await;
    let button = outgoing["components"][0]["components"][0]["custom_id"].clone();
    let body = json!({"custom_id":button,"component_type":2});
    let mut forged = interaction("503", 3, body.clone());
    let card = last_card.lock().unwrap().clone();
    forged["message"] = card.clone();
    forged["message"]["id"] = json!("701");
    dispatch(&mut socket, 11, "INTERACTION_CREATE", forged).await;
    assert_eq!(
        received(
            &mut observed,
            "/interactions/503/offline-interaction/callback"
        )
        .await["type"],
        4
    );
    assert_eq!(store.pending().unwrap(), 0);
    let mut genuine = interaction("504", 3, body);
    genuine["message"] = card;
    dispatch(&mut socket, 12, "INTERACTION_CREATE", genuine).await;
    assert_eq!(
        received(
            &mut observed,
            "/interactions/504/offline-interaction/callback"
        )
        .await["type"],
        6
    );
    let answer = event(&hub, &store).await;
    assert_eq!(answer["approvalId"], "approval");
    assert_eq!(answer["route"], approval_route);
    assert_eq!(answer["response"], json!({"confirmed": true}));
    received(&mut observed, "/channels/99/messages/700").await;

    let last_sequence = 12;

    let omp_model = "omp:openai-codex/gpt-6.3-astra-high";
    let agy_model = "agy:gemini-4-neon-high";
    let lane_footer = format!("head) {agy_model} ▪︎ lane) {omp_model}");
    for (index, (text, model, expected)) in [
        ("Answer", omp_model, format!("Answer\n\n-# head) {omp_model}")),
        ("```rust\nlet value = 1;", agy_model, format!("```rust\nlet value = 1;\n```\n\n-# head) {agy_model}")),
        ("Answer", "omp:custom/model_[v1]", "Answer\n\n-# head) omp:custom/model\\_\\[v1\\]".to_owned()),
    ].into_iter().enumerate() {
        assert_eq!(hub.effect("send", &[json!({"id":format!("model-footer-{index}"),"route":route,
            "text":text,"answerModel":model})]).await.unwrap(), "700");
        let body = received(&mut observed, "/channels/99/messages").await;
        assert_eq!(body["content"], expected);
        assert_eq!(body["allowed_mentions"], rest::no_mentions());
    }
    assert_eq!(hub.effect("send", &[json!({"id":"lane-footer","route":thread["input"]["route"],
        "text":"Lane update","answerModel":agy_model,"laneModel":omp_model})]).await.unwrap(), "701");
    assert_eq!(received(&mut observed, "/channels/90/messages").await["content"],
        format!("Lane update\n\n-# {lane_footer}"));
    assert_eq!(hub.effect("send", &[json!({"id":"unknown-head","route":route,
        "text":"Answer","laneModel":omp_model})]).await.unwrap(), "700");
    assert_eq!(received(&mut observed, "/channels/99/messages").await["content"], "Answer");
    let card = |text: &str| format!("```card\n{}\n```", json!({"root":"r","elements":{
        "r":{"type":"Card","props":{"description":text}}
    }}));
    let model = "omp:custom/model_[v1]";
    let card_footer = format!("head) {model} ▪︎ lane) {agy_model}");
    assert_eq!(hub.effect("send", &[json!({"id":"model-card","route":route,
        "text":format!("{}\n\n{}", card("First"), card("Second")),"answerModel":model,"laneModel":agy_model})]).await.unwrap(), "700");
    let body = received(&mut observed, "/channels/99/messages").await;
    assert_eq!(body["content"], "");
    assert_eq!(body["embeds"].as_array().unwrap().len(), 2);
    assert_eq!(body["embeds"][0]["footer"], Value::Null);
    assert_eq!(body["embeds"][1]["footer"], json!({"text":card_footer}));
    let full_card = format!("```card\n{}\n```", json!({"root":"r","elements":{
        "r":{"type":"Card","props":{"description":"d".repeat(4_000)},"children":["a","b"]},
        "a":{"type":"Field","props":{"label":"a","value":"x".repeat(999)}},
        "b":{"type":"Field","props":{"label":"b","value":"x".repeat(999)}}
    }}));
    assert_eq!(embeds::extract(&full_card, 0).1.len(), 1);
    let (literal, cards) = embeds::extract(&full_card, card_footer.encode_utf16().count());
    assert!(cards.is_empty(), "the model label counts against Discord's 6,000-unit embed budget");
    assert_eq!(literal, full_card);
    for label in ["other:model".to_owned(), "omp:".to_owned(), "agy:model\nforged".to_owned(),
        format!("omp:{}", "x".repeat(253))] {
        assert_eq!(hub.effect("send", &[json!({"id":"invalid-footer","route":route,
            "text":"Answer","answerModel":label})]).await.unwrap_err().certainty, "rejected");
        assert_eq!(hub.effect("send", &[json!({"id":"invalid-lane-footer","route":route,
            "text":"Answer","answerModel":agy_model,"laneModel":label})]).await.unwrap_err().certainty, "rejected");
    }
    assert!(observed.try_recv().is_err(), "invalid metadata must not start a Discord post");
    let edge = format!("segment 9 {}\nsegment 0 {}", "😀".repeat(900), "😀".repeat(80));
    assert!(edge.encode_utf16().count() <= 2_000);
    assert_eq!(hub.effect("send", &[json!({"id":"footer-boundary","route":route,
        "text":edge,"answerModel":agy_model,"laneModel":omp_model})]).await.unwrap(), "809");
    for part in 0..2 {
        let body = received(&mut observed, "/channels/99/messages").await;
        let content = body["content"].as_str().unwrap();
        assert!(content.encode_utf16().count() <= 2_000);
        assert_eq!(content.contains("-# "), part == 1, "the footer belongs only to the final part");
        assert_eq!(content.ends_with(&format!("\n\n-# {lane_footer}")), part == 1);
        assert_eq!(content.matches('😀').count(), if part == 0 { 900 } else { 80 });
    }
    assert!(observed.try_recv().is_err());

    let send = hub
        .effect(
            "send",
            &[json!({"id":"output","route":route,"text":"ambiguous","answerModel":omp_model})],
        )
        .await;
    assert_eq!(send.unwrap_err().certainty, "uncertain");
    assert_eq!(received(&mut observed, "/channels/99/messages").await["content"],
        format!("ambiguous\n\n-# head) {omp_model}"));
    assert!(
        observed.try_recv().is_err(),
        "ambiguous REST effect must not be retried in the adapter"
    );

    let paragraphs = |labels: &[&str]| {
        labels
            .iter()
            .map(|label| format!("{label} {}", "x".repeat(1_500)))
            .collect::<Vec<_>>()
            .join("\n\n")
    };
    let reply = json!({"route":route,"messageId":"205"});
    store
        .set_meta("discord:output-part:803", "split")
        .unwrap();
    let split = hub
        .effect(
            "send",
            &[json!({"id":"split","route":route,"replyTo":reply,"answerModel":agy_model,"laneModel":omp_model,
                "text":paragraphs(&["segment 1", "segment 2", "segment 3", "segment 4"])})],
        )
        .await
        .unwrap();
    assert_eq!(
        split, "801",
        "the first message is the stored remote receipt"
    );
    for (id, expected) in [
        ("801", None),
        ("802", Some("split")),
        ("803", Some("split")),
        ("804", Some("split")),
    ] {
        assert_eq!(
            store
                .get_meta(&format!("discord:output-part:{id}"))
                .unwrap()
                .as_deref(),
            expected,
            "unexpected part mapping for Discord message {id}"
        );
    }
    let physical: model::Route = serde_json::from_value(route.clone()).unwrap();
    let mut nonces = HashSet::new();
    for part in 0..4 {
        let body = received(&mut observed, "/channels/99/messages").await;
        let content = body["content"].as_str().unwrap();
        assert!(content.starts_with(&format!("segment {}", part + 1)));
        assert!(content.encode_utf16().count() <= 2_000);
        assert_eq!(content.ends_with(&format!("\n\n-# {lane_footer}")), part == 3);
        assert_eq!(body["nonce"], outputs::nonce("split", &physical, part));
        assert_eq!(body["enforce_nonce"], true);
        assert!(nonces.insert(body["nonce"].as_str().unwrap().to_owned()));
        assert_eq!(body["allowed_mentions"], rest::no_mentions());
        assert_eq!(
            body["message_reference"],
            if part == 0 {
                json!({"message_id":"205","fail_if_not_exists":false})
            } else {
                Value::Null
            },
            "only the first part replies to the original message"
        );
    }
    assert!(observed.try_recv().is_err());

    let conflict = hub
        .effect(
            "send",
            &[json!({"id":"conflict","route":route,
                "text":paragraphs(&["segment 5", "segment 6", "segment 2"])})],
        )
        .await
        .unwrap_err();
    assert_eq!(conflict.certainty, "uncertain");
    for _ in 0..3 {
        received(&mut observed, "/channels/99/messages").await;
    }
    assert_eq!(
        store.get_meta("discord:output-part:802").unwrap().as_deref(),
        Some("split")
    );
    assert_eq!(store.get_meta("discord:output-part:806").unwrap(), None);

    let partial = hub
        .effect(
            "send",
            &[json!({"id":"partial","route":route,"answerModel":agy_model,"laneModel":omp_model,
                "text":paragraphs(&["segment 5", "segment 6", "reject", "segment 7"])})],
        )
        .await
        .unwrap_err();
    assert_eq!(
        partial.certainty, "uncertain",
        "a visible earlier part makes a later rejection ambiguous for the whole output"
    );
    received(&mut observed, "/channels/99/messages").await;
    received(&mut observed, "/channels/99/messages").await;
    received(&mut observed, "/channels/99/messages").await;
    assert_eq!(
        store.get_meta("discord:output-part:806").unwrap(),
        None,
        "a verified later part does not identify an incomplete output"
    );
    assert!(
        observed.try_recv().is_err(),
        "later parts are not sent and nothing is retried after a partial failure"
    );
    let duplicate = hub
        .effect(
            "send",
            &[json!({"id":"duplicate","route":route,
                "text":paragraphs(&["segment 7", "segment 8", "segment 8"])})],
        )
        .await
        .unwrap_err();
    assert_eq!(duplicate.certainty, "uncertain");
    for _ in 0..3 {
        received(&mut observed, "/channels/99/messages").await;
    }
    assert_eq!(
        store.get_meta("discord:output-part:808").unwrap(),
        None,
        "a duplicate snowflake cannot confirm delivery of a distinct part"
    );
    let rejected = hub
        .effect(
            "send",
            &[json!({"id":"rejected","route":route,
                "text":paragraphs(&["reject", "segment 2"])})],
        )
        .await
        .unwrap_err();
    assert_eq!(rejected.certainty, "rejected", "nothing was delivered");
    received(&mut observed, "/channels/99/messages").await;
    assert!(observed.try_recv().is_err());

    let output = [json!({"id":"deadline","route":route,
        "text":paragraphs(&["deadline first", "deadline second", "deadline third"])})];
    let (expired, ()) = tokio::join!(hub.effect("send", &output), async {
        for (part, delay) in [("first", 12), ("second", 14)] {
            let body = received(&mut observed, "/channels/99/messages").await;
            assert!(
                body["content"]
                    .as_str()
                    .unwrap()
                    .starts_with(&format!("deadline {part}"))
            );
            // Advance only while the fixture holds a reply; resume for real TCP I/O.
            time::pause();
            time::advance(Duration::from_secs(delay)).await;
            time::resume();
        }
    });
    assert_eq!(expired.unwrap_err().certainty, "uncertain");
    assert!(
        observed.try_recv().is_err(),
        "the total deadline must prevent the third POST even if each REST request fits its own timeout"
    );

    let labels = ["segment 1"; 6];
    assert_eq!(
        hub.effect(
            "send",
            &[json!({"id":"overflow","route":route,"replyTo":reply,"text":paragraphs(&labels),"answerModel":agy_model,"laneModel":omp_model})],
        )
        .await
        .unwrap(),
        "700"
    );
    let upload = received(&mut observed, "/channels/99/messages").await;
    let upload = upload
        .as_str()
        .expect("more than five parts fall back to one upload");
    let payload: Value = upload
        .lines()
        .find_map(|line| serde_json::from_str(line).ok())
        .expect("multipart payload_json part");
    assert_eq!(
        payload["content"],
        format!("Full text is attached (exceeds Discord's message limit).\n\n-# {lane_footer}")
    );
    let name = format!("omp-{}.txt", outputs::nonce("overflow", &physical, 0));
    assert_eq!(payload["attachments"][0]["filename"], name);
    assert_eq!(payload["nonce"], outputs::nonce("overflow", &physical, 0));
    assert_eq!(payload["allowed_mentions"], rest::no_mentions());
    assert_eq!(payload["message_reference"]["message_id"], "205");
    assert!(upload.contains(&format!("filename=\"{name}\"")));
    assert_eq!(upload.matches(omp_model).count(), 1, "model metadata does not alter the attached text");
    assert_eq!(upload.matches(agy_model).count(), 1);
    assert!(observed.try_recv().is_err());

    let result = json!({"id":"result-file","route":route,"replyTo":reply,"text":"","answerModel":agy_model,"laneModel":omp_model});
    let file = |name: &str| crate::result_attachment::VerifiedResultAttachment {
        name: name.to_owned(), bytes: b"\0BC\n".to_vec(),
    };
    assert_eq!(hub.send_result_attachment(&result, file("result.bin")).await.unwrap(), "700");
    let posted = received(&mut observed, "/channels/99/messages").await;
    let multipart = posted.as_str().expect("Discord native binary multipart");
    let payload: Value = multipart
        .lines()
        .find_map(|line| serde_json::from_str(line).ok())
        .expect("result file payload");
    assert_eq!(payload["attachments"][0]["filename"], "result.bin");
    assert_eq!(payload["content"], format!("-# {lane_footer}"));
    assert_eq!(payload["message_reference"]["message_id"], "205");
    assert!(multipart.contains("filename=\"result.bin\"\r\n\r\n\0BC\n"));
    assert_eq!(
        hub.send_result_attachment(&result, file("unconfirmed.bin")).await.unwrap_err().certainty,
        "uncertain",
        "a message without the requested file is not an attachment receipt"
    );
    received(&mut observed, "/channels/99/messages").await;
    assert!(observed.try_recv().is_err());

    wire(&mut socket, json!({"op":7})).await;
    drop(socket);
    let (mut resumed, resume) = time::timeout(Duration::from_secs(5), gateway_login(&ws)).await.unwrap();
    assert_eq!(resume["op"], 6);
    assert_eq!(resume["d"]["session_id"], "test-session");
    assert_eq!(resume["d"]["seq"], last_sequence);
    dispatch(
        &mut resumed,
        last_sequence + 1,
        "MESSAGE_CREATE",
        message("205", None, "99", "42", "owner DM"),
    )
    .await;
    dispatch(
        &mut resumed,
        last_sequence + 2,
        "MESSAGE_CREATE",
        message("207", None, "99", "42", "while offline"),
    )
    .await;
    dispatch(&mut resumed, last_sequence + 3, "RESUMED", json!({"trace":[]})).await;
    assert_eq!(event(&hub, &store).await["input"]["messageId"], "207");
    assert_eq!(event(&hub, &store).await, json!({"kind":"reconnect"}));
    wire(&mut resumed, json!({"op":9,"d":false})).await;
    drop(resumed);
    let _identified = time::timeout(Duration::from_secs(12), identify(&ws, false)).await.unwrap();
    let gap = event(&hub, &store).await;
    assert_eq!(gap["historyRecovery"], true);
    assert_eq!(gap["historyPlatform"], "discord");
    hub.stop().await.unwrap();
    server.abort();
}

#[tokio::test]
async fn group_thread_accepts_only_live_member_text_and_replies_without_owner_effects() {
    let (_temporary, store, hub, ws, mut observed, _, server) = discord_fixture(json!({
        "discord":{"allowedGuildIds":["77"],"allowedChannelIds":["88"],"requireAddressing":true},
        "groupRooms":[{"platform":"discord","guildId":"77","channelId":"88",
            "userIds":["42","43"],"mode":"work","revision":"live","dailyLimit":1}]
    })).await;
    let (started, mut socket) = time::timeout(Duration::from_secs(5), async {
        tokio::join!(hub.start(), identify(&ws, false))
    }).await.unwrap();
    started.unwrap();
    hub.ready.send_replace(true);
    dispatch(&mut socket, 2, "MESSAGE_CREATE", message("501", None, "99", "42", "owner DM")).await;
    assert_eq!(event(&hub, &store).await["input"]["text"], "owner DM");

    let now = u64::try_from(crate::store::now().unwrap()).unwrap();
    let at = |age: u64, sequence: u64| (((now - 1_420_070_400_000 - age) << 22) | sequence).to_string();
    let group_message = |sequence, user: &str, text: &str| {
        message(&at(0, sequence), Some("77"), "90", user, text)
    };
    let mut edited = group_message(3_u64, "43", "!work edited");
    edited["edited_timestamp"] = json!("2026-11-21T01:02:03.456000+00:00");
    let mut forwarded = group_message(4_u64, "43", "!work forwarded");
    forwarded["message_snapshots"] = json!([{"message":{"content":"forwarded secret"}}]);
    let mut attachment = group_message(5_u64, "43", "!work attached");
    attachment["attachments"] = json!([{"id":"1","filename":"secret.txt","size":4,"url":"https://example.test/secret.txt"}]);
    for (index, (kind, msg)) in [
        ("MESSAGE_CREATE", group_message(1, "42", "/restart")),
        ("MESSAGE_CREATE", group_message(2, "44", "!work stranger")),
        ("MESSAGE_UPDATE", edited),
        ("MESSAGE_CREATE", forwarded),
        ("MESSAGE_CREATE", attachment),
        ("MESSAGE_CREATE", message(&at(360_000, 6), Some("77"), "90", "43", "!work stale")),
        ("MESSAGE_CREATE", group_message(7, "43", "!workbench wrong token")),
        ("MESSAGE_CREATE", group_message(8, "43", &format!("!work {}", "🙂".repeat(1001)))),
    ].into_iter().enumerate() {
        dispatch(&mut socket, 3 + u64::try_from(index).unwrap(), kind, msg).await;
    }
    for (sequence, id, channel, user) in [(11, "888", "90", "42"), (12, "889", "88", "43"), (13, "890", "90", "44")] {
        let mut slash = interaction(id, 2, json!({"type":1,"name":"status"}));
        slash["guild_id"] = json!("77");
        slash["channel"]["id"] = json!(channel);
        slash["member"] = json!({"user":{"id":user}});
        dispatch(&mut socket, sequence, "INTERACTION_CREATE", slash).await;
    }
    let mut accepted = group_message(9, "43", "!work outline");
    accepted["type"] = json!(19);
    accepted["message_reference"] = json!({"message_id":"798","channel_id":"90","guild_id":"77"});
    accepted["referenced_message"] = json!({"id":"798","channel_id":"90","author":{"id":"42"},"content":"private quote"});
    dispatch(&mut socket, 14, "MESSAGE_CREATE", accepted.clone()).await;
    dispatch(&mut socket, 15, "MESSAGE_CREATE", accepted).await;
    dispatch(&mut socket, 16, "MESSAGE_CREATE", group_message(10, "43", "!work over budget")).await;
    dispatch(&mut socket, 17, "MESSAGE_CREATE", message("502", None, "99", "42", "end marker")).await;

    let group = event(&hub, &store).await;
    assert_eq!(group["kind"], "group");
    let route = group["request"]["route"].clone();
    assert_eq!(route["authorityId"], "42");
    assert_eq!(route["channelId"], "88");
    assert_eq!(route["threadId"], "90");
    assert_eq!(group["request"]["messageId"], at(0, 9));
    assert_eq!(group["request"]["userId"], "43");
    assert_eq!(group["request"]["mode"], "work");
    assert_eq!(group["request"]["revision"], "live");
    assert_eq!(group["request"]["text"], "outline");
    assert_eq!(group["request"].as_object().unwrap().len(), 7);
    assert_eq!(event(&hub, &store).await["input"]["text"], "end marker");
    assert!(hub.effect("fetchAfter", &[route.clone(), json!("798")]).await.is_err());
    assert!(hub.effect("assertRoute", &[route.clone()]).await.is_err());
    assert!(hub.effect("send", &[json!({"route":route,"text":"owner data","id":"ordinary"})]).await.is_err());
    assert_eq!(hub.send_group(json!({"route":route,"messageId":at(0, 9),
        "text":"Request finished.","id":"group-effect"})).await.unwrap(), "701");
    let posted = received(&mut observed, "/channels/90/messages").await;
    assert_eq!(posted["message_reference"], json!({"message_id":at(0, 9),"fail_if_not_exists":true}));
    assert_eq!(posted["content"], "Request finished.");
    assert_eq!(posted["allowed_mentions"]["parse"], json!([]));
    assert!(posted.get("attachments").is_none());
    assert!(posted.get("components").is_none());

    hub.stop().await.unwrap();
    server.abort();
}

#[tokio::test]
async fn discord_typing_indicator_renews_deduplicates_stops_and_isolates_errors() {
    let temporary = Temp::new();
    let store = Arc::new(Store::open(&temporary.0).unwrap());
    let (hub, ws, mut observed, _, server, responses, _) =
        discord_fixture_with_store(json!({"discord":{}}), &store).await;
    let _socket = addressing_tests::start(&hub, &ws, false).await;

    let route = json!({
        "platform": "discord",
        "accountId": "71",
        "authorityId": "42",
        "guildId": "77",
        "channelId": "88",
        "threadId": null,
    });
    let first = json!({ "route": route, "messageId": "301" });
    let second = json!({ "route": route, "messageId": "302" });

    let typing_path = "/channels/88/typing";
    let check_path = "/channels/88/messages/301/reactions/%E2%9C%85/@me";
    let eyes_path = "/channels/88/messages/301/reactions/%F0%9F%91%80/@me";
    addressing_tests::respond(&responses, typing_path, StatusCode::NO_CONTENT, Value::Null);
    addressing_tests::respond(&responses, check_path, StatusCode::NO_CONTENT, Value::Null);
    addressing_tests::respond(&responses, eyes_path, StatusCode::NO_CONTENT, Value::Null);

    hub.effect("setActivity", &[first.clone(), json!("thinking")])
        .await
        .unwrap();
    hub.effect("setActivity", &[second.clone(), json!("thinking")])
        .await
        .unwrap();
    received(&mut observed, typing_path).await;
    received(&mut observed, typing_path).await;

    // Stopping one lane keeps the shared channel typing loop running for the second lane.
    hub.effect("setActivity", &[first.clone(), json!("idle")])
        .await
        .unwrap();
    received(&mut observed, typing_path).await;

    // Stopping the last active lane cancels the loop cleanly.
    hub.effect("setActivity", &[second.clone(), json!("idle")])
        .await
        .unwrap();
    time::sleep(Duration::from_millis(60)).await;
    while observed.try_recv().is_ok() {}
    time::sleep(Duration::from_millis(60)).await;
    assert!(
        observed.try_recv().is_err(),
        "typing renewed after last lane became idle"
    );

    // Answered swaps the eyes receipt for the completion checkmark.
    hub.effect("setActivity", &[first.clone(), json!("answered")])
        .await
        .unwrap();
    received(&mut observed, check_path).await;
    received(&mut observed, eyes_path).await;

    // A permanent 403 rejection stops the typing loop without failing setActivity.
    addressing_tests::respond(
        &responses,
        typing_path,
        StatusCode::FORBIDDEN,
        json!({"code": 50013}),
    );
    hub.effect("setActivity", &[first.clone(), json!("thinking")])
        .await
        .unwrap();
    received(&mut observed, typing_path).await;
    time::sleep(Duration::from_millis(80)).await;
    assert!(
        observed.try_recv().is_err(),
        "typing loop retried after permanent 403 rejection"
    );

    hub.stop().await.unwrap();
    server.abort();
}
