use anyhow::{Result, ensure};
use rusqlite::{Connection, ErrorCode, OpenFlags, TransactionBehavior, params};
use serde_json::{Value, json};
use std::time::Duration;
use tokio::time::Instant;

use super::{Store, now, recorded_event, recorded_owner_input, string};
use crate::store::{get_meta, set_meta};

impl Store {
    fn discord_release_connection(&self) -> Result<Connection> {
        // A release worker may wait on another SQLite writer without holding
        // the connection mutex used by the single-threaded Gateway transport.
        let db = Connection::open_with_flags(self.state_dir.join("coordination.sqlite"), OpenFlags::SQLITE_OPEN_READ_WRITE)?;
        db.pragma_update(None, "synchronous", "FULL")?;
        Ok(db)
    }

    pub(crate) fn discord_release_meta(&self, key: &str) -> Result<Option<String>> {
        get_meta(&self.discord_release_connection()?, key)
    }

    pub(crate) fn claim_discord_release_notice(&self, key: &str, attempt: &str) -> Result<bool> {
        let mut db = self.discord_release_connection()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if get_meta(&tx, key)?.is_some() {
            return Ok(false);
        }
        set_meta(&tx, key, attempt)?;
        tx.commit()?;
        Ok(true)
    }

    pub(crate) fn publish_discord_release_offer(&self, key: &str, offer: &str) -> Result<()> {
        let changed = self.discord_release_connection()?.execute(
            "INSERT INTO metadata(key,value) VALUES (?,?) ON CONFLICT(key) DO NOTHING",
            params![key, offer],
        )?;
        ensure!(changed == 1, "Conflicting Discord release offer");
        Ok(())
    }

    pub(crate) fn admit_discord_release(
        &self, selection: &str, input: Value, deadline: Instant, active: impl Fn() -> Result<bool>,
    ) -> Result<bool> {
        let interaction = string(&input, "interactionId")?;
        let account = string(&input["route"], "accountId")?;
        let id_for = |interaction: &str| format!("discord:{account}:interaction:{interaction}");
        let id = id_for(interaction);
        ensure!(input["id"] == id, "Invalid Discord release interaction identity");
        let event_key = format!("message:{id}");
        let data = serde_json::to_string(&json!({"kind":"message", "input": &input}))?;
        let mut db = self.discord_release_connection()?;
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining < Duration::from_millis(1) || !active()? {
            return Ok(false);
        }
        db.busy_timeout(remaining)?;
        let tx = match db.transaction_with_behavior(TransactionBehavior::Immediate) {
            Ok(tx) => tx,
            Err(rusqlite::Error::SqliteFailure(error, _))
                if matches!(error.code, ErrorCode::DatabaseBusy | ErrorCode::DatabaseLocked) => return Ok(false),
            Err(error) => return Err(error.into()),
        };
        tx.busy_timeout(Duration::ZERO)?;
        if Instant::now() >= deadline || !active()? {
            return Ok(false);
        }
        if let Some(prior) = get_meta(&tx, selection)? {
            let prior_id = id_for(&prior);
            // A prior Gateway could leave a reservation without an event.
            // Only a durable receipt consumes the offer, even after delivery.
            if recorded_event(&tx, &format!("message:{prior_id}"))?.is_some()
                || recorded_owner_input(&tx, &prior_id)?.is_some()
            {
                return Ok(false);
            }
        }
        if recorded_event(&tx, &event_key)?.is_some() || recorded_owner_input(&tx, &id)?.is_some() {
            return Ok(false);
        }
        tx.execute(
            "INSERT INTO gateway_events(identity,data,received_at) VALUES (?,?,?)",
            params![event_key, data, now()?],
        )?;
        set_meta(&tx, selection, interaction)?;
        // Never wait on a writer during commit. Check again after staging both
        // rows so expiry or shutdown rolls back the whole selection.
        if !active()? || Instant::now() >= deadline {
            return Ok(false);
        }
        tx.commit()?;
        self.ingress.notify_one();
        Ok(true)
    }
}
