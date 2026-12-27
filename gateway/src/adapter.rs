//! Only configured transports are constructed. OMP is not linked into the gateway.
use std::{
    collections::HashMap,
    fmt,
    sync::{
        Arc, Mutex, OnceLock, Weak,
        atomic::{AtomicBool, Ordering},
    },
};

use anyhow::{Result, ensure};
use async_trait::async_trait;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::sync::{Mutex as AsyncMutex, Notify, watch};
use tokio_util::task::TaskTracker;

use crate::{
    discord::Discord,
    group::{Candidate, Request as GroupRequest, Room, Rooms},
    kakao::Kakao,
    picker::{Pickers, Selection},
    slack::Slack,
    store::{
        DiscordIntake, DiscordSourceReceipt, PHYSICAL_ROUTE_FIELDS, Store,
        discord_presence::{OPERATION as PRESENCE, PresenceStore},
    },
    telegram::Telegram,
};

/// Slack and Kakao require both nullable fields to be present on the wire.
#[derive(Clone, Debug, serde::Deserialize, Eq, Hash, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase", bound(deserialize = "Thread: serde::Deserialize<'de>"))]
pub(crate) struct Route<Thread> {
    pub platform: String,
    pub account_id: String,
    pub authority_id: String,
    #[serde(deserialize_with = "Option::deserialize")]
    pub guild_id: Option<String>,
    pub channel_id: String,
    #[serde(deserialize_with = "Option::deserialize")]
    pub thread_id: Option<Thread>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub topic_id: Option<String>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MessageRef<R, Id> {
    pub route: R,
    pub message_id: Id,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Activity {
    Received,
    Thinking,
    Idle,
}

/// The route and its nullable receipt are decoded by the original messenger.
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Approval<R, Receipt = Option<String>, State = String, Decision = Value> {
    pub id: String,
    target: String,
    generation: u64,
    request_id: String,
    pub route: R,
    pub request: Value,
    pub state: State,
    pub remote_id: Receipt,
    pub decision: Option<Decision>,
    pub owner_context: Option<String>,
}

/// Match the durable TypeScript key: six physical fields and an optional topic.
pub(crate) fn route_key(route: &impl serde::Serialize) -> String {
    let mut route = json!(route);
    let mut fields = Vec::from(PHYSICAL_ROUTE_FIELDS.map(|name| route[name].take()));
    if let Some(topic) = route.get_mut("topicId") {
        fields.push(topic.take());
    }
    Value::Array(fields).to_string()
}

impl<R: serde::Serialize, M, S, D> Approval<R, M, S, D> {
    pub(crate) fn token(&self) -> String {
        // Existing cards encode the route key as a JSON string, not a nested array.
        let identity = json!([
            self.id, self.generation, self.target, self.request_id, route_key(&self.route)
        ]);
        format!("{:.24x}", Sha256::digest(identity.to_string().as_bytes()))
    }
}

#[derive(Clone, Debug)]
pub struct EffectError {
    pub message: String,
    pub certainty: &'static str,
    pub retry_after_ms: Option<u64>,
}

impl EffectError {
    pub fn rejected(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            certainty: "rejected",
            retry_after_ms: None,
        }
    }
    pub fn uncertain(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            certainty: "uncertain",
            retry_after_ms: None,
        }
    }
}

impl fmt::Display for EffectError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}
impl std::error::Error for EffectError {}

#[async_trait]
pub trait Adapter: Send + Sync {
    async fn start(&self) -> Result<()>;
    async fn stop(&self) -> Result<()>;
    async fn effect(&self, operation: &str, args: &[Value]) -> Result<Value, EffectError>;
    fn dashboard(&self, _: &str, _: &str) -> Result<(), EffectError> {
        Err(EffectError::rejected("Configured adapter does not support a dashboard"))
    }
    async fn send_repair(&self, output: &Value) -> Result<Value, EffectError> {
        self.effect("send", std::slice::from_ref(output)).await
    }
    async fn send_result_attachment(
        &self,
        _: &Value,
        _: crate::result_attachment::VerifiedResultAttachment,
    ) -> Result<Value, EffectError> {
        Err(EffectError::rejected("Configured adapter does not support result attachments"))
    }
    async fn messenger_presence(&self, _: &str, _: &Value) -> Result<Value, EffectError> {
        Err(EffectError::rejected(
            "Configured adapter does not support messenger presence",
        ))
    }
    async fn attachment(
        &self,
        route: &Value,
        file: &Value,
    ) -> Result<reqwest::Response, EffectError>;
}

