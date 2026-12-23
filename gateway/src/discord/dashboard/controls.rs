use std::sync::atomic::Ordering;

use serde::Deserialize;
use serde_json::{Value, json};
use tokio::time::{Instant, timeout_at};

use super::{NAME, Publication, board, metadata, permissions, private, same_controls};
use crate::discord::{
    Effect, State,
    model::{Channel, Interaction, Route, read, snowflake, snowflake_time},
    releases::interaction_deadline,
    rest::{Lookup, Rest, broken, discord_id},
};

pub(in crate::discord) const PREFIX: &str = "sa:dashboard:";

fn destination(engine: &str) -> (&'static str, &'static str) {
    if engine == "agy" { ("omp", "OMP로 전환") } else { ("agy", "AGY로 전환") }
}

pub(super) fn components(engine: &str) -> Value {
    let (target, label) = destination(engine);
    json!([{"type":1,"components":[
        {"type":2,"style":1,"custom_id":format!("{PREFIX}refresh"),"label":"새로고침"},
        {"type":2,"style":2,"custom_id":format!("{PREFIX}{target}"),"label":label},
        {"type":2,"style":2,"custom_id":format!("{PREFIX}model"),"label":"모델 변경"},
        {"type":2,"style":2,"custom_id":format!("{PREFIX}effort"),"label":"추론 변경"}
    ]}])
}

fn has_button(message: &Value, id: &Value) -> bool {
    let Some([row]) = message["components"].as_array().map(Vec::as_slice) else { return false };
    row["type"] == 1 && row["components"].as_array().is_some_and(|buttons| buttons.iter().any(|button| {
        button["type"] == 2 && button["custom_id"] == *id && button["disabled"] != true
    }))
}

impl Route {
    pub(in crate::discord) fn dashboard_message(&self) -> Option<&str> {
        self.topic_id.as_deref()?.strip_prefix("dashboard:")
    }
}

impl State {
    pub(in crate::discord) fn saved_dashboard(
        &self, guild: Option<&str>, channel: &str,
    ) -> Effect<Option<Route>> {
        Ok(self.dashboard_publication(guild, channel)?.map(|(route, _)| route))
    }

    // Open menus keep their logical route across a move. Only the current
    // physical message can admit a new dashboard button interaction.
    fn dashboard_publication(
        &self, guild: Option<&str>, channel: &str,
    ) -> Effect<Option<(Route, String)>> {
        let Some(guild) = guild.filter(|id| self.allowed_guild(Some(id))) else { return Ok(None) };
        if !snowflake(channel) || self.ctx.group_room(Some(guild), channel).is_some() {
            return Ok(None);
        }
        let Some(identity) = self.identity.get() else { return Ok(None) };
        let key = format!("discord:dashboard:{}:{guild}", identity.account);
        let Some(text) = self.ctx.get_meta(&key).map_err(|_| metadata())? else { return Ok(None) };
        let saved: Publication = serde_json::from_str(&text).map_err(|_| metadata())?;
        let Some(message) = saved.message.filter(|id| snowflake(id)) else { return Ok(None) };
        if saved.channel.as_deref() != Some(channel) { return Ok(None); }
        let binding = saved.binding.as_ref().unwrap_or(&message);
        if !snowflake(binding) { return Err(metadata()); }
        Ok(Some((Route {
            platform: "discord".into(), account_id: identity.account.clone(),
            authority_id: self.config.owner_id.clone(), guild_id: Some(guild.into()),
            channel_id: channel.into(), thread_id: None, topic_id: Some(format!("dashboard:{binding}")),
        }, message)))
    }

    // A verified route can outlive a move, but its physical reply target cannot.
    // Keep the read guard through lookup and, for replies, through delivery.
    pub(in crate::discord) async fn live_dashboard(
        &self, route: &Route,
    ) -> Effect<Option<(Channel, Value, tokio::sync::RwLockReadGuard<'_, ()>)>> {
        let Some(guild) = route.guild_id.as_deref() else { return Ok(None) };
        let channel = &route.channel_id;
        let account = &route.account_id;
        let current = || self.dashboard_publication(Some(guild), channel);
        let guard = self.dashboard.2.read().await;
        let Some((saved, id)) = current()? else { return Ok(None) };
        if saved != *route { return Ok(None); }
        let channel_id = discord_id(channel)?;
        let Lookup::Found(live) = self.rest.lookup::<Value>(self.rest.sdk.channel(channel_id)).await?
        else { return Ok(None) };
        if live["id"] != *channel || live["type"] != 0 || live["guild_id"] != guild || live["name"] != NAME
            || live["topic"] != format!("omp-superagent dashboard · bot {account}")
            || !private(&live, &permissions(guild, account, &self.config.owner_id))
        { return Ok(None); }
        let Lookup::Found(message) = self.rest.lookup::<Value>(self.rest.sdk.message(channel_id, discord_id(&id)?)).await?
        else { return Ok(None) };
        if message["id"] != id || board(&message, account, guild, channel).is_none() || current()? != Some((saved, id)) {
            return Ok(None);
        }
        Ok(Some((read(&live)?, message, guard)))
    }

