//! One private, durable Discord board; the controller supplies only its compact card.
use std::{sync::{Arc, Mutex, atomic::Ordering}, time::Duration};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::time::{self, Instant};
use tokio_util::sync::CancellationToken;
use twilight_http::request::Method;
use twilight_model::guild::Permissions;
use uuid::Uuid;

use super::{Effect, EffectError, State, embeds, model::{hash, snowflake}, rest::{Lookup, broken, no_mentions}};

const NAME: &str = "sa-dashboard";
const INTERVAL: Duration = Duration::from_secs(30);
const STALE: Duration = Duration::from_secs(90);

#[derive(Default)]
pub(super) struct Dashboard(Mutex<Option<(Instant, Value)>>);

impl Dashboard {
    pub(super) fn update(&self, text: &str) -> Effect<()> {
        if text.len() > 16 * 1024 { return Err(EffectError::rejected("Dashboard is too large")); }
        let (remaining, mut cards) = embeds::extract(text, 0);
        if !remaining.trim().is_empty() || cards.len() != 1 || cards[0]["title"] != "dashboard"
            || cards[0].get("image").is_some() || cards[0].get("thumbnail").is_some()
        {
            return Err(EffectError::rejected("Dashboard requires one image-free dashboard card"));
        }
        *self.0.lock().map_err(|_| metadata())? = Some((Instant::now(), cards.remove(0)));
        Ok(())
    }

    fn snapshot(&self, ctx: &crate::adapter::Context) -> Effect<Value> {
        if let Some((at, card)) = self.0.lock().map_err(|_| metadata())?.as_ref()
            && at.elapsed() < STALE
        { return Ok(card.clone()); }
        let sleeping = ctx.head_sleeping().unwrap_or(false);
        let refresh = if sleeping { "HEAD가 깨어나면 갱신됩니다." } else { "연결 복구 후 갱신됩니다." };
        Ok(json!({"title":"dashboard","color":if sleeping { 5_797_493 } else { 15_844_367 },
            "description":if sleeping { "HEAD 절전 대기" } else { "HEAD 연결 확인 중" },
            "fields":[
                {"name":"HEAD","value":if sleeping { "메시지를 받으면 HEAD 복구를 시작합니다." }
                    else { "최근 상태를 받지 못했습니다. 연결을 확인하고 있습니다." },"inline":false},
                {"name":"레인","value":refresh,"inline":false},
                {"name":"남은 사용량","value":"확인 중","inline":false},
                {"name":"예약 작업","value":refresh,"inline":false},
                {"name":"크론잡","value":refresh,"inline":false}
            ]}))
    }
}

#[derive(Default, Deserialize, Serialize)]
struct Publication {
    channel: Option<String>,
    message: Option<String>,
    #[serde(default)]
    creating_channel: bool,
    pending: Option<Pending>,
}

#[derive(Deserialize, Serialize)]
struct Pending { nonce: String, fingerprint: String }

fn metadata() -> EffectError { broken("Discord dashboard receipt is unavailable") }

fn fingerprint(embed: &Value) -> String {
    let fields: Vec<_> = embed["fields"].as_array().into_iter().flatten()
        .map(|field| json!([field["name"], field["value"], field["inline"] == true])).collect();
    hash(&json!([embed["title"], embed["description"], embed["color"], fields, embed["image"], embed["thumbnail"]]))
}

fn permissions(guild: &str, account: &str, owner: &str) -> Value {
    let view = Permissions::VIEW_CHANNEL;
    let access = (view | Permissions::SEND_MESSAGES | Permissions::READ_MESSAGE_HISTORY | Permissions::EMBED_LINKS).bits().to_string();
    json!([
        {"id":guild,"type":0,"allow":"0","deny":view.bits().to_string()},
        {"id":account,"type":1,"allow":access,"deny":"0"},
        {"id":owner,"type":1,"allow":access,"deny":"0"}
    ])
}

fn private(channel: &Value, expected: &Value) -> bool {
    let Some(actual) = channel["permission_overwrites"].as_array() else { return false };
    let expected = expected.as_array().expect("fixed dashboard permission array");
    actual.len() == expected.len() && expected.iter().all(|entry| actual.contains(entry))
}

fn board<'a>(message: &'a Value, account: &str, guild: &str, channel: &str) -> Option<&'a Value> {
    let cards = message["embeds"].as_array()?;
    (message["id"].as_str().is_some_and(snowflake) && message["channel_id"] == channel
        && (message["guild_id"].is_null() || message["guild_id"] == guild)
        && message["author"]["id"] == account && message["author"]["bot"] == true
        && message["webhook_id"].is_null() && message["content"] == ""
        && cards.len() == 1 && cards[0]["title"] == "dashboard")
        .then(|| &cards[0])
}

