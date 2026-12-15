use std::{sync::{Arc, atomic::Ordering}, time::{Duration, SystemTime, UNIX_EPOCH}};

use serde_json::{Value, json};
use tokio::time::{self, Instant};
use uuid::Uuid;

use crate::release::{COMMAND, version};

use super::{INSTALLED, PREFIX, UPDATE, publication::{Offer, has_control, offer_key}};
use crate::discord::{
    Effect, State,
    model::{Interaction, snowflake, snowflake_time},
    rest::{Rest, broken, no_mentions},
};

pub(in crate::discord) fn interaction_deadline(interaction: &Interaction) -> Option<Instant> {
    const WINDOW: Duration = Duration::from_secs(3);
    const CLOCK_SKEW: Duration = Duration::from_secs(5);
    let started = Instant::now();
    let sent = Duration::from_millis(snowflake_time(&interaction.id)?);
    let observed = SystemTime::now().duration_since(UNIX_EPOCH).ok()?;
    // Tolerate small clock skew but never grant more than the three-second
    // callback window on this process's monotonic clock.
    if sent.saturating_sub(observed) > CLOCK_SKEW {
        return None;
    }
    let remaining = (sent + WINDOW).checked_sub(observed)?;
    Some(started + remaining.min(WINDOW))
}

impl State {
    pub(in crate::discord) async fn release_interaction(
        self: &Arc<Self>, interaction: &Interaction, data: &Value, ready: bool, fresh: bool,
    ) -> Effect<()> {
        if !self.config.release_updates || !ready || !fresh
            || !Rest::valid_receipt(interaction) || interaction.kind != 3 || interaction.guild_id.is_some()
            || interaction.user().is_none_or(|user| user.bot || user.id != self.config.owner_id)
            || data["component_type"] != 3 || data["values"] != json!([UPDATE])
        {
            return Ok(());
        }
        let Some(deadline) = interaction_deadline(interaction) else { return Ok(()) };
        let Some(identity) = self.identity.get().filter(|id| id.application == interaction.application_id) else { return Ok(()) };
        let Some(control) = data["custom_id"].as_str() else { return Ok(()) };
        let Some((tag, nonce)) = control.strip_prefix(PREFIX).and_then(|rest| rest.split_once(':')) else { return Ok(()) };
        if nonce.len() != 32 || Uuid::parse_str(nonce).is_err()
            || !version(tag).zip(version(INSTALLED)).is_some_and(|(candidate, installed)| candidate > installed)
        {
            return Ok(());
        }
        let Some(channel) = interaction.channel_id().filter(|id| snowflake(id)) else { return Ok(()) };
        let Some(source) = interaction.message.as_ref().filter(|source| {
            source.channel_id == channel && source.guild_id.is_none() && source.author.id == identity.account
                && source.author.bot && snowflake(&source.id) && has_control(source, control)
        }) else { return Ok(()) };

        let key = offer_key(control);
        let saved = time::timeout_at(deadline, async {
            self.releases.publications.wait(control).await;
            self.ctx.discord_release_db(move |store| store.discord_release_meta(&key)).await
        }).await;
        let metadata = || broken("Discord release selection receipt is unavailable");
        let saved = match saved {
            Ok(Ok(Some(saved))) => saved,
            Ok(Err(_)) => return Err(metadata()),
            Ok(Ok(None)) | Err(_) => return Ok(()),
        };
        let offer: Offer = serde_json::from_str(&saved).map_err(|_| metadata())?;
        if offer.control != control || offer.release.version != tag || !offer.release.is_newer(INSTALLED)
            || offer.application != identity.application || offer.route.account_id != identity.account
            || offer.route.guild_id.is_some() || offer.route.thread_id.is_some() || offer.route.topic_id.is_some()
            || offer.route.channel_id != channel || self.assert_route(&offer.route).is_err()
            || source.id != offer.message_id || !source.belongs(&offer.route)
            || Instant::now() >= deadline || self.stopping.load(Ordering::Acquire)
        {
            return Ok(());
        }
        let input = json!({
            "id": format!("discord:{}:interaction:{}", offer.route.account_id, interaction.id),
            "route": offer.route, "messageId": null, "interactionId": interaction.id,
            "text": COMMAND, "receivedAt": snowflake_time(&interaction.id).ok_or_else(metadata)?,
            "attachments": [], "releaseUpdate": offer.release,
        });
        let state = Arc::clone(self);
        let accepted = self.ctx.admit_discord_release(format!("discord:release:selection:{control}"), input, deadline,
            move || !state.stopping.load(Ordering::Acquire))
            .await.map_err(|_| broken("Discord durable release admission could not be confirmed"))?;
        if !accepted {
            return Ok(());
        }

        // Admission is already durable. A missing, late or rejected callback
        // is a delivery problem, never permission to re-admit the action.
        let expired = || broken("Discord release was accepted but the callback deadline elapsed");
        if Instant::now() >= deadline {
            return Err(expired());
        }
        time::timeout_at(deadline, self.rest.callback(interaction, json!({"type":7,"data":{
            "content": format!("Superagent accepted the update request for v{tag}. Final status will be sent to this DM."),
            "components": [], "allowed_mentions": no_mentions(),
        }}))).await.map_err(|_| expired())?
    }
}
