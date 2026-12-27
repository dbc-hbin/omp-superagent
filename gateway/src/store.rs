use std::{
    fs,
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    sync::{Mutex, MutexGuard},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use anyhow::{Context, Result, bail};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use uuid::Uuid;

mod discord_intake;
pub(crate) mod discord_peers;
pub(crate) mod discord_presence;
mod hibernation;
mod ingress;
pub(crate) mod purpose_request;
mod restart;
mod rotation;
mod slack_context;
#[cfg(test)]
mod tests;

pub(crate) use discord_intake::DiscordIntake;
pub(crate) use hibernation::HibernationChange;
pub(crate) use ingress::{DiscordSourceReceipt, discord_attachment_identity_url, history_gap, message_event_kind};
pub use ingress::{GatewayReceipt, QueuedEvent, answer_digest};
pub(crate) use restart::{AuthorityError, js_trim, js_whitespace};
pub(crate) use rotation::{HEAD_ROTATION, HEAD_SESSION_FILE, LAST_HEAD_ROTATION};

pub struct Store {
    db: Mutex<Connection>,
    state_dir: PathBuf,
    ingress: tokio::sync::Notify,
    repair: tokio::sync::Notify,
    repair_epoch: String,
    // Independent lifetime lock shared with the old Gateway and native runner.
    // This connection retains its exclusive transaction until it is dropped.
    _lock: Mutex<Connection>,
}

impl Store {
    pub fn open(state_dir: &Path) -> Result<Self> {
        let state_dir = fs::canonicalize(state_dir)?;
        let path = state_dir.join("coordination.sqlite");
        let lock_path = state_dir.join("coordination.sqlite.gateway-lock");
        let lock = Connection::open(&lock_path)?;
        lock.busy_timeout(Duration::from_millis(100))?;
        lock.execute_batch("BEGIN EXCLUSIVE")
            .context("Acquiring Gateway ownership lock")?;
        let mut db = Connection::open(&path)?;
        db.busy_timeout(Duration::from_secs(5))?;
        db.execute_batch(concat!(
            "PRAGMA journal_mode = WAL;
             PRAGMA synchronous = FULL;",
            include_str!("store/schema.sql"),
            "CREATE INDEX IF NOT EXISTS gateway_events_group_day ON gateway_events(
               json_extract(data,'$.request.route.platform'),
               json_extract(data,'$.request.route.guildId'),
               json_extract(data,'$.request.route.channelId'), received_at
             ) WHERE identity LIKE 'group:%';
             CREATE INDEX IF NOT EXISTS gateway_effects_send_output ON gateway_effects(
               CASE WHEN json_valid(arguments) THEN json_extract(arguments, '$[0].id') END
             ) WHERE operation = 'send';",
        ))?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let attempted: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('gateway_events') WHERE name='attempted_at')",
            [],
            |row| row.get(0),
        )?;
        if !attempted {
            tx.execute_batch(include_str!("store/ingress/add_attempted_at.sql"))?;
        }
        ingress::recovery::upgrade(&tx)?;
        tx.commit()?;
        discord_intake::create(&db)?;
        discord_presence::create(&db)?;
        fs::set_permissions(path, fs::Permissions::from_mode(0o600))?;
        fs::set_permissions(lock_path, fs::Permissions::from_mode(0o600))?;
        Ok(Self {
            db: Mutex::new(db),
            state_dir,
            ingress: tokio::sync::Notify::new(),
            repair: tokio::sync::Notify::new(),
            repair_epoch: Uuid::new_v4().to_string(),
            _lock: Mutex::new(lock),
        })
    }

    pub(crate) fn state_dir(&self) -> &Path {
        &self.state_dir
    }

    /// Wakes the lifecycle monitor, not the controller's delivery consumer.
    pub(crate) async fn ingress_changed(&self) {
        self.ingress.notified().await;
    }

    pub(crate) async fn repair_notified(&self) {
        self.repair.notified().await;
    }

    /// A single read-only snapshot. No prompts, routes, approval contents, or
    /// session identifiers enter the model context. Before HEAD initializes
    /// these tables the caller reports unknown, not an empty queue.
    pub(crate) fn repair_queue_observation(&self) -> Result<Value> {
        Ok(self.db()?.query_row(
            "SELECT COUNT(*) FILTER (WHERE state='pending'), COUNT(*) FILTER (WHERE state='submitted'),
                    COUNT(*) FILTER (WHERE state='uncertain'),
                    (SELECT COUNT(*) FROM approvals WHERE target='main' AND state='pending'),
                    (SELECT COUNT(*) FROM outputs WHERE state='uncertain')
             FROM inputs WHERE target='main' AND state IN ('pending','submitted','uncertain')", [],
            |row| Ok(json!({"headPending":row.get::<_,u64>(0)?, "headSubmitted":row.get::<_,u64>(1)?,
                "headUncertain":row.get::<_,u64>(2)?, "headPendingApprovals":row.get::<_,u64>(3)?,
                "uncertainOutputs":row.get::<_,u64>(4)?})),
        )?)
    }

    pub fn get_meta(&self, key: &str) -> Result<Option<String>> {
        let db = self.db()?;
        get_meta(&db, key)
    }

    pub fn set_meta(&self, key: &str, value: &str) -> Result<()> {
        let db = self.db()?;
        set_meta(&db, key, value)
    }

    pub(crate) fn insert_meta_if_absent<'a>(
        &self,
        entries: impl IntoIterator<Item = (String, &'a str)>,
    ) -> Result<()> {
        let mut db = self.db()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        {
            let mut insert = tx.prepare(
                "INSERT INTO metadata (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING",
            )?;
            for (key, value) in entries {
                if insert.execute(params![key, value])? == 0 {
                    anyhow::ensure!(
                        get_meta(&tx, &key)?.as_deref() == Some(value),
                        "Conflicting immutable metadata receipt"
                    );
                }
            }
        }
        tx.commit()?;
        Ok(())
    }

    /// A file effect can disclose only the receipt already claimed by the head.
    /// The native/run linkage was checked by the outbox admission transaction.
    pub(crate) fn claimed_result_output(&self, id: &str) -> Result<Option<(Value, Value)>> {
        let row = self.db()?.query_row(
            "SELECT outputs.route, outputs.reply_to, outputs.result_attachment, outputs.answer_model, outputs.lane_model FROM outputs
             WHERE outputs.id = ? AND outputs.state = 'sending' AND outputs.text = ''
               AND outputs.result_attachment IS NOT NULL AND outputs.picker IS NULL
               AND outputs.edit_of IS NULL AND outputs.status = 0
               AND outputs.id = 'result-attachment:' || json_extract(outputs.result_attachment, '$.sourceId')
               AND EXISTS (SELECT 1 FROM inputs WHERE inputs.id = outputs.source_id)
               AND EXISTS (SELECT 1 FROM inputs WHERE inputs.id = json_extract(outputs.result_attachment, '$.sourceId'))
               AND EXISTS (SELECT 1 FROM inputs WHERE inputs.id = json_extract(outputs.result_attachment, '$.inputId'))",
            [id],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?, row.get::<_, String>(2)?,
                row.get::<_, Option<String>>(3)?, row.get::<_, Option<String>>(4)?)),
        ).optional()?;
        let Some((route, reply, attachment, answer_model, lane_model)) = row else { return Ok(None) };
        let mut output = json!({"id":id,"route":serde_json::from_str::<Value>(&route)?,"text":""});
        if let Some(reply) = reply {
            output["replyTo"] = serde_json::from_str(&reply)?;
        }
        if let Some(model) = answer_model { output["answerModel"] = json!(model); }
        if let Some(model) = lane_model { output["laneModel"] = json!(model); }
        let attachment: Value = serde_json::from_str(&attachment)?;
        Ok(Some((output, attachment["payload"].clone())))
    }

    pub fn begin_effect(&self, id: &str, operation: &str, args: &[Value]) -> Result<EffectStart> {
        self.begin_effect_attempt(id, operation, args, None)
    }

    pub(crate) fn begin_repair_effect(&self, id: &str, input: &Value, output: &Value) -> Result<()> {
        anyhow::ensure!(output["sourceId"] == input["id"] && output["route"] == input["route"],
            "Repair receipt does not match its admitted destination");
        // The operation is Gateway-owned and is not a recognized wire effect.
        let start = self.begin_effect_attempt(id, "repair-report", std::slice::from_ref(output), Some(input))?;
        anyhow::ensure!(matches!(start, EffectStart::Fresh), "Repair receipt attempt cannot be replayed");
        Ok(())
    }

    fn begin_effect_attempt(
        &self, id: &str, operation: &str, args: &[Value], repair: Option<&Value>,
    ) -> Result<EffectStart> {
        let mut db = self.db()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let previous: Option<(String, String, Option<String>)> = tx
            .query_row(
                "SELECT operation,arguments,result FROM gateway_effects WHERE id=?",
                [id],
                |row| row.try_into(),
            )
            .optional()?;
        let start = if let Some((saved_operation, saved_args, result)) = previous {
            let saved: Vec<Value> = serde_json::from_str(&saved_args)?;
            if saved_operation != operation
                || !saved.iter().zip(args).all(|(a, b)| json_equal(a, b, true))
                || saved.len() != args.len()
            {
                bail!("Gateway effect identity conflict");
            }
            EffectStart::Previous(match result {
                Some(value) => serde_json::from_str(&value)?,
                None => {
                    json!({"ok": false, "error": "Gateway effect outcome uncertain", "certainty": "uncertain"})
                }
            })
        } else {
            if let Some(input) = repair {
                self.require_repair_claim(&tx, input)?;
            } else {
                hibernation::require_awake(&tx)?;
            }
            tx.execute(
                "INSERT INTO gateway_effects(id,operation,arguments,state) VALUES (?,?,?,'attempted')",
                params![id, operation, serde_json::to_string(args)?],
            )?;
            EffectStart::Fresh
        };
        tx.commit()?;
        Ok(start)
    }

    pub fn finish_effect(&self, id: &str, result: &Value) -> Result<()> {
        let mut db = self.db()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute(
            "UPDATE gateway_effects SET state='complete',result=? WHERE id=?",
            params![serde_json::to_string(result)?, id],
        )?;
        if result["ok"] == false
            && result["certainty"] == "rejected"
            && result["retryAfterMs"].as_u64().is_some()
        {
            // A joined notice advertises a retry only before posting starts.
            // Commit the real retry clock with that durable rejection, before
            // the HEAD may lose IPC or exit without recording the route fence.
            tx.execute(
                "INSERT INTO metadata(key,value)
                 SELECT 'gateway:slack-joined-rejected-at:' || id, ?2
                 FROM gateway_effects WHERE id=?1 AND operation='send'
                   AND json_extract(arguments, '$[0].route.platform') = 'slack'
                   AND json_type(arguments, '$[0].replyTo.joinedAnswerId') = 'text'",
                params![id, now()?.to_string()],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    pub fn token(&self) -> Result<String> {
        let mut db = self.db()?;
        if let Some(token) = get_meta(&db, "gateway:token")?.filter(|token| !token.is_empty()) {
            return Ok(token);
        }
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let token = match get_meta(&tx, "gateway:token")? {
            Some(value) if !value.is_empty() => value,
            _ => {
                let mut hash = Sha256::new();
                hash.update(Uuid::new_v4().to_string());
                hash.update(Uuid::new_v4().to_string());
                let generated = format!("{:x}", hash.finalize());
                set_meta(&tx, "gateway:token", &generated)?;
                generated
            }
        };
        tx.commit()?;
        Ok(token)
    }

    fn db(&self) -> Result<MutexGuard<'_, Connection>> {
        self.db
            .lock()
            .map_err(|_| anyhow::anyhow!("Gateway coordination database lock was poisoned"))
    }
}

pub enum EffectStart {
    Fresh,
    Previous(Value),
}

fn has_table(db: &Connection, name: &str) -> Result<bool> {
    Ok(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE name=? AND type='table')",
        [name],
        |row| row.get(0),
    )?)
}