impl State {
    pub(super) async fn poll_dashboard(self: Arc<Self>, cancel: CancellationToken) {
        let mut guilds: Vec<_> = self.config.allowed_guild_ids.iter().cloned().collect();
        guilds.sort_unstable();
        let mut interval = time::interval(INTERVAL);
        interval.set_missed_tick_behavior(time::MissedTickBehavior::Skip);
        let mut last_error = None;
        loop {
            tokio::select! {
                biased;
                () = cancel.cancelled() => return,
                _ = interval.tick() => {},
            }
            for guild in &guilds {
                if cancel.is_cancelled() { return; }
                let result = match self.dashboard.snapshot(&self.ctx) {
                    Ok(card) => self.publish_dashboard(guild, &card, &cancel).await,
                    Err(error) => Err(error),
                };
                match result {
                    Ok(()) => last_error = None,
                    Err(error) => {
                        let text = error.to_string();
                        if last_error.as_ref() != Some(&text) {
                            eprintln!("Discord dashboard unavailable: {text}");
                            last_error = Some(text);
                        }
                    }
                }
            }
        }
    }

    fn dashboard_active(&self, cancel: &CancellationToken) -> Effect<()> {
        if cancel.is_cancelled() || self.stopping.load(Ordering::Acquire) {
            return Err(broken("Discord dashboard is stopping"));
        }
        Ok(())
    }

    fn save_dashboard(&self, key: &str, publication: &Publication) -> Effect<()> {
        self.ctx.set_meta(key, &serde_json::to_string(publication).map_err(|_| metadata())?)
            .map_err(|_| metadata())
    }

    async fn dashboard_channel(
        &self, guild: &str, account: &str, key: &str, saved: &mut Publication, cancel: &CancellationToken,
    ) -> Effect<String> {
        let marker = format!("omp-superagent dashboard · bot {account}");
        let overwrites = permissions(guild, account, &self.config.owner_id);
        let mut channel = if let Some(id) = saved.channel.as_deref() {
            if !snowflake(id) { return Err(metadata()); }
            match self.rest.lookup::<Value>(&format!("channels/{id}")).await? {
                Lookup::Found(channel) if channel["id"] == id => Some(channel),
                Lookup::Found(_) => return Err(broken("Discord dashboard channel identity changed")),
                Lookup::Missing => {
                    *saved = Publication::default();
                    self.save_dashboard(key, saved)?;
                    None
                }
            }
        } else { None };
        self.dashboard_active(cancel)?;
        if channel.is_none() {
            let channels: Vec<Value> = self.rest.get(&format!("guilds/{guild}/channels")).await?;
            let mut owned = channels.iter().filter(|channel| channel["topic"] == marker);
            channel = owned.next().cloned();
            if owned.next().is_some() { return Err(broken("More than one owned Discord dashboard channel exists")); }
            if channel.is_none() {
                if channels.iter().any(|channel| channel["name"] == NAME) {
                    return Err(EffectError::rejected("An unrelated sa-dashboard channel already exists"));
                }
                if saved.creating_channel {
                    return Err(broken("Discord dashboard channel creation is awaiting reconciliation"));
                }
                self.dashboard_active(cancel)?;
                saved.creating_channel = true;
                self.save_dashboard(key, saved)?;
                channel = match self.rest.response(self.rest.request(Method::Post, &format!("guilds/{guild}/channels"))
                    .json(&json!({"name":NAME,"type":0,"topic":marker,"permission_overwrites":overwrites}))).await
                {
                    Ok(channel) => Some(channel),
                    Err(error) => {
                        if error.certainty == "rejected" {
                            saved.creating_channel = false;
                            self.save_dashboard(key, saved)?;
                        }
                        return Err(error);
                    }
                };
            }
        }
        let mut channel = channel.ok_or_else(metadata)?;
        let id = channel["id"].as_str().filter(|id| snowflake(id)).ok_or_else(metadata)?.to_owned();
        if channel["type"] != 0 || channel["guild_id"] != guild {
            return Err(broken("Discord dashboard is not the expected guild text channel"));
        }
        if saved.channel.as_deref() != Some(&id) && channel["topic"] != marker {
            return Err(broken("Discord dashboard channel ownership could not be verified"));
        }
        if channel["name"] != NAME || channel["topic"] != marker || !private(&channel, &overwrites) {
            // The saved ID or exact marker proves ownership; never modify a same-name channel.
            self.dashboard_active(cancel)?;
            channel = self.rest.response(self.rest.request(Method::Patch, &format!("channels/{id}"))
                .json(&json!({"name":NAME,"topic":marker,"permission_overwrites":overwrites}))).await?;
            if channel["id"] != id || channel["guild_id"] != guild || channel["type"] != 0
                || channel["name"] != NAME || channel["topic"] != marker || !private(&channel, &overwrites)
            { return Err(broken("Discord dashboard privacy could not be verified")); }
        }
        if saved.channel.as_deref() != Some(id.as_str()) || saved.creating_channel {
            saved.channel = Some(id.clone());
            saved.creating_channel = false;
            self.save_dashboard(key, saved)?;
        }
        Ok(id)
    }

