use rusqlite::Connection;
use serde::Deserialize;
use serde_json::{Value, json};
use twilight_model::id::{Id, marker::UserMarker};

use crate::store::{self, discord_peers::{Decision, PeerRequest, allowed_at}};

use super::{
    Effect, State,
    model::{Interaction, Message, Route, User, snowflake, snowflake_time},
    responses::Callback,
    rest::{broken, discord_id, no_mentions},
};

pub(super) const PREFIX: &str = "sa-peer:";
const CARD_AGE_MS: u64 = 15 * 60 * 1000;
const DISCORD_CLOCK_SKEW_MS: u64 = 30_000;

fn scope(account: &str, owner: &str, guild: &str, channel: &str) -> String {
    format!("{account}:{owner}:{guild}:{channel}")
}

fn route_scope(route: &Route) -> Option<String> {
    Some(scope(&route.account_id, &route.authority_id, route.guild_id.as_deref()?, route.destination()))
}

fn bot_id(text: &str) -> Option<(&str, Id<UserMarker>)> {
    let text = store::js_trim(text);
    let id = text.strip_prefix("<@").and_then(|mention| mention.strip_suffix('>'))
        .map(|id| id.strip_prefix('!').unwrap_or(id)).unwrap_or(text);
    Some((id, discord_id(id).ok()?))
}

/// The peer grant and the admission receipt share the same SQLite transaction.
pub(crate) fn peer_admission(db: &Connection, input: &Value) -> anyhow::Result<bool> {
    let route = Route::deserialize(&input["route"])?;
    let Some(scope) = route_scope(&route).filter(|_| route.platform == "discord") else { return Ok(false) };
    let Some(bot) = input["discordPeerBotId"].as_str()
        .filter(|bot| snowflake(bot) && *bot != route.account_id && *bot != route.authority_id) else { return Ok(false) };
    let Some(created) = input["messageId"].as_str().and_then(snowflake_time) else { return Ok(false) };
    allowed_at(db, &scope, bot, created)
}

impl State {
    pub(super) fn peer_allowed(&self, guild: &str, destination: &str, bot: &str, message_id: &str) -> Effect<bool> {
        let Some(identity) = self.identity.get().filter(|identity| identity.account != bot) else { return Ok(false) };
        let Some(created_at) = snowflake_time(message_id) else { return Ok(false) };
        let scope = scope(&identity.account, &self.config.owner_id, guild, destination);
        self.ctx.discord_peers().allowed(&scope, bot, created_at)
            .map_err(|_| broken("Discord peer grant could not be read"))
    }

    pub(super) fn authorized_peer(&self, message: &Message, route: &Route) -> Effect<bool> {
        if !message.author.bot || message.webhook_id.is_some() || !matches!(message.kind, 0 | 19)
            || !message.matches(route) || self.group_route(route) {
            return Ok(false);
        }
        let Some(guild) = route.guild_id.as_deref() else { return Ok(false) };
        self.peer_allowed(guild, route.destination(), &message.author.id, &message.id)
    }

    pub(super) async fn peer_command(&self, interaction: &Interaction, route: &Route, argument: &str) -> Effect<()> {
        let Some(scope) = route_scope(route) else {
            return self.rest.ephemeral(interaction, "Use /collab in the Discord channel or thread where the bot will collaborate.").await;
        };
        let argument = store::js_trim(argument);
        let (allow, input) = argument.split_once(store::js_whitespace)
            .filter(|(verb, _)| *verb == "remove")
            .map_or((true, argument), |(_, input)| (false, input));
        let Some((bot, user_id)) = bot_id(input).filter(|(id, _)| *id != route.account_id && *id != route.authority_id) else {
            return self.rest.ephemeral(interaction, "Enter another bot’s Discord mention or user ID in /collab text. To revoke access, enter `remove BOT_ID`.").await;
        };
        if allow && !self.rest.model::<User>(self.rest.sdk.user(user_id)).await
            .is_ok_and(|user| user.bot && user.id == bot) {
            return self.rest.ephemeral(interaction, "Could not verify that ID as a Discord bot. Check the bot’s user ID and try /collab again.").await;
        }
        let id = interaction.id.parse::<u64>().map_err(|_| broken("Invalid Discord collaboration request ID"))?;
        self.ctx.discord_peers().open(id, &PeerRequest { scope, bot: bot.to_owned(), allow })
            .map_err(|_| broken("Discord collaboration request could not be saved"))?;
        let destination = route.destination();
        let (verb, treatment, label, style) = if allow {
            ("Allow", "It can send ordinary work requests here under the existing tool approval rules.", "Allow", 1)
        } else {
            ("Remove collaboration access for", "New messages from this bot will no longer be accepted here.", "Remove", 4)
        };
        self.rest.callback(interaction, json!({
            "type": 4, "data": {
                "flags": 64, "allowed_mentions": no_mentions(),
                "content": format!("{verb} <@{bot}> (`{bot}`) in <#{destination}> only? {treatment}"),
                "components": [{"type":1,"components":[
                    {"type":2,"style":style,"label":label,"custom_id":format!("{PREFIX}{id}:confirm")},
                    {"type":2,"style":2,"label":"Cancel","custom_id":format!("{PREFIX}{id}:cancel")}
                ]}]
            }
        })).await
    }