fn query_json(db: &Connection, sql: &str, params: impl rusqlite::Params) -> Result<Option<Value>> {
    let data: Option<String> = db.query_row(sql, params, |row| row.get(0)).optional()?;
    Ok(data.as_deref().map(serde_json::from_str).transpose()?)
}

fn get_meta(db: &Connection, key: &str) -> Result<Option<String>> {
    Ok(db
        .query_row("SELECT value FROM metadata WHERE key=?", [key], |row| {
            row.get(0)
        })
        .optional()?)
}

fn json_meta<T: serde::de::DeserializeOwned>(db: &Connection, key: &str) -> Result<Option<T>> {
    let data = get_meta(db, key)?;
    Ok(data.as_deref().map(serde_json::from_str).transpose()?)
}

fn preserve_head_settings(tx: &rusqlite::Transaction<'_>, from: &str, to: &str, plan: &Value) -> Result<()> {
    let cleared_roles = json_meta::<Value>(tx, &format!("head:model-settings:{from}"))?
        .and_then(|saved| saved.get("clearedRoles").cloned()).unwrap_or_else(|| json!([]));
    let settings = &plan["attestation"]["selection"]["modelSettings"];
    set_meta(tx, &format!("head:model-settings:{to}"), &json!({ "settings": settings, "clearedRoles": cleared_roles }).to_string())
}

