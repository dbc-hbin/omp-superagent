use std::sync::Arc;

use serde::Deserialize;
use serde_json::{Value, json};

use crate::commands::{DISCORD, accepts_text};

use super::{
    Channel, Effect, Route, State,
    model::{Interaction, snowflake, snowflake_time},
};

#[derive(Deserialize)]
struct ChatCommand {
    name: String,
    #[serde(rename = "type")]
    kind: u8,
    #[serde(default)]
    options: Vec<OptionValue>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct OptionValue {
    name: String,
    #[serde(rename = "type")]
    kind: u8,
    value: String,
}

pub(crate) fn command(data: &Value) -> Option<String> {
    let command = ChatCommand::deserialize(data).ok()?;
    if command.kind != 1 {
        return None;
    }
    if command.name == "head" {
        return match command.options.as_slice() {
            [option] if option.kind == 3 && option.name == "engine"
                && matches!(option.value.as_str(), "omp" | "agy") => Some(format!("/head {}", option.value)),
            _ => None,
        };
    }
    let accepts_argument = accepts_text(DISCORD, &command.name)?;
    match command.options.as_slice() {
        [] => Some(format!("/{}", command.name)),
        [option] if command.name == "repair" && accepts_argument && option.kind == 3 && option.name == "text" => {
            Some(crate::commands::repair_invocation(&option.value))
        }
        [option] if accepts_argument && option.kind == 3 && option.name == "text" => {
            let text = crate::store::js_trim(&option.value);
            if text.is_empty() {
                Some(format!("/{}", command.name))
            } else {
                Some(format!("/{} {text}", command.name))
            }
        }
        _ => None,
    }
}

impl State {
    pub(super) async fn reconcile_command_menu(&self) -> Result<(), String> {
        let identity = self.identity.get().ok_or("Discord command identity is unavailable")?;
        let report = crate::operator::discord::reconcile_commands(
            crate::operator::discord::CommandRequest {
                apply: true,
                startup: true,
                allowed_guild_ids: self.config.allowed_guild_ids.iter().map(String::as_str).collect(),
            },
            &identity.application,
            self.rest.token(),
            |request| async { self.rest.response(request).await.ok() },
        ).await?;
        if report["status"] == "blocked" {
            return Err(report["note"].as_str().unwrap_or("Discord command registrations conflict").to_owned());
        }
        Ok(())
    }

    pub(super) async fn command_interaction(
        self: &Arc<Self>,
        interaction: &Interaction,
        ready: bool,
        fresh: bool,
    ) -> Effect<()> {
        let deny = |message| self.rest.ephemeral(interaction, message);
        if self.identity.get().is_none_or(|identity| identity.application != interaction.application_id) {
            return deny("This command does not belong to the connected Superagent application.")
                .await;
        }
        if interaction
            .user()
            .is_none_or(|user| user.id != self.config.owner_id || user.bot)
        {
            return deny("Only the configured owner can use Superagent commands.").await;
        }
        let Some(text) = interaction.data.as_ref().and_then(command) else {
            return deny("This Superagent command or its options are unsupported or stale; nothing was admitted.").await;
        };
        if text == "/update" {
            return self.release_check_command(interaction, ready, fresh).await;
        }
        if !ready {
            return deny("Superagent is not ready to accept commands; nothing was admitted.").await;
        }
        let Some(channel_id) = interaction.channel_id().filter(|id| snowflake(id)) else {
            return deny("This conversation is not authorized for Superagent commands.").await;
        };
        let Some(received_at) = snowflake_time(&interaction.id) else {
            return deny("This conversation is not authorized for Superagent commands.").await;
        };
        if !self.allowed_guild(interaction.guild_id.as_deref()) {
            return deny("This conversation is not authorized for Superagent commands.").await;
        }
        let channel = match self
            .channel_by_id(channel_id, false)
            .await
            .and_then(|channel| channel.sendable())
        {
            Ok(channel) => channel,
            Err(_) => {
                return deny(
                    "Superagent could not verify this conversation; nothing was admitted.",
                )
                .await;
            }
        };
        let Ok(route) = self.route_for(&channel) else {
            return deny("This conversation is not authorized for Superagent commands.").await;
        };
        if self.group_route(&route) {
            return Ok(());
        }
        if route.guild_id != interaction.guild_id {
            return deny("This conversation is not authorized for Superagent commands.").await;
        }
        if text == "/collab" || text.starts_with("/collab ") {
            return self.peer_command(interaction, &route, &text["/collab".len()..]).await;
        }
        let repair = crate::commands::repair_text(&text, "/repair").is_some();
        if repair && !(fresh && i64::try_from(received_at).is_ok_and(crate::commands::fresh_repair)) {
            return deny("This repair command expired; nothing was admitted.").await;
        }
        if self.admit_command(interaction, &channel, &route, &text, received_at, repair).await.is_err() {
            return deny("Superagent could not confirm acceptance. This command may already have been recorded; no automatic retry was made. Check this conversation and service status before taking further action.").await;
        }
        deny("Superagent accepted this command. Its result will be sent to this conversation.")
            .await
    }

    pub(super) async fn admit_command(
        &self, interaction: &Interaction, channel: &Channel, route: &Route, text: &str, received_at: u64, repair: bool,
    ) -> Effect<()> {
        let context = self.context_snapshot(route, Some(channel)).await;
        self.admit_event(json!({"kind": "message", "input": {
            "id": format!("discord:{}:interaction:{}", route.account_id, interaction.id),
            "route": route, "messageId": null, "interactionId": interaction.id, "text": text,
            "receivedAt": received_at, "attachments": [], "discordContext": context
        }}), repair)
    }
}