    pub(in crate::discord) async fn dashboard_interaction(
        &self, raw: &Value, action: &str, ready: bool, fresh: bool,
    ) -> Effect<()> {
        let Ok(interaction) = Interaction::deserialize(raw) else { return Ok(()) };
        if !fresh || self.stopping.load(Ordering::Acquire)
            || !Rest::valid_receipt(&interaction) || interaction.kind != 3
            || raw["data"]["component_type"] != 2 || !raw["data"]["values"].is_null()
            || interaction.user().is_none_or(|user| user.bot || user.id != self.config.owner_id)
            || interaction.user.as_ref().is_some_and(|user| user.bot || user.id != self.config.owner_id)
        { return Ok(()); }
        let command = match action {
            "refresh" => None,
            "agy" => Some(("/head agy", "AGY 전환을 요청했습니다.")),
            "omp" => Some(("/head omp", "OMP 전환을 요청했습니다.")),
            "model" => Some(("/model", "모델 선택 메뉴를 요청했습니다.")),
            "effort" => Some(("/effort", "추론 수준 선택 메뉴를 요청했습니다.")),
            _ => return Ok(()),
        };
        let Some(deadline) = interaction_deadline(&interaction) else { return Ok(()) };
        let Some(identity) = self.identity.get().filter(|id| id.application == interaction.application_id) else { return Ok(()) };
        let account = &identity.account;
        let Some(guild) = interaction.guild_id.as_deref().filter(|id| self.allowed_guild(Some(id))) else { return Ok(()) };
        let Some(channel) = interaction.channel_id().filter(|id| snowflake(id)) else { return Ok(()) };
        let Some(source) = interaction.message.as_ref() else { return Ok(()) };
        let control = &raw["data"]["custom_id"];
        if self.ctx.group_room(Some(guild), channel).is_some()
            || raw["channel"].get("type").is_some_and(|kind| *kind != 0)
            || raw["channel"].get("guild_id").is_some_and(|id| id != guild)
            || source.channel_id != channel || source.guild_id.as_deref().is_some_and(|id| id != guild)
            || source.author.id != *account || !source.author.bot || !snowflake(&source.id)
            || !raw["message"]["webhook_id"].is_null() || !has_button(&raw["message"], control)
        { return Ok(()); }

        let current_target = || -> Effect<bool> {
            if matches!(action, "agy" | "omp") {
                let engine = self.ctx.get_meta("head:engine").map_err(|_| metadata())?;
                return Ok(action == destination(engine.as_deref().unwrap_or("omp")).0);
            }
            Ok(true)
        };
        let stale = "대시보드가 변경되었습니다. 최신 메시지에서 다시 선택해 주세요.";
        if !ready {
            return self.rest.ephemeral(&interaction, "아직 연결 중입니다. 잠시 후 다시 시도해 주세요.").await;
        }
        let Some((route, _)) = self.dashboard_publication(Some(guild), channel)?
            .filter(|(_, id)| *id == source.id)
        else { return self.rest.ephemeral(&interaction, stale).await };
        if !current_target()? { return self.rest.ephemeral(&interaction, stale).await; }
        if Instant::now() >= deadline { return Ok(()); }
        // Acknowledge only the click. Admission still requires a live private board.
        timeout_at(deadline, self.rest.callback(&interaction, json!({"type":5,"data":{"flags":64}})))
            .await.map_err(|_| broken("Discord dashboard callback deadline elapsed"))??;
        let outcome: Effect<&str> = async {
            let Some((live, message, _guard)) = self.live_dashboard(&route).await? else { return Ok(stale) };
            if message["id"] != source.id || !same_controls(&message["components"], &raw["message"]["components"]) || !current_target()?
            { return Ok(stale); }
            let Some((text, notice)) = command else {
                self.admit_event(json!({"kind":"dashboard-refresh","interactionId":interaction.id}), false)?;
                return Ok("대시보드 새로고침을 요청했습니다.");
            };
            self.admit_command(&interaction, &live, &route, text, snowflake_time(&interaction.id).ok_or_else(metadata)?, false).await?;
            Ok(notice)
        }.await;
        let notice = outcome.as_ref().copied().unwrap_or("요청 접수 여부를 확인하지 못했습니다. 대시보드를 확인해 주세요.");
        self.rest.finish_ephemeral(&interaction, notice).await?;
        outcome.map(|_| ())
    }
}