    async fn publish_dashboard(&self, guild: &str, card: &Value, cancel: &CancellationToken) -> Effect<()> {
        self.dashboard_active(cancel)?;
        let account = &self.identity.get().ok_or_else(|| broken("Discord bot has not authenticated"))?.account;
        let key = format!("discord:dashboard:{account}:{guild}");
        let mut saved: Publication = self.ctx.get_meta(&key).map_err(|_| metadata())?
            .map(|text| serde_json::from_str(&text).map_err(|_| metadata())).transpose()?.unwrap_or_default();
        let channel = self.dashboard_channel(guild, account, &key, &mut saved, cancel).await?;
        self.dashboard_active(cancel)?;
        let mut message = if let Some(id) = saved.message.as_deref() {
            if !snowflake(id) { return Err(metadata()); }
            match self.rest.lookup::<Value>(&format!("channels/{channel}/messages/{id}")).await? {
                Lookup::Found(message) if message["id"] == id => Some(message),
                Lookup::Found(_) => return Err(broken("Discord dashboard message identity changed")),
                Lookup::Missing => {
                    saved.message = None;
                    self.save_dashboard(&key, &saved)?;
                    None
                }
            }
        } else { None };
        if message.is_none() {
            self.dashboard_active(cancel)?;
            let history: Vec<Value> = self.rest.get(&format!("channels/{channel}/messages?limit=100")).await?;
            let complete = history.len() < 100;
            let mut candidates = history.into_iter().filter(|message| {
                board(message, account, guild, &channel).is_some_and(|embed| saved.pending.as_ref()
                    .is_none_or(|pending| message["nonce"] == pending.nonce || fingerprint(embed) == pending.fingerprint))
            });
            message = candidates.next();
            if candidates.next().is_some() { return Err(broken("Discord dashboard message ownership is ambiguous")); }
            if let Some(message) = &message {
                saved.message = message["id"].as_str().map(str::to_owned);
                saved.pending = None;
                self.save_dashboard(&key, &saved)?;
            } else if saved.pending.is_some() || !complete {
                return Err(broken("Discord dashboard message creation is awaiting reconciliation"));
            }
        }
        let payload = json!({"content":"","embeds":[card],"allowed_mentions":no_mentions(),"components":[],"attachments":[]});
        if let Some(message) = message {
            let current = board(&message, account, guild, &channel)
                .ok_or_else(|| broken("Discord dashboard message is not owned by this bot"))?;
            if fingerprint(current) == fingerprint(card)
                && [&message["components"], &message["attachments"]].iter().all(|value| value.as_array().is_none_or(Vec::is_empty)) {
                return Ok(());
            }
            self.dashboard_active(cancel)?;
            let receipt: Value = self.rest.response(self.rest.request(Method::Patch,
                &format!("channels/{channel}/messages/{}", saved.message.as_deref().ok_or_else(metadata)?))
                .json(&payload)).await?;
            if board(&receipt, account, guild, &channel).is_none_or(|embed| fingerprint(embed) != fingerprint(card))
                || receipt["id"] != message["id"]
            { return Err(broken("Discord dashboard edit receipt could not be verified")); }
            return Ok(());
        }
        self.dashboard_active(cancel)?;
        let nonce = Uuid::new_v4().simple().to_string()[..24].to_owned();
        saved.pending = Some(Pending { nonce: nonce.clone(), fingerprint: fingerprint(card) });
        self.save_dashboard(&key, &saved)?;
        let mut payload = payload;
        payload["nonce"] = json!(nonce);
        payload["enforce_nonce"] = json!(true);
        // Do not cancel this bounded POST or its receipt write during shutdown.
        let receipt: Value = match self.rest.response(self.rest.request(Method::Post,
            &format!("channels/{channel}/messages")).json(&payload)).await {
            Ok(receipt) => receipt,
            Err(error) => {
                if error.certainty == "rejected" {
                    saved.pending = None;
                    self.save_dashboard(&key, &saved)?;
                }
                return Err(error);
            }
        };
        if board(&receipt, account, guild, &channel).is_none_or(|embed| fingerprint(embed) != fingerprint(card)) {
            return Err(broken("Discord dashboard creation receipt could not be verified"));
        }
        saved.message = receipt["id"].as_str().map(str::to_owned);
        saved.pending = None;
        self.save_dashboard(&key, &saved)
    }
}

#[cfg(test)]
mod tests;