#[derive(Clone)]
pub struct Context {
    pub http: reqwest::Client,
    pub(crate) pickers: Pickers,
    platform: &'static str,
    store: Arc<Store>,
    owner: Arc<OnceLock<Weak<Hub>>>,
    ready: watch::Receiver<bool>,
    token_names: Arc<[String]>,
    rooms: Arc<Rooms>,
}

impl Context {
    pub(crate) fn group_room(&self, guild: Option<&str>, channel: &str) -> Option<&Room> {
        self.rooms.get(self.platform, guild, channel)
    }

    pub(crate) fn owner_route(&self, route: &Value) -> Result<(), EffectError> {
        self.rooms.owner_route(route)
    }

    pub(crate) fn has_group_guild(&self, guild: Option<&str>) -> bool {
        self.rooms.has_guild(self.platform, guild)
    }

    pub(crate) fn group_destinations(&self) -> impl Iterator<Item = (&str, &str)> {
        self.rooms.destinations(self.platform)
    }

    pub(crate) fn has_group_actor(&self, guild: Option<&str>, user: &str) -> bool {
        self.rooms.has_actor(self.platform, guild, user)
    }

    pub(crate) fn admit_group(&self, route: Value, source: Candidate<'_>) -> Result<()> {
        ensure!(
            route["platform"].as_str() == Some(self.platform),
            "Group event crossed platform boundary"
        );
        let Some(room) = self.rooms.for_route(&route) else {
            return Ok(());
        };
        let Some(request) = GroupRequest::new(room, route, source)? else {
            return Ok(());
        };
        if !*self.ready.borrow() {
            return Ok(());
        }
        if self.store.admit_group(&request, room.daily_limit)? {
            self.hub()?.changed.notify_one();
        }
        Ok(())
    }

    fn hub(&self) -> Result<Arc<Hub>> {
        self.owner
            .get()
            .and_then(Weak::upgrade)
            .ok_or_else(|| anyhow::anyhow!("Gateway not available"))
    }

    pub(crate) async fn admit_picker(&self, selection: &Selection) -> Result<(), EffectError> {
        let ctx = self.clone();
        let event = selection.event.clone();
        let failure = || EffectError::uncertain("Selector admission could not be confirmed");
        tokio::task::spawn_blocking(move || ctx.admit(event))
            .await.map_err(|_| failure())?.map_err(|_| failure())?;
        self.pickers.admitted(selection)
    }

    pub async fn ready(&self) -> Result<()> {
        self.ready.clone().wait_for(|v| *v).await?;
        Ok(())
    }
    pub(crate) fn repair_epoch(&self) -> &str {
        self.store.repair_epoch()
    }

