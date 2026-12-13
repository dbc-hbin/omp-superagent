//! Control and readiness cases migrated from Bun voice references.
use super::super::{Active, Call};
use super::*;
use crate::discord::voice::{
    Command, Voice,
    policy::{Auth, Id, Route},
};
use crate::{
    adapter::{Adapter, EffectError, Hub},
    store::Store,
};
use anyhow::Result;
use async_trait::async_trait;
use axum::{Json, Router, extract::State as AxumState, routing::post};
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};
use tokio::{net::TcpListener, sync::mpsc, task::JoinHandle};
use tokio_util::sync::CancellationToken;

struct Offline;
#[async_trait]
impl Adapter for Offline {
    async fn start(&self) -> Result<()> {
        Ok(())
    }
    async fn stop(&self) -> Result<()> {
        Ok(())
    }
    async fn effect(&self, _: &str, _: &[Value]) -> Result<Value, EffectError> {
        Err(EffectError::rejected("Unexpected remote fixture effect"))
    }
    async fn attachment(&self, _: &Value, _: &Value) -> Result<reqwest::Response, EffectError> {
        Err(EffectError::rejected(
            "Unexpected remote fixture attachment",
        ))
    }
}

struct Fixture {
    voice: Voice,
    route: Route,
    outbound: mpsc::Sender<Value>,
    _outgoing: mpsc::Receiver<Value>,
    posts: Arc<Mutex<Vec<Value>>>,
    server: JoinHandle<()>,
    _hub: Arc<Hub>,
    _temporary: tempfile::TempDir,
}

impl Drop for Fixture {
    fn drop(&mut self) {
        self.server.abort();
    }
}

impl Fixture {
    async fn new(auth: Auth) -> Self {
        async fn discord(
            AxumState(posts): AxumState<Arc<Mutex<Vec<Value>>>>,
            Json(body): Json<Value>,
        ) -> Json<Value> {
            let mut posts = posts.lock().unwrap();
            let receipt = json!({"id":(500 + posts.len()).to_string(), "author":{"id":"11","bot":true},
                "guild_id":"33", "channel_id":"44", "content":body["content"],
                "timestamp":OffsetDateTime::now_utc().format(&Rfc3339).unwrap()});
            posts.push(receipt.clone());
            Json(receipt)
        }
        let temporary = tempfile::tempdir_in("/tmp").unwrap();
        let store = Arc::new(Store::open(temporary.path()).unwrap());
        let mut context = None;
        let hub = Hub::with_factory(&json!({"discord":{}}), store, |_, _, ctx| {
            context = Some(ctx);
            Ok(Box::new(Offline))
        })
        .unwrap();
        let ctx = context.unwrap();
        let socket = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mut rest =
            crate::discord::rest::Rest::new(ctx.http.clone(), "offline-only".into()).unwrap();
        rest.api = format!("http://{}", socket.local_addr().unwrap());
        let posts = Arc::new(Mutex::new(Vec::new()));
        let router = Router::new()
            .route("/channels/44/messages", post(discord))
            .with_state(posts.clone());
        let server = tokio::spawn(async move {
            axum::serve(socket, router).await.unwrap();
        });
        let voice = Voice::new(&json!({"tokenEnv":"OFFLINE_DISCORD_TOKEN", "ownerId":"22",
            "allowedGuildIds":["33"], "allowedChannelIds":["44"],
            "voice":{"channelId":"55", "textChannelId":"44", "voice":"cove", "maxSessionSeconds":60,
                "auth":match auth { Auth::Api => "api", Auth::Subscription => "subscription" },
                "apiKeyEnv":"OMP_TEST_ABSENT_VOICE_KEY", "model":"speech", "backendModel":"delegate"}}),
            ctx, Arc::new(rest)).unwrap();
        let (outbound, outgoing) = mpsc::channel(8);
        let id = |value| Id::parse(value).unwrap();
        let route = Route {
            account: id("11"),
            owner: id("22"),
            guild: id("33"),
            text: id("44"),
        };
        {
            let mut state = voice.0.state.lock().await;
            state.account = Some(route.account);
            state.outbound = Some(outbound.clone());
            state.room.snapshot(
                route.guild,
                Some(&[
                    json!({"user_id":"22","channel_id":"55","session_id":"owner"}),
                    json!({"user_id":"11","channel_id":"55","session_id":"bot"}),
                ]),
            );
        }
        Self {
            voice,
            route,
            outbound,
            _outgoing: outgoing,
            posts,
            server,
            _hub: hub,
            _temporary: temporary,
        }
    }