    pub(super) async fn peer_interaction(&self, interaction: &Interaction, callback: &Callback) -> Effect<()> {
        let deny = |message| self.rest.ephemeral(interaction, message);
        if interaction.user().is_none_or(|user| user.bot || user.id != self.config.owner_id) {
            return deny("Only the configured owner can decide whether this bot collaborates.").await;
        }
        let Some((request_id, action)) = callback.custom_id.strip_prefix(PREFIX).and_then(|text| text.split_once(':')) else {
            return Ok(());
        };
        let Some(id) = request_id.parse::<u64>().ok().filter(|_| snowflake(request_id)) else { return Ok(()) };
        if interaction.kind != 3 || callback.component_type != Some(2) || !matches!(action, "confirm" | "cancel") {
            return Ok(());
        }
        let now = u64::try_from(store::now().map_err(|_| broken("Discord collaboration clock is unavailable"))?)
            .map_err(|_| broken("Discord collaboration clock is invalid"))?;
        let latest = now.saturating_add(DISCORD_CLOCK_SKEW_MS);
        let Some(created_at) = snowflake_time(request_id)
            .filter(|created| (now.saturating_sub(CARD_AGE_MS)..=latest).contains(created))
        else { return deny("This card expired. Run /collab again in this conversation.").await };
        let Some(answered_at) = snowflake_time(&interaction.id).filter(|answered| (created_at..=latest).contains(answered)) else {
            return deny("This collaboration response could not be verified.").await;
        };
        let Some(channel_id) = interaction.channel_id().filter(|id| snowflake(id)) else { return Ok(()) };
        let channel = self.channel_by_id(channel_id, false).await?.sendable()?;
        let route = self.route_for(&channel)?;
        let Some(scope) = route_scope(&route) else { return Ok(()) };
        let Some(card) = interaction.message.as_ref().filter(|card| card.belongs(&route)) else { return Ok(()) };
        let original = card.interaction_metadata.as_ref().is_some_and(|origin|
            origin.id == request_id && origin.kind == 2 && origin.user.id == self.config.owner_id
                && !origin.user.bot && origin.original_response_message_id.is_none());
        if route.guild_id != interaction.guild_id || self.group_route(&route)
            || !snowflake(&card.id) || card.flags & 64 == 0 || !original
            || !card.components.iter().flat_map(|row| &row.components)
                .any(|component| component.custom_id.as_deref() == Some(callback.custom_id.as_str())) {
            return deny("This card does not match the original Discord conversation.").await;
        }
        let peers = self.ctx.discord_peers();
        let Some(request) = peers.request(id).map_err(|_| broken("Discord collaboration request could not be read"))?
            .filter(|request| request.scope == scope)
        else { return deny("This card does not match the original Discord conversation.").await };
        let result = peers.decide(id, &request, (action == "confirm").then_some(answered_at))
            .map_err(|_| broken("Discord collaboration decision could not be recorded"))?;
        let bot = &request.bot;
        let text = match result {
            Decision::Allowed => format!("Allowed <@{bot}> (`{bot}`) to collaborate here."),
            Decision::Removed => format!("Removed collaboration access for <@{bot}> (`{bot}`) here."),
            Decision::Cancelled => format!("No collaboration access was changed for <@{bot}> (`{bot}`)."),
            Decision::Stale => return deny("This card was already handled or superseded.").await,
        };
        self.rest.callback(interaction, json!({
            "type":7, "data": {"content":text,"allowed_mentions":no_mentions(),"components":[]}
        })).await
    }
}