    pub(crate) fn repair_arrival(&self) -> Option<i64> {
        if *self.ready.borrow() { crate::store::now().ok() } else { None }
    }
    pub fn get_meta(&self, key: &str) -> Result<Option<String>> {
        self.store.get_meta(key)
    }
    pub(crate) fn head_sleeping(&self) -> Result<bool> {
        self.store.head_sleeping()
    }
    pub fn set_meta(&self, key: &str, value: &str) -> Result<()> {
        self.store.set_meta(key, value)
    }
    pub(crate) fn discord_intake(&self) -> DiscordIntake<'_> {
        DiscordIntake(&self.store)
    }

    pub(crate) async fn discord_release_db<T: Send + 'static>(
        &self, action: impl FnOnce(&Store) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        ensure!(self.platform == "discord", "Discord release crossed platform boundary");
        let store = Arc::clone(&self.store);
        tokio::task::spawn_blocking(move || action(&store)).await?
    }

    pub(crate) async fn admit_discord_release(
        &self, selection: String, input: Value, deadline: tokio::time::Instant,
        active: impl Fn() -> bool + Send + 'static,
    ) -> Result<bool> {
        let route = &input["route"];
        ensure!(route["platform"] == "discord", "Discord release crossed platform boundary");
        self.rooms.owner_route(route)?;
        let hub = self.hub()?;
        let ready = self.ready.clone();
        self.discord_release_db(move |store| {
            let accepted = store.admit_discord_release(&selection, input, deadline, || {
                if !active() {
                    return Ok(false);
                }
                ensure!(*ready.borrow(), "Gateway admission not ready");
                Ok(true)
            })?;
            if accepted {
                hub.changed.notify_one();
            }
            Ok(accepted)
        }).await
    }
    pub(crate) fn discord_peers(&self) -> crate::store::discord_peers::DiscordPeers<'_> {
        crate::store::discord_peers::DiscordPeers(&self.store)
    }
    pub(crate) fn promote_discord_history_gap(&self, sequence: i64) -> Result<()> {
        ensure!(*self.ready.borrow(), "Gateway admission not ready");
        let hub = self.hub()?;
        self.discord_intake().promote_history_gap(sequence)?;
        hub.changed.notify_one();
        Ok(())
    }
    pub(crate) fn discord_presence(&self) -> PresenceStore<'_> {
        PresenceStore(&self.store)
    }
    fn check_source_route(&self, input: &Value, platform: &str, label: &str) -> Result<()> {
        let route = &input["route"];
        ensure!(self.platform == platform && route["platform"] == self.platform,
            "{label} source crossed platform boundary");
        self.rooms.owner_route(route)?;
        Ok(())
    }
    pub(crate) fn discord_admitted_input(&self, input: &Value, confirmation: bool) -> Result<DiscordSourceReceipt> {
        self.check_source_route(input, "discord", "Discord")?;
        self.store.discord_admitted_input(input, confirmation)
    }
    pub(crate) fn telegram_admitted_input(
        &self,
        event: &Value,
        addressed_elsewhere: bool,
        legacy: Option<(&str, &str)>,
    ) -> Result<bool> {
        self.check_source_route(&event["input"], "telegram", "Telegram")?;
        self.store.telegram_admitted_input(event, addressed_elsewhere, legacy)
    }
    pub(crate) fn insert_meta_if_absent<'a>(
        &self,
        entries: impl IntoIterator<Item = (String, &'a str)>,
    ) -> Result<()> {
        self.store.insert_meta_if_absent(entries)
    }
    pub fn has_pending_answer(&self, id: &str, route: &Value) -> Result<bool> {
        self.rooms.owner_route(route)?;
        self.store.has_pending_answer(id, route)
    }
    pub fn has_durable_answer(&self, id: &str, route: &Value, response_hash: &str) -> Result<bool> {
        ensure!(
            route["platform"].as_str() == Some(self.platform),
            "Approval crossed platform boundary"
        );
        self.rooms.owner_route(route)?;
        self.store.has_durable_answer(id, route, response_hash)
    }
    /// The authenticated head can restore a card before the initial barrier.
    /// If its dialog cannot be represented safely, the adapter may cancel it
    /// after the original route receives the cancellation notice, never accept.
    pub fn cancel_unsupported_approval(&self, id: &str, route: &Value) -> Result<bool> {
        ensure!(
            route["platform"].as_str() == Some(self.platform),
            "Approval crossed platform boundary"
        );
        self.rooms.owner_route(route)?;
        let hub = self.hub()?;
        let fresh = self.store.admit(&json!({
            "kind":"answer","approvalId":id,"response":{"cancelled":true},"route":route
        }))?;
        hub.changed.notify_one();
        Ok(fresh)
    }
    pub fn voice_api_key(&self, voice: &Value) -> Option<String> {
        let key = std::env::var(voice["apiKeyEnv"].as_str()?).ok()?;
        (!key.is_empty()
            && !self
                .token_names
                .iter()
                .any(|n| std::env::var(n).as_ref() == Ok(&key)))
        .then_some(key)
    }
    pub fn admit(&self, event: Value) -> Result<bool> {
        self.admit_event(event, false, Store::admit)
    }

    pub(crate) fn admit_discord_intake(&self, event: Value, sequence: i64) -> Result<bool> {
        ensure!(self.platform == "discord", "Discord intake crossed platform boundary");
        self.admit_event(event, false, |store, event| store.admit_discord_intake(event, sequence))
    }

    /// Called only for a fresh original command verified by the transport.
    pub(crate) fn admit_repair(&self, event: Value) -> Result<bool> {
        self.admit_event(event, true, Store::admit_repair)
    }

    pub(crate) fn admit_slack_message(
        &self,
        event: Value,
        legacy: Option<&Value>,
        admit_fresh: bool,
        repair: bool,
    ) -> Result<bool> {
        ensure!(self.platform == "slack", "Slack source crossed platform boundary");
        self.admit_event(event, repair, |store, event| store.admit_slack_message(event, legacy, admit_fresh, repair))
    }

    pub(crate) fn slack_admitted_input(&self, input: &Value, legacy: Option<&Value>) -> Result<Option<Value>> {
        self.check_source_route(input, "slack", "Slack")?;
        self.store.slack_admitted_input(input, legacy)
    }

    fn admit_event(&self, event: Value, repair: bool, persist: impl FnOnce(&Store, &Value) -> Result<bool>) -> Result<bool> {
        let hub = self.hub()?;
        ensure!(!repair || event["kind"] == "message", "Repair requires an original message or invocation");
        let (route, message_id) = match event["kind"].as_str() {
            Some("message" | "discord-peer-message" | "discord-name-message") => (
                &event["input"]["route"],
                event["input"]["messageId"].as_str(),
            ),
            Some("answer") => (&event["route"], None),
            Some("dashboard-refresh") => {
                ensure!(self.platform == "discord" && *self.ready.borrow(), "Dashboard is not ready");
                let fresh = self.store.admit(&event)?;
                hub.changed.notify_one();
                return Ok(fresh);
            }
            Some("reconnect") => {
                if !hub.started.load(Ordering::Acquire) {
                    return Ok(false);
                }
                ensure!(
                    event.get("barrier").is_none(),
                    "Adapter cannot open the native readiness barrier"
                );
                let fresh = self.store.admit(&event)?;
                hub.changed.notify_one();
                return Ok(fresh);
            }
            _ => anyhow::bail!("Unknown adapter event"),
        };
        ensure!(*self.ready.borrow(), "Gateway admission not ready");
        ensure!(
            route["platform"].as_str() == Some(self.platform),
            "Adapter event crossed platform boundary"
        );
        self.rooms.owner_route(route)?;
        let fresh = persist(&self.store, &event)?;
        if repair {
            return Ok(fresh);
        }
        if fresh && let Some(id) = message_id {
            let mut target = json!({"route":route, "messageId":id});
            if self.platform == "discord" {
                target["inputId"] = event["input"]["id"].clone();
            }
            // Register before spawning so a fast answer cannot retire this
            // message's queue while its receipt is still waiting to run.
            let queue = hub.activity_queue(&target);
            let owner = Arc::clone(&hub);
            hub.reactions.spawn(async move {
                if owner.activity(&target, "received", queue).await.is_err() {
                    eprintln!("Gateway message receipt reaction failed");
                }
            });
        }
        hub.changed.notify_one();
        Ok(fresh)
    }
}