    async fn call(&self, generation: u64, permission: Permission, ready: bool) -> Call {
        let call = Call {
            route: self.route,
            generation,
            outbound: self.outbound.clone(),
        };
        let (joining, _) = mpsc::channel(1);
        let (active, _) = Active::new(&call, permission, joining, CancellationToken::new());
        self.voice.0.state.lock().await.call = Some(active);
        if ready {
            assert!(self.voice.0.mark_ready(&call).await);
        }
        call
    }

    async fn command(&self, id: u64, text: &str, reference: Option<&str>) -> Command {
        let mut message = json!({"id":id.to_string(), "author":{"id":"22"}, "guild_id":"33",
            "channel_id":"44", "content":text, "type":0,
            "timestamp":OffsetDateTime::now_utc().format(&Rfc3339).unwrap()});
        if let Some(reference) = reference {
            message["type"] = json!(19);
            message["message_reference"] =
                json!({"message_id":reference,"channel_id":"44","guild_id":"33"});
        }
        self.voice.command(&message, &self.outbound).await.unwrap()
    }
}

#[tokio::test]
async fn subscription_failure_never_becomes_ready_and_share_permission_has_a_deadline() {
    let fixture = Fixture::new(Auth::Subscription).await;
    let call = fixture.call(1, Permission::Call, false).await;
    fixture.voice.0.fail_start(&call).await;
    assert!(fixture.voice.0.state.lock().await.call.is_none());
    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            if fixture.posts.lock().unwrap().iter().any(|post| {
                post["content"]
                    .as_str()
                    .unwrap()
                    .contains("No API fallback")
            }) {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    assert!(!fixture.posts.lock().unwrap().iter().any(|post| {
        post["content"]
            .as_str()
            .unwrap()
            .starts_with("Voice ready.")
    }));
    let share = fixture.call(2, Permission::One, true).await;
    fixture
        .voice
        .0
        .state
        .lock()
        .await
        .call
        .as_mut()
        .unwrap()
        .share_until = Some(Instant::now());
    assert!(
        fixture
            .voice
            .0
            .offer(&share, "Expired one-shot grant")
            .await
            .is_none()
    );
}

#[tokio::test]
async fn disconnected_or_replayed_start_cannot_open_a_second_provider_session() {
    let fixture = Fixture::new(Auth::Api).await;
    assert!(std::env::var_os("OMP_TEST_ABSENT_VOICE_KEY").is_none());
    fixture
        .voice
        .on_dispatch(
            "GUILD_CREATE",
            &json!({"id":"33", "voice_states":[
                {"user_id":"22","channel_id":"55","session_id":"owner"}
            ]}),
            &fixture.outbound,
        )
        .await;
    fixture.voice.on_disconnect().await;
    fixture.command(101, "/voice start", None).await;
    assert_eq!(fixture.voice.0.state.lock().await.last_command, 0);
    assert!(fixture.posts.lock().unwrap().is_empty());
    fixture
        .voice
        .on_dispatch("RESUMED", &Value::Null, &fixture.outbound)
        .await;
    fixture.command(101, "/voice start", None).await;
    fixture.command(101, "/voice start", None).await;
    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            if !fixture.posts.lock().unwrap().is_empty() {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    assert!(fixture.voice.0.state.lock().await.call.is_none());
    fixture.command(101, "/voice start", None).await;
    {
        let posts = fixture.posts.lock().unwrap();
        assert_eq!(posts.len(), 1);
        assert_eq!(
            posts[0]["content"],
            "A separate voice provider key is required. No Live session was opened."
        );
    }
    // Work-off overtakes ordinary intake, but cannot discard a queued conversation start.
    fixture.command(103, "/voice work off", None).await;
    fixture.command(102, "/voice start", None).await;
    let opened = || {
        fixture
            .posts
            .lock()
            .unwrap()
            .iter()
            .filter(|post| {
                post["content"]
                    == "A separate voice provider key is required. No Live session was opened."
            })
            .count()
    };
    tokio::time::timeout(Duration::from_secs(2), async {
        while opened() != 2 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    fixture.command(102, "/voice start", None).await;
    assert_eq!(opened(), 2);
}
