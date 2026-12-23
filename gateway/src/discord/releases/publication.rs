use std::{collections::HashMap, sync::{Arc, Mutex, MutexGuard, PoisonError, atomic::Ordering}};

use serde::{Deserialize, Serialize};
use serde_json::json;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::{adapter::EffectError, release::Target};

use super::{PREFIX, UPDATE, release_notice};
use crate::discord::{
    Effect, State,
    model::{Channel, RemoteMessage, Route, snowflake},
    rest::{broken, discord_id, no_mentions},
};

pub(super) enum NoticeDelivery {
    Posted,
    Suppressed,
}

#[derive(Default)]
pub(super) struct Publications(Mutex<HashMap<String, CancellationToken>>);

struct Publishing<'a> {
    publications: &'a Publications,
    control: &'a str,
}

impl Drop for Publishing<'_> {
    fn drop(&mut self) {
        let pending = self.publications.current().remove(self.control);
        if let Some(pending) = pending { pending.cancel(); }
    }
}

impl Publications {
    fn current(&self) -> MutexGuard<'_, HashMap<String, CancellationToken>> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn begin<'a>(&'a self, control: &'a str) -> Effect<Publishing<'a>> {
        let mut current = self.current();
        if current.contains_key(control) {
            return Err(broken("Discord release control is already publishing"));
        }
        current.insert(control.to_owned(), CancellationToken::new());
        Ok(Publishing { publications: self, control })
    }

    pub(super) async fn wait(&self, control: &str) {
        let pending = self.current().get(control).cloned();
        if let Some(pending) = pending {
            // Completion only ends the wait. The click still needs the durable offer.
            pending.cancelled().await;
        }
    }
}

#[derive(Deserialize, Serialize)]
pub(super) struct Offer {
    pub(super) release: Target,
    pub(super) application: String,
    pub(super) route: Route,
    pub(super) message_id: String,
    pub(super) control: String,
}

pub(super) fn offer_key(control: &str) -> String {
    format!("discord:release:offer:{control}")
}

pub(super) fn has_control(message: &RemoteMessage, id: &str) -> bool {
    message.components.iter().flat_map(|row| &row.components)
        .any(|component| component.custom_id.as_deref() == Some(id))
}

fn metadata() -> EffectError {
    broken("Discord release notification receipt is unavailable")
}

impl State {
    /// Only the bounded POST and its durable receipt survive caller cancellation,
    /// not the poller, GitHub checks or interaction handlers.
    async fn track_release_post<T: Send + 'static>(
        self: &Arc<Self>, post: impl Future<Output = Effect<T>> + Send + 'static,
    ) -> Effect<T> {
        if self.stopping.load(Ordering::Acquire) {
            return Err(broken("Discord transport is stopping"));
        }
        let state = Arc::clone(self);
        self.releases.posts.spawn(async move {
            if state.stopping.load(Ordering::Acquire) {
                return Err(broken("Discord transport is stopping"));
            }
            post.await
        }).await.map_err(|_| broken("Discord release POST task did not settle"))?
    }

    pub(in crate::discord) async fn notify_release(self: &Arc<Self>, release: Target) -> Effect<()> {
        let notice = format!("discord:release:notice:{}", release.version);
        let key = notice.clone();
        if self.ctx.discord_release_db(move |store| store.discord_release_meta(&key))
            .await.map_err(|_| metadata())?.is_some() { return Ok(()); }
        let state = Arc::clone(self);
        let channel: Channel = self.track_release_post(async move {
            let owner = discord_id(&state.config.owner_id)?;
            state.rest.model(state.rest.sdk.create_private_channel(owner)).await
        }).await?;
        let route = self.release_dm(&channel).ok_or_else(|| broken("Discord did not verify the owner's DM"))?;
        self.remember_channel(channel).await;
        self.send_release_notice(release, route, notice).await.map(|_| ())
    }

    pub(super) async fn send_release_notice(self: &Arc<Self>, release: Target, route: Route, notice: String) -> Effect<NoticeDelivery> {
        let identity = self.identity.get().cloned().ok_or_else(|| broken("Discord bot has not authenticated"))?;
        let attempt = Uuid::new_v4().simple().to_string();
        let control = format!("{PREFIX}{}:{attempt}", release.version);
        let opt_in = self.config.release_updates;
        let channel = discord_id(&route.channel_id)?;
        let mut payload = json!({"content": release_notice(&release, opt_in), "allowed_mentions": no_mentions()});
        if opt_in {
            payload["components"] = json!([{"type":1,"components":[{
                "type":3, "custom_id":control, "placeholder":"Superagent update", "min_values":1,"max_values":1,
                "options":[{"label":format!("Update Superagent to v{}", release.version),"value":UPDATE}]
            }]}]);
        }
        let state = Arc::clone(self);
        self.track_release_post(async move {
            // Once this task starts, its claim and POST are one owned attempt.
            // Caller cancellation must not leave an unsent terminal claim.
            let claim = (notice.clone(), attempt.clone());
            if !state.ctx.discord_release_db(move |store| store.claim_discord_release_notice(&claim.0, &claim.1))
                .await.map_err(|_| metadata())?
            {
                return Ok(NoticeDelivery::Suppressed);
            }
            let _publishing = if opt_in { Some(state.releases.publications.begin(&control)?) } else { None };
            let remote: RemoteMessage = state.rest.response(state.rest.message(channel).json(&payload)).await?;
            if !remote.belongs(&route) || !remote.author.bot || !snowflake(&remote.id) || remote.guild_id.is_some() {
                return Err(broken("Discord release notification has no verified DM receipt"));
            }
            if opt_in {
                if !has_control(&remote, &control) {
                    return Err(broken("Discord release message did not confirm its update control"));
                }
                let key = offer_key(&control);
                let offer = Offer {
                    release, application: identity.application, route, message_id: remote.id, control: control.clone(),
                };
                let encoded = serde_json::to_string(&offer).map_err(|_| metadata())?;
                state.ctx.discord_release_db(move |store| store.publish_discord_release_offer(&key, &encoded))
                    .await.map_err(|_| metadata())?;
            }
            Ok(NoticeDelivery::Posted)
        }).await
    }

    pub(super) fn release_dm(&self, channel: &Channel) -> Option<Route> {
        if channel.guild_id.is_some() || channel.recipients.iter().any(|user| user.bot) {
            return None;
        }
        self.route_for(channel).ok()
    }
}