#[derive(Default)]
struct ActivityState {
    thinking: bool,
    answered: Option<String>,
}

struct ActivityQueue {
    key: String,
    entry: Arc<AsyncMutex<ActivityState>>,
}

pub struct Hub {
    adapters: Vec<(&'static str, Box<dyn Adapter>)>,
    pub ready: watch::Sender<bool>,
    pub changed: Arc<Notify>,
    started: AtomicBool,
    store: Arc<Store>,
    activity: Mutex<HashMap<String, Arc<AsyncMutex<ActivityState>>>>,
    reactions: TaskTracker,
    pub(crate) rooms: Arc<Rooms>,
}

impl Hub {
    pub fn new(config: &Value, store: Arc<Store>) -> Result<Arc<Self>> {
        Self::with_factory(config, store, |name, section, ctx| {
            Ok(match name {
                "discord" => Box::new(Discord::new(section, ctx)?),
                "telegram" => Box::new(Telegram::new(section, ctx)?),
                "slack" => Box::new(Slack::new(section, ctx)?),
                "kakao" => Box::new(Kakao::new(section, ctx)?),
                _ => anyhow::bail!("Unknown messenger"),
            })
        })
    }
    pub fn with_factory(
        config: &Value,
        store: Arc<Store>,
        mut build: impl FnMut(&'static str, &Value, Context) -> Result<Box<dyn Adapter>>,
    ) -> Result<Arc<Self>> {
        let http = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .build()?;
        let token_names: Arc<[String]> = [
            ("discord", "tokenEnv"),
            ("telegram", "tokenEnv"),
            ("slack", "botTokenEnv"),
            ("slack", "appTokenEnv"),
            ("kakao", "tokenEnv"),
        ]
        .into_iter()
        .filter_map(|(p, k)| config[p][k].as_str().map(str::to_owned))
        .collect();
        for name in token_names.iter() {
            ensure!(
                std::env::var_os(name).is_some_and(|v| !v.is_empty()),
                "Missing messenger credential environment variable {name}"
            );
        }
        let (ready, rx) = watch::channel(false);
        let owner = Arc::new(OnceLock::new());
        let rooms = Arc::new(Rooms::parse(config)?);
        let ctx = |platform| Context {
            http: http.clone(),
            pickers: Pickers::default(),
            store: store.clone(),
            ready: rx.clone(),
            platform,
            owner: owner.clone(),
            token_names: token_names.clone(),
            rooms: rooms.clone(),
        };
        let mut adapters: Vec<(&'static str, Box<dyn Adapter>)> = Vec::new();
        for name in ["discord", "telegram", "slack", "kakao"] {
            if let Some(section) = config.get(name) {
                adapters.push((name, build(name, section, ctx(name))?));
            }
        }
        ensure!(!adapters.is_empty(), "At least one messenger is required");
        let hub = Arc::new(Self {
            adapters,
            ready,
            changed: Arc::new(Notify::new()),
            started: AtomicBool::new(false),
            store,
            activity: Mutex::default(),
            reactions: TaskTracker::new(),
            rooms,
        });
        owner
            .set(Arc::downgrade(&hub))
            .map_err(|_| anyhow::anyhow!("Gateway already bound"))?;
        Ok(hub)
    }
    pub async fn start(&self) -> Result<()> {
        for (index, (_, adapter)) in self.adapters.iter().enumerate() {
            if let Err(err) = adapter.start().await {
                for (_, prior) in self.adapters[..=index].iter().rev() {
                    if prior.stop().await.is_err() {
                        eprintln!("Gateway adapter cleanup failed");
                    }
                }
                return Err(err);
            }
        }
        self.started.store(true, Ordering::Release);
        Ok(())
    }
    pub async fn stop(&self) -> Result<()> {
        self.started.store(false, Ordering::Release);
        self.reactions.close();
        self.reactions.wait().await;
        let mut errors = Vec::new();
        for (name, adapter) in self.adapters.iter().rev() {
            if adapter.stop().await.is_err() {
                errors.push(*name);
            }
        }
        ensure!(
            errors.is_empty(),
            "Error closing adapters: {}",
            errors.join(", ")
        );
        Ok(())
    }
    fn for_route(&self, route: &Value) -> Result<&dyn Adapter, EffectError> {
        self.adapters
            .iter()
            .find(|(name, _)| Some(*name) == route["platform"].as_str())
            .map(|(_, a)| a.as_ref())
            .ok_or_else(|| EffectError::rejected("Messenger not configured for this route"))
    }
    pub(crate) fn dashboard(&self, text: &str, guild: &str) -> Result<(), EffectError> {
        self.for_route(&json!({"platform": "discord"}))?.dashboard(text, guild)
    }
    fn activity_queue(&self, message: &Value) -> Result<ActivityQueue, EffectError> {
        let route = &message["route"];
        self.rooms.owner_route(route)?;
        let key = serde_json::to_string(&[
            &route["platform"],
            &route["accountId"],
            &route["authorityId"],
            &route["guildId"],
            &route["channelId"],
            &route["threadId"],
            &message["messageId"],
        ])
        .map_err(|_| EffectError::rejected("Invalid message identity"))?;
        let entry = self
            .activity
            .lock()
            .map_err(|_| EffectError::uncertain("Reaction queue unavailable"))?
            .entry(key.clone())
            .or_default()
            .clone();
        Ok(ActivityQueue { key, entry })
    }

    async fn activity(
        &self,
        message: &Value,
        state: &str,
        queue: Result<ActivityQueue, EffectError>,
    ) -> Result<Value, EffectError> {
        let ActivityQueue { key, entry } = queue?;
        let mut current = entry.lock().await;
        let route = &message["route"];
        let result = async {
            let adapter = self.for_route(route)?;
            let discord = route["platform"] == "discord";
            let input = message["inputId"].as_str();
            let edit = discord && input.is_some_and(|id| id.contains(":edit:"));
            match state {
                "thinking" => current.thinking = true,
                "idle" => current.thinking = false,
                "answered" if current.thinking && discord => return Ok(Value::Null),
                // Thinking spans revisions. Only a fresh edit must replace
                // the previous answer while work is still active.
                "received" if current.thinking && !edit => return Ok(Value::Null),
                "received" | "answered" if discord => {
                    if state == "received" && input.is_some() && current.answered.as_deref() == input {
                        return Ok(Value::Null);
                    }
                    if !self.store.discord_activity_current(message)
                        .map_err(|_| EffectError::uncertain("Discord revision unavailable"))?
                    {
                        return Ok(Value::Null);
                    }
                }
                "received" => (),
                _ => return Err(EffectError::rejected("Unknown activity")),
            }
            let result = adapter
                .effect("setActivity", &[message.clone(), json!(state)])
                .await?;
            if state == "answered" {
                current.answered = input.map(str::to_owned);
            }
            Ok(result)
        }.await;
        if !current.thinking {
            let mut queues = self
                .activity
                .lock()
                .map_err(|_| EffectError::uncertain("Reaction queue unavailable"))?;
            if Arc::strong_count(&entry) == 2 {
                queues.remove(&key);
            }
        }
        result
    }

    pub(crate) fn authorize_effect<'a>(&self, op: &str, args: &'a [Value]) -> Result<&'a Value, EffectError> {
        let arg = args
            .first()
            .ok_or_else(|| EffectError::rejected("Missing messenger arguments"))?;
        let route = match op {
            "send" | "showApproval" | "dismissApproval" | "discordPurpose" | "inspectSlackContext"
            | "slackPurpose" | "setActivity"
            | PRESENCE => &arg["route"],
            "assertRoute" | "assertDashboard" | "canCreateThread" | "createThread" | "inspectThread" | "updateThread"
            | "inspectDiscordContext" | "fetchAfter" => arg,
            _ => return Err(EffectError::rejected("Unknown messenger operation")),
        };
        self.rooms.owner_route(route)?;
        Ok(route)
    }

