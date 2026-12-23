//! One private, durable Discord board per guild; only the compact cards are cached.
use std::{collections::HashMap, sync::{Arc, Mutex, atomic::Ordering}, time::Duration};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::{sync::Notify, time::{self, Instant}};
use tokio_util::sync::CancellationToken;
use twilight_http::{request::RequestBuilder, routing::Route};
use twilight_model::{guild::Permissions, id::marker::ChannelMarker};
use uuid::Uuid;

use super::{Effect, EffectError, State, embeds, model::{hash, snowflake, utf16}, rest::{Lookup, broken, discord_id, no_mentions}};

mod controls;
pub(super) use controls::PREFIX;

const NAME: &str = "sa-dashboard";
const HEAD_TITLE: &str = "Superagent · HEAD";
const INTERVAL: Duration = Duration::from_secs(30);
const STALE: Duration = Duration::from_secs(90);

#[derive(Default)]
pub(super) struct Dashboard(Mutex<HashMap<String, (Instant, Value)>>, Notify, tokio::sync::RwLock<()>);

impl Dashboard {
    pub(super) fn update(&self, text: &str, guild: &str) -> Effect<()> {
        if text.len() > 16 * 1024 { return Err(EffectError::rejected("Dashboard is too large")); }
        let (remaining, mut cards) = embeds::extract(text, 0);
        if !remaining.trim().is_empty() || cards.len() != 1 || cards[0]["title"] != "dashboard"
            || cards[0].get("image").is_some() || cards[0].get("thumbnail").is_some()
        {
            return Err(EffectError::rejected("Dashboard requires one image-free dashboard card"));
        }
        self.0.lock().map_err(|_| metadata())?.insert(guild.into(), (Instant::now(), cards.remove(0)));
        // An identical snapshot can still have a new message below it.
        self.1.notify_one();
        Ok(())
    }

