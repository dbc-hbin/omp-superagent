use serde::Deserialize;
use serde_json::Value;
use time::{OffsetDateTime, format_description::well_known::Rfc3339};
use twilight_http::routing::Route as HttpRoute;
use twilight_model::id::marker::{ChannelMarker, MessageMarker};

use crate::discord::{
    Effect, EffectError, State,
    model::{Channel, Message, Route, snowflake, snowflake_before},
    rest::{broken, discord_id},
};

use super::{Addressing, written_repair};

const PAGE_SIZE: u16 = 100;

impl State {
    pub(in crate::discord) async fn fetch_after(
        &self,
        route: &Route,
        cursor: &str,
        before_us: Option<i64>,
        include_extended_discord: bool,
    ) -> Effect<Value> {
        let lower = cursor.parse::<u64>().ok().filter(|_| snowflake(cursor)).ok_or_else(|| {
            EffectError::rejected("Catchup requires a stored Discord message snowflake")
        })?;
        let route = route.physical();
        self.assert_route(&route)?;
        if self.group_route(&route) {
            return Err(EffectError::rejected("Discord group rooms do not allow history recovery"));
        }
        let upper = before_us.map(|time| {
            snowflake_before(time).ok_or_else(|| broken("Discord history gap time is invalid"))
        }).transpose()?;
        if upper.is_some_and(|end| end <= lower) {
            return Ok(Value::Array(Vec::new()));
        }
        self.assert_live_intake_drained(&route)?;
        let channel_id = discord_id::<ChannelMarker>(route.destination())?.get();
        let cached = self.channels.read().await.get(route.destination()).cloned();
        let channel = match cached {
            Some(channel) => channel,
            None => {
                let Some(channel) = self.rest.history_lookup::<Channel>(HttpRoute::GetChannel { channel_id }).await?
                else { return Ok(Value::Null) };
                if channel.id != route.destination() {
                    return Err(broken("Discord history channel did not match its requested destination"));
                }
                self.remember_channel(channel.clone()).await;
                channel
            }
        };
        if self.route_for(&channel)? != route {
            return Err(EffectError::rejected("Discord destination identity changed"));
        }
        let channel = channel.sendable()?;
        // Discord makes `before` and `after` mutually exclusive. A bounded
        // read starts at the gap and walks backwards, then emits oldest first.
        let mut position = upper.unwrap_or(lower);
        let mut inputs = Vec::new();
        loop {
            let page: Option<Vec<Value>> = self.rest.history_lookup(HttpRoute::GetMessages {
                channel_id, limit: Some(PAGE_SIZE), around: None,
                before: upper.map(|_| position), after: upper.is_none().then_some(position),
            }).await?;
            let Some(page) = page else { return Ok(Value::Null) };
            let mut messages = Vec::with_capacity(page.len());
            for raw in page {
                let message = Message::deserialize(&raw)
                    .map_err(|_| broken("Discord history contained an invalid message"))?;
                let id = discord_id::<MessageMarker>(&message.id)
                    .map_err(|_| broken("Discord history contained an invalid message ID"))?.get();
                if !message.matches(&route) {
                    return Err(broken("Discord history destination did not match its request"));
                }
                if if upper.is_some() { id >= position } else { id <= position } {
                    return Err(broken("Discord history cursor did not advance"));
                }
                messages.push((id, message, written_repair(&raw)));
            }
            messages.sort_unstable_by_key(|(id, _, _)| *id);
            let count = messages.len();
            let next = if upper.is_some() { messages.first() } else { messages.last() };
            if let Some((next, _, _)) = next {
                position = *next;
            }
            for (id, message, repair) in messages {
                if (message.author.bot && !include_extended_discord) || (repair && !message.author.bot)
                    || id <= lower || before_us.is_some_and(|before| {
                    message.edited_timestamp.as_deref()
                        .and_then(|stamp| OffsetDateTime::parse(stamp, &Rfc3339).ok())
                        .is_some_and(|stamp| stamp.unix_timestamp_nanos() >= i128::from(before) * 1_000)
                }) {
                    continue;
                }
                if let Some(input) = self.with_context(&message, &route, &channel, Addressing(None, self.current_addressing(&route))).await?
                    && (include_extended_discord || input["discordNameAddressed"] != true)
                {
                    inputs.push((id, input));
                }
            }
            if count < usize::from(PAGE_SIZE) || position <= lower {
                break;
            }
        }
        self.assert_live_intake_drained(&route)?;
        inputs.sort_unstable_by_key(|(id, _)| *id);
        Ok(Value::Array(inputs.into_iter().map(|(_, input)| input).collect()))
    }
}