    pub(crate) async fn send_group(&self, output: Value) -> Result<Value, EffectError> {
        let adapter = self.for_route(&output["route"])?;
        adapter.effect("sendGroup", &[output]).await
    }

    pub(crate) async fn send_repair(&self, output: &Value) -> Result<Value, EffectError> {
        let route = self.authorize_effect("send", std::slice::from_ref(output))?;
        self.for_route(route)?.send_repair(output).await
    }

    pub(crate) async fn send_result_attachment(
        &self,
        output: &Value,
        file: crate::result_attachment::VerifiedResultAttachment,
    ) -> Result<Value, EffectError> {
        let route = self.authorize_effect("send", std::slice::from_ref(output))?;
        self.for_route(route)?.send_result_attachment(output, file).await
    }

    pub(crate) async fn messenger_presence(
        &self,
        id: &str,
        request: &Value,
    ) -> Result<Value, EffectError> {
        let route = self.authorize_effect(PRESENCE, std::slice::from_ref(request))?;
        if route["platform"].as_str().is_none() {
            return Err(EffectError::rejected("Invalid messenger presence request"));
        }
        if route["platform"] != "discord" {
            return Err(EffectError::rejected(
                "Messenger presence is only supported on Discord",
            ));
        }
        self.for_route(route)?.messenger_presence(id, request).await
    }

    pub async fn effect(&self, op: &str, args: &[Value]) -> Result<Value, EffectError> {
        let route = self.authorize_effect(op, args)?;
        match op {
            "setActivity" => {
                let queue = self.activity_queue(&args[0]);
                let state = args.get(1).and_then(Value::as_str).unwrap_or("");
                return self.activity(&args[0], state, queue).await;
            }
            "assertRoute" | "assertDashboard" if !self.started.load(Ordering::Acquire) => {
                return Err(EffectError::rejected("Messenger not ready"));
            }
            _ => {}
        }
        if route["platform"] != "discord"
            && ((op == "canCreateThread" && args.len() > 1)
                || (op == "createThread" && args.len() > 3)
                || (op == "inspectThread" && args.len() > 1))
        {
            return Err(EffectError::rejected(
                "Forum tags and scoped thread placement are only supported on Discord",
            ));
        }
        self.for_route(route)?.effect(op, args).await
    }
    pub async fn attachment(
        &self,
        route: &Value,
        file: &Value,
    ) -> Result<reqwest::Response, EffectError> {
        self.rooms.owner_route(route)?;
        self.for_route(route)?.attachment(route, file).await
    }
}