    fn snapshot(&self, ctx: &crate::adapter::Context, guild: &str) -> Effect<Value> {
        if let Some((at, card)) = self.0.lock().map_err(|_| metadata())?.get(guild)
            && at.elapsed() < STALE
        { return Ok(card.clone()); }
        let sleeping = ctx.head_sleeping().unwrap_or(false);
        let refresh = if sleeping { "HEAD가 깨어나면 갱신됩니다." } else { "연결 복구 후 갱신됩니다." };
        Ok(json!({"title":"dashboard","color":if sleeping { 5_797_493 } else { 15_844_367 },
            "description":if sleeping { "HEAD 절전 대기" } else { "HEAD 연결 확인 중" },
            "fields":[
                {"name":"HEAD","value":if sleeping { "⚪ 메시지를 받으면 HEAD 복구를 시작합니다." }
                    else { "🟡 최근 상태를 받지 못했습니다. 연결을 확인하고 있습니다." },"inline":false},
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
    // A move preserves open menus, but a deleted board starts a new binding.
    #[serde(skip_serializing_if = "Option::is_none")]
    binding: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    retired: Option<String>,
    #[serde(default)]
    creating_channel: bool,
    pending: Option<Pending>,
}

#[derive(Deserialize, Serialize)]
struct Pending { nonce: String, fingerprint: String }

fn metadata() -> EffectError { broken("Discord dashboard receipt is unavailable") }

fn embed_fingerprint(embed: &Value) -> String {
    let fields: Vec<_> = embed["fields"].as_array().into_iter().flatten()
        .map(|field| json!([field["name"], field["value"], field["inline"] == true])).collect();
    hash(&json!([embed["title"], embed["description"], embed["color"], fields, embed["image"], embed["thumbnail"]]))
}

// Keep one message. Native embed titles are larger than field labels, including
// on mobile clients that do not render Markdown headings inside an embed.
fn sections(card: &Value) -> Vec<Value> {
    let Some(fields) = card["fields"].as_array().filter(|items| matches!(items.len(), 5 | 6)
        && items[0]["name"] == "HEAD" && items[1]["name"].as_str().is_some_and(|name| name.starts_with("레인 (")))
    else { return vec![card.clone()] };
    let footer = card["description"].as_str().unwrap_or_default();
    let mut size = utf16(footer);
    let mut result = Vec::with_capacity(fields.len());
    let attention = (fields.len() == 6).then_some(0xF1C40F);
    let colors = [0x5865F2, 0x5297EF].into_iter().chain(attention).chain([0x21AD92, 0x9983E6, 0x9983E6]);
    for (field, color) in fields.iter().zip(colors) {
        let title = if result.is_empty() { HEAD_TITLE } else { field["name"].as_str().unwrap_or_default() };
        size += utf16(title) + utf16(field["value"].as_str().unwrap_or_default());
        result.push(json!({"title":title, "description":field["value"], "color":color}));
    }
    if size > 6000 || utf16(footer) > 2048 { return vec![card.clone()]; }
    // Put actionable cards ahead of engine and lane statistics on mobile.
    if fields.len() == 6 { result[..3].rotate_right(1); }
    if !footer.is_empty() { result[fields.len() - 1]["footer"] = json!({"text":footer}); }
    result
}

fn fingerprint(cards: &[Value]) -> String {
    // Pending publication receipts from the previous single-embed board
    // must still reconcile before the existing message is updated in place.
    if let [card] = cards { return embed_fingerprint(card); }
    hash(&Value::Array(cards.iter().map(|card| json!([embed_fingerprint(card), card["footer"]["text"]])).collect()))
}

fn same_controls(actual: &Value, expected: &Value) -> bool {
    // Discord assigns numeric component IDs and can materialize defaults.
    let buttons = |rows: &Value| {
        let [row] = rows.as_array()?.as_slice() else { return None };
        if row["type"] != 1 { return None; }
        Some(row["components"].as_array()?.iter().map(|button| json!([
            button["type"], button["custom_id"], button["style"], button["label"], button["disabled"] == true
        ])).collect::<Vec<_>>())
    };
    buttons(actual) == buttons(expected)
}

fn permissions(guild: &str, account: &str, owner: &str) -> [Value; 3] {
    let view = Permissions::VIEW_CHANNEL;
    let access = (view | Permissions::SEND_MESSAGES | Permissions::READ_MESSAGE_HISTORY | Permissions::EMBED_LINKS).bits().to_string();
    [
        json!({"id":guild,"type":0,"allow":"0","deny":view.bits().to_string()}),
        json!({"id":account,"type":1,"allow":access,"deny":"0"}),
        json!({"id":owner,"type":1,"allow":access,"deny":"0"}),
    ]
}

fn private(channel: &Value, expected: &[Value]) -> bool {
    let Some(actual) = channel["permission_overwrites"].as_array() else { return false };
    actual.len() == expected.len() && expected.iter().all(|entry| actual.contains(entry))
}

fn board<'a>(message: &'a Value, account: &str, guild: &str, channel: &str) -> Option<&'a [Value]> {
    let cards = message["embeds"].as_array()?;
    (message["id"].as_str().is_some_and(snowflake) && message["channel_id"] == channel
        && (message["guild_id"].is_null() || message["guild_id"] == guild)
        && message["author"]["id"] == account && message["author"]["bot"] == true
        && message["webhook_id"].is_null() && message["content"] == ""
        && (cards.len() == 1 && cards[0]["title"] == "dashboard"
            || cards.len() == 5 && cards[0]["title"] == HEAD_TITLE
            || cards.len() == 6 && cards[1]["title"] == HEAD_TITLE))
        .then_some(cards.as_slice())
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
                _ = self.dashboard.1.notified() => interval.reset(),
            }
            for guild in &guilds {
                if cancel.is_cancelled() { return; }
                let result = match self.dashboard.snapshot(&self.ctx, guild) {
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

    async fn commit_board(
        &self, key: &str, saved: &mut Publication, message: &Value,
    ) -> Effect<()> {
        let _guard = self.dashboard.2.write().await;
        let id = message["id"].as_str().filter(|id| snowflake(id)).ok_or_else(metadata)?;
        if let Some(previous) = saved.message.replace(id.to_owned()) {
            if previous == id || saved.retired.is_some() { return Err(metadata()); }
            saved.binding.get_or_insert_with(|| previous.clone());
            saved.retired = Some(previous);
        }
        saved.pending = None;
        self.save_dashboard(key, saved)
    }

    async fn retire_board(
        &self, key: &str, saved: &mut Publication, guild: &str, account: &str, cancel: &CancellationToken,
    ) -> Effect<()> {
        let Some(old) = &saved.retired else { return Ok(()) };
        let channel = saved.channel.as_deref().ok_or_else(metadata)?;
        if !snowflake(old) || saved.message.as_ref() == Some(old) { return Err(metadata()); }
        let channel_id = discord_id(channel)?;
        let message_id = discord_id(old)?;
        // If a DELETE receipt was lost, first check that this exact board
        // still exists. Never remove other messages from the channel.
        if let Lookup::Found(previous) = self.rest.lookup::<Value>(self.rest.sdk.message(channel_id, message_id)).await? {
            if previous["id"] != *old || board(&previous, account, guild, channel).is_none() {
                return Err(broken("Discord dashboard retirement could not verify the previous board"));
            }
            self.dashboard_active(cancel)?;
            self.rest.trigger(self.rest.sdk.delete_message(channel_id, message_id)).await?;
        }
        saved.retired = None;
        self.save_dashboard(key, saved)
    }

    async fn dashboard_channel(
        &self, guild: &str, account: &str, key: &str, saved: &mut Publication, cancel: &CancellationToken,
    ) -> Effect<String> {
        let marker = format!("omp-superagent dashboard · bot {account}");
        let overwrites = permissions(guild, account, &self.config.owner_id);
        let mut channel = if let Some(id) = saved.channel.as_deref() {
            if !snowflake(id) { return Err(metadata()); }
            match self.rest.lookup::<Value>(self.rest.sdk.channel(discord_id(id)?)).await? {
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
            let guild_id = discord_id(guild)?;
            let channels: Vec<Value> = self.rest.model(self.rest.sdk.guild_channels(guild_id)).await?;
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
                let request = RequestBuilder::new(&Route::CreateChannel { guild_id: guild_id.get() });
                channel = match self.rest.response(request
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
            let request = RequestBuilder::new(&Route::UpdateChannel { channel_id: discord_id::<ChannelMarker>(&id)?.get() });
            channel = self.rest.response(request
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
        let channel_id = discord_id(&channel)?;
        // last_message_id can refer to a deleted message. Read the newest
        // visible one, normally the board itself.
        let newest = async || -> Effect<Option<Value>> {
            let messages: Vec<Value> = self.rest.model(self.rest.sdk.channel_messages(channel_id).limit(1)).await?;
            Ok(messages.into_iter().next())
        };
        let newer_than = |latest: Option<Value>, id: &str| latest.is_some_and(|message|
            message["channel_id"] == channel && message["id"].as_str().and_then(|s| s.parse::<u64>().ok()) > id.parse::<u64>().ok());
        let mut move_to_end = false;
        let mut message = if let Some(id) = saved.message.as_deref() && saved.pending.is_none() {
            if !snowflake(id) { return Err(metadata()); }
            let lookup = match newest().await? {
                Some(message) if message["id"] == id => Lookup::Found(message),
                other => {
                    move_to_end = newer_than(other, id);
                    self.rest.lookup::<Value>(self.rest.sdk.message(channel_id, discord_id(id)?)).await?
                }
            };
            match lookup {
                Lookup::Found(message) if message["id"] == id => Some(message),
                Lookup::Found(_) => return Err(broken("Discord dashboard message identity changed")),
                Lookup::Missing => {
                    saved.message = None;
                    saved.binding = None;
                    // A failed retirement still owns its cleanup receipt. It
                    // must never become the current board again via history.
                    self.save_dashboard(&key, &saved)?;
                    None
                }
            }
        } else { None };
        if message.is_none() {
            self.dashboard_active(cancel)?;
            let history: Vec<Value> = self.rest.model(self.rest.sdk.channel_messages(channel_id).limit(100)).await?;
            let complete = history.len() < 100;
            let mut candidates = history.into_iter().filter(|message| {
                saved.message.as_ref().is_none_or(|old| message["id"] != *old)
                && saved.retired.as_ref().is_none_or(|old| message["id"] != *old)
                && board(message, account, guild, &channel).is_some_and(|embed| saved.pending.as_ref()
                    .is_none_or(|pending| message["nonce"] == pending.nonce || fingerprint(embed) == pending.fingerprint))
            });
            message = candidates.next();
            if candidates.next().is_some() { return Err(broken("Discord dashboard message ownership is ambiguous")); }
            if let Some(message) = &message {
                self.commit_board(&key, &mut saved, message).await?;
                // commit_board waits for replies using the previous board.
                // Their receipts may be newer than the recovery snapshot.
                move_to_end = newer_than(newest().await?, saved.message.as_deref().ok_or_else(metadata)?);
            } else if let Some(id) = saved.message.as_deref() {
                // An unconfirmed move must not freeze the last verified board.
                // Keep the pending receipt intact and only edit the known ID.
                if !snowflake(id) { return Err(metadata()); }
                let Lookup::Found(current) = self.rest.lookup::<Value>(self.rest.sdk.message(channel_id, discord_id(id)?)).await?
                else { return Err(broken("Discord dashboard move is awaiting reconciliation")) };
                if current["id"] != id { return Err(broken("Discord dashboard message identity changed")); }
                message = Some(current);
            } else if saved.pending.is_some() || !complete {
                return Err(broken("Discord dashboard message creation is awaiting reconciliation"));
            }
        }
        let engine = self.ctx.get_meta("head:engine").map_err(|_| metadata())?.unwrap_or_else(|| "omp".into());
        let cards = sections(card);
        let expected = fingerprint(&cards);
        let payload = json!({"content":"","embeds":cards,"allowed_mentions":no_mentions(),
            "components":controls::components(&engine),"attachments":[]});
        let matches = |message: &Value| {
            board(message, account, guild, &channel).is_some_and(|current| fingerprint(current) == expected)
                && same_controls(&message["components"], &payload["components"])
                && message["attachments"].as_array().is_none_or(Vec::is_empty)
        };
        if let Some(message) = message {
            board(&message, account, guild, &channel)
                .ok_or_else(|| broken("Discord dashboard message is not owned by this bot"))?;
            let cleanup = self.retire_board(&key, &mut saved, guild, account, cancel).await;
            if cleanup.is_err() || saved.pending.is_some() || !move_to_end {
                if matches(&message) { return cleanup; }
                self.dashboard_active(cancel)?;
                let message_id = discord_id(saved.message.as_deref().ok_or_else(metadata)?)?;
                let receipt: Value = self.rest.response(self.rest.edit_message(channel_id, message_id).json(&payload)).await?;
                if !matches(&receipt) || receipt["id"] != message["id"]
                { return Err(broken("Discord dashboard edit receipt could not be verified")); }
                return cleanup;
            }
        }
        self.dashboard_active(cancel)?;
        let nonce = Uuid::new_v4().simple().to_string()[..24].to_owned();
        saved.pending = Some(Pending { nonce: nonce.clone(), fingerprint: expected.clone() });
        self.save_dashboard(&key, &saved)?;
        let mut payload = payload.clone();
        payload["nonce"] = json!(nonce);
        payload["enforce_nonce"] = json!(true);
        // Do not cancel this bounded POST or its receipt write during shutdown.
        let receipt: Value = match self.rest.response(self.rest.message(channel_id).json(&payload)).await {
            Ok(receipt) => receipt,
            Err(error) => {
                if error.certainty == "rejected" {
                    saved.pending = None;
                    self.save_dashboard(&key, &saved)?;
                }
                return Err(error);
            }
        };
        if !matches(&receipt) {
            return Err(broken("Discord dashboard creation receipt could not be verified"));
        }
        self.commit_board(&key, &mut saved, &receipt).await?;
        self.retire_board(&key, &mut saved, guild, account, cancel).await
    }
}

#[cfg(test)]
mod tests;
