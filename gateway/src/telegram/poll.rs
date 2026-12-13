use std::{
    sync::Arc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use anyhow::Context as _;
use serde_json::{Value, json};
use tokio::sync::watch;

use crate::adapter::{Context, EffectError};

use super::{
    Core,
    api::ApiError,
    ingress::Update,
    model::{SAFE_INTEGER, unsigned_id},
};

const RETENTION_MS: u64 = 24 * 60 * 60 * 1000;

pub(super) struct Cursor {
    offset: Option<u64>,
    offset_key: String,
    observed_at_key: String,
}

impl Cursor {
    pub fn load(ctx: &Context, bot: u64) -> anyhow::Result<Self> {
        let offset_key = format!("telegram:{bot}:offset");
        let offset = ctx
            .get_meta(&offset_key)?
            .map(|raw| unsigned_id(&raw).context("Telegram stored update offset is invalid"))
            .transpose()?;
        Ok(Self {
            offset,
            offset_key,
            observed_at_key: format!("telegram:{bot}:observed-at"),
        })
    }

    fn request(&mut self, core: &Core) -> Result<Value, EffectError> {
        let observed = core.get(&self.observed_at_key)?;
        self.offset = fresh_offset(self.offset, observed.as_deref(), wall_time()?);
        let mut payload = json!({
            "timeout":30,
            "limit":100,
            "allowed_updates":["message","edited_message","callback_query"],
        });
        if let Some(offset) = self.offset {
            payload["offset"] = json!(offset);
        }
        Ok(payload)
    }

    async fn consume(
        &mut self,
        core: &Core,
        update: Value,
        observed_at: u64,
        group_since: u64,
    ) -> Result<(), EffectError> {
        let invalid = || EffectError::rejected("Telegram supplied an invalid update ID or payload");
        let id = update
            .get("update_id")
            .and_then(Value::as_u64)
            .ok_or_else(invalid)?;
        let next = id
            .checked_add(1)
            .filter(|next| *next <= SAFE_INTEGER)
            .ok_or_else(invalid)?;
        if self.offset.is_some_and(|offset| id < offset) {
            return Ok(());
        }
        let update: Update = serde_json::from_value(update).map_err(|_| invalid())?;
        core.process(update, group_since).await?;
        // Remote ACK is the following getUpdates request. Offset first: an
        // interrupted paired write never gives an old high offset a fresh age.
        core.set(&self.offset_key, &next.to_string())?;
        core.set(&self.observed_at_key, &observed_at.to_string())?;
        self.offset = Some(next);
        Ok(())
    }
}

pub(super) fn fresh_offset(offset: Option<u64>, observed: Option<&str>, now: u64) -> Option<u64> {
    let age = now.checked_sub(unsigned_id(observed?)?)?;
    offset.filter(|_| age < RETENTION_MS)
}

fn wall_time() -> Result<u64, EffectError> {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|time| u64::try_from(time.as_millis()).ok())
        .filter(|time| *time <= SAFE_INTEGER)
        .ok_or_else(|| {
            EffectError::uncertain("Telegram cannot establish the update retention clock")
        })
}

pub(super) async fn run(core: Arc<Core>, mut cursor: Cursor, mut stop: watch::Receiver<bool>) {
    let ready = tokio::select! {
        biased;
        _ = stop.changed() => return,
        ready = core.ctx.ready() => ready,
    };
    if ready.is_err() { return; }
    let mut recovering = false;
    loop {
        let start = async {
            let sdk = core.api.sdk().await.map_err(ApiError::into_anyhow)?;
            let events = sdk.events().await?;
            sdk.call("start", json!({"recovering":recovering})).await
                .map_err(|error| if error["kind"] == "identity" {
                    anyhow::anyhow!("Telegram SDK refused the configured webhook or identity")
                } else { ApiError::from_sdk(error).into() })?;
            Ok::<_, anyhow::Error>((sdk, events))
        };
        let started = tokio::select! {
            biased;
            _ = stop.changed() => return,
            result = start => result,
        };
        match started {
            Ok((sdk, mut events)) => {
                loop {
                    let frame = tokio::select! {
                        biased;
                        _ = stop.changed() => { let _ = sdk.call("stop", Value::Null).await; return; },
                        frame = events.recv() => match frame { Some(frame) => frame, None => break },
                    };
                    if frame["event"] == "stopped" {
                        eprintln!("Telegram SDK stopped polling; intake stopped");
                        return;
                    }
                    if frame["event"] != "request" { continue; }
                    let result = match frame["method"].as_str() {
                        Some("cursor") => cursor.request(&core),
                        Some("batch") => {
                            let body = &frame["body"];
                            match serde_json::from_value::<Vec<Value>>(body["updates"].clone()) {
                                Ok(updates) => process_batch(&core, &mut cursor, updates,
                                    body["recovering"] == true, body["groupSince"].as_u64().unwrap_or(u64::MAX), &stop)
                                    .await.map(|()| Value::Null),
                                Err(_) => Err(EffectError::rejected("Telegram SDK supplied an invalid update batch")),
                            }
                        }
                        _ => Err(EffectError::rejected("Unknown Telegram SDK admission request")),
                    };
                    if sdk.reply(&frame["id"], result.map_err(|_| ())).await.is_err() { break; }
                }
            }
            Err(error) if error.downcast_ref::<ApiError>().is_some_and(ApiError::is_transient) => {}
            Err(_) => { eprintln!("Telegram SDK initialization failed; intake stopped"); return; }
        }
        eprintln!("Telegram SDK process ended; restoring durable intake without replaying sends");
        loop {
            tokio::select! {
                biased;
                _ = stop.changed() => return,
                _ = tokio::time::sleep(Duration::from_secs(1)) => {}
            }
            let replace = async {
                core.api.replace_sdk().await.map_err(ApiError::into_anyhow)?;
                let me = core.api.restore_user().await?;
                anyhow::ensure!(me.is_bot && core.identity().await?.id == me.id, "Telegram SDK bot identity changed");
                let cursor = Cursor::load(&core.ctx, me.id)?;
                *core.identity.write().await = Some(me);
                Ok::<_, anyhow::Error>(cursor)
            };
            let replaced = tokio::select! {
                biased;
                _ = stop.changed() => return,
                result = replace => result,
            };
            match replaced {
                Ok(next) => { cursor = next; recovering = true; break; }
                Err(error) if error.downcast_ref::<ApiError>().is_some_and(ApiError::is_transient) => {
                    eprintln!("Telegram SDK restoration is temporarily unavailable; retrying intake");
                }
                Err(_) => { eprintln!("Telegram SDK identity or restoration failed; intake stopped"); return; }
            }
        }
    }
}

async fn process_batch(
    core: &Core,
    cursor: &mut Cursor,
    updates: Vec<Value>,
    recovering: bool,
    group_since: u64,
    stop: &watch::Receiver<bool>,
) -> Result<(), EffectError> {
    let observed_at = wall_time()?;
    if recovering {
        core.admit(json!({"kind":"reconnect"}))?;
    }
    for update in updates {
        if *stop.borrow() {
            break;
        }
        cursor.consume(core, update, observed_at, group_since).await?;
    }
    Ok(())
}
