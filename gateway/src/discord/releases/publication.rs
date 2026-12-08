use std::{collections::HashMap, sync::{Arc, Mutex, atomic::Ordering}, time::Duration};

use reqwest::Method;
use serde::{Deserialize, Serialize};
use serde_json::json;
use tokio::sync::watch;
use uuid::Uuid;

use crate::{adapter::EffectError, release::Target, store::now};

use super::{POLL_INTERVAL, PREFIX, UPDATE, release_notice};
use crate::discord::{
    Effect, State,
    model::{Channel, RemoteMessage, Route, snowflake},
    rest::{Rest, broken, no_mentions},
};

// One authenticated owner DM per instance. Opening it and posting to it are
// distinct Discord routes; only release traffic uses these cooldowns.
pub(in crate::discord) const DM_OPEN_COOLDOWN: &str = "discord:release:cooldown:dm-open";
pub(in crate::discord) const CARD_POST_COOLDOWN: &str = "discord:release:cooldown:card-post";

pub(super) enum NoticeDelivery {
    Posted,
    Suppressed,
    Deferred(Duration),
}

#[derive(Default)]
pub(super) struct Publications(Mutex<HashMap<String, watch::Receiver<()>>>);

struct Publishing<'a> {
    publications: &'a Publications,
    control: &'a str,
    _pending: watch::Sender<()>,
}

impl Drop for Publishing<'_> {
    fn drop(&mut self) {
        self.publications.0.lock().unwrap().remove(self.control);
    }
}

impl Publications {
    fn begin<'a>(&'a self, control: &'a str) -> Effect<Publishing<'a>> {
        let mut current = self.0.lock().unwrap();
        if current.contains_key(control) {
            return Err(broken("Discord release control is already publishing"));
        }
        let (pending, receiver) = watch::channel(());
        current.insert(control.to_owned(), receiver);
        Ok(Publishing { publications: self, control, _pending: pending })
    }

    pub(super) async fn wait(&self, control: &str) {
        let pending = self.0.lock().unwrap().get(control).cloned();
        if let Some(mut pending) = pending {
            // Closure only means the POST/publication attempt finished. The
            // click still needs the verified offer in the durable store.
            let _ = pending.changed().await;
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

fn remaining(at: i64) -> Effect<Option<Duration>> {
    let millis = at - now().map_err(|_| metadata())?;
    Ok((millis > 0).then(|| Duration::from_millis(millis as u64)))
}

fn rate_limit_until(error: &EffectError) -> Effect<Option<i64>> {
    if error.certainty == "rejected" && let Some(delay) = error.retry_after_ms {
        return Ok(Some(now().map_err(|_| metadata())?.saturating_add(i64::try_from(delay).unwrap_or(i64::MAX))));
    }
    Ok(None)
}

impl State {
    /// Only the bounded POST and its durable receipt survive caller cancellation,
    /// not the poller, GitHub checks, interaction handlers or cooldown waits.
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

    pub(in crate::discord) async fn notify_release(self: &Arc<Self>, release: Target) -> Effect<Option<Duration>> {
        let notice = format!("discord:release:notice:{}", release.version);
        let key = notice.clone();
        let retry_at = self.ctx.discord_release_db(move |store| store.discord_release_notice_window(&key, CARD_POST_COOLDOWN))
            .await.map_err(|_| metadata())?;
        let Some(retry_at) = retry_at else { return Ok(None) };
        if let Some(delay) = remaining(retry_at)? {
            return Ok(Some(delay));
        }

        let channel: Channel = {
            let mut endpoint = Arc::clone(&self.releases.dm_open).lock_owned().await;
            let saved = self.ctx.discord_release_db(|store| store.discord_release_cooldown_until(DM_OPEN_COOLDOWN))
                .await.map_err(|_| metadata())?;
            if let Some(delay) = remaining((*endpoint).max(saved))? {
                return Ok(Some(delay));
            }
            let state = Arc::clone(self);
            self.track_release_post(async move {
                let result = Rest::release_post_response(state.rest.request(Method::POST, "users/@me/channels")
                    .json(&json!({"recipient_id": state.config.owner_id})), POLL_INTERVAL.as_millis() as u64).await;
                match result {
                    Ok(channel) => Ok(channel),
                    Err(error) => {
                        if let Some(at) = rate_limit_until(&error)? {
                            *endpoint = at;
                            state.ctx.discord_release_db(move |store| store.record_discord_release_cooldown(DM_OPEN_COOLDOWN, at))
                                .await.map_err(|_| metadata())?;
                        }
                        Err(error)
                    }
                }
            }).await?
        };
        let route = self.release_dm(&channel).ok_or_else(|| broken("Discord did not verify the owner's DM"))?;
        self.remember_channel(channel).await;
        match self.send_release_notice(release, route, notice).await? {
            NoticeDelivery::Deferred(delay) => Ok(Some(delay)),
            NoticeDelivery::Posted | NoticeDelivery::Suppressed => Ok(None),
        }
    }

    pub(super) async fn send_release_notice(self: &Arc<Self>, release: Target, route: Route, notice: String) -> Effect<NoticeDelivery> {
        let identity = self.identity.get().cloned().ok_or_else(|| broken("Discord bot has not authenticated"))?;
        let mut endpoint = Arc::clone(&self.releases.card_post).lock_owned().await;
        let saved = self.ctx.discord_release_db(|store| store.discord_release_cooldown_until(CARD_POST_COOLDOWN))
            .await.map_err(|_| metadata())?;
        if let Some(delay) = remaining((*endpoint).max(saved))? {
            return Ok(NoticeDelivery::Deferred(delay));
        }
        let attempt = Uuid::new_v4().simple().to_string();
        let control = format!("{PREFIX}{}:{attempt}", release.version);
        let opt_in = self.config.release_updates;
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
            let result = Rest::release_post_response(state.rest.request(
                Method::POST, &format!("channels/{}/messages", route.channel_id),
            ).json(&payload), POLL_INTERVAL.as_millis() as u64).await;
            let remote: RemoteMessage = match result {
                Ok(remote) => remote,
                Err(error) => {
                    // Only Discord's 429 sets a retry delay; a 5xx, timeout or
                    // invalid success body leaves the opaque attempt terminal.
                    if let Some(at) = rate_limit_until(&error)? {
                        *endpoint = at;
                        state.ctx.discord_release_db(move |store| store.retry_discord_release_notice(&notice, &attempt, CARD_POST_COOLDOWN, at))
                            .await.map_err(|_| metadata())?;
                    }
                    return Err(error);
                }
            };
            // Only the HTTP outcome orders competing POST decisions. Offer
            // persistence and exact-card click waiting have their own boundary.
            drop(endpoint);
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