fn set_meta(db: &Connection, key: &str, value: &str) -> Result<()> {
    db.execute(
        "INSERT INTO metadata VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        params![key, value],
    )?;
    Ok(())
}

pub(crate) fn now() -> Result<i64> {
    Ok(i64::try_from(
        SystemTime::now().duration_since(UNIX_EPOCH)?.as_millis(),
    )?)
}

fn string<'a>(value: &'a Value, key: &str) -> Result<&'a str> {
    value
        .get(key)
        .and_then(Value::as_str)
        .with_context(|| format!("Missing Gateway identity field {key}"))
}

pub(crate) const PHYSICAL_ROUTE_FIELDS: [&str; 6] = [
    "platform",
    "accountId",
    "authorityId",
    "guildId",
    "channelId",
    "threadId",
];

fn same_physical_route(a: &Value, b: &Value) -> bool {
    PHYSICAL_ROUTE_FIELDS
        .iter()
        .all(|key| a.get(*key) == b.get(*key))
}

// JS stores JSON.stringify(args) as effect identity (object property order is
// significant), but uses deep equality for ingress and authorization records.
fn json_equal(left: &Value, right: &Value, ordered: bool) -> bool {
    match (left, right) {
        (Value::Number(a), Value::Number(b)) => {
            let bits = |number: &serde_json::Number| {
                number.as_f64().map(|value| {
                    let normalized = if ordered { value + 0.0 } else { value };
                    normalized.to_bits()
                })
            };
            bits(a) == bits(b)
        }
        (Value::Array(a), Value::Array(b)) => {
            a.len() == b.len() && a.iter().zip(b).all(|(x, y)| json_equal(x, y, ordered))
        }
        (Value::Object(a), Value::Object(b)) => {
            // Equal key sets already imply equal JS array-index order. Only
            // ordinary properties also depend on their insertion order.
            let ordinary = |key: &&String| !js_array_index(key);
            a.len() == b.len()
                && (!ordered || a.keys().filter(ordinary).eq(b.keys().filter(ordinary)))
                && a.iter()
                    .all(|(key, x)| b.get(key).is_some_and(|y| json_equal(x, y, ordered)))
        }
        _ => left == right,
    }
}

fn js_array_index(key: &str) -> bool {
    (key == "0" || !key.starts_with('0'))
        && key.bytes().all(|byte| byte.is_ascii_digit())
        && key.parse::<u32>().is_ok_and(|index| index != u32::MAX)
}
