use std::{borrow::Cow, fmt, sync::TryLockError, time::Duration};

use anyhow::{Context, Result, bail, ensure};
use rusqlite::{Connection, ErrorCode, OptionalExtension, Row, Transaction, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use url::Url;
use uuid::Uuid;

use crate::{
    discord::{CONFIRMED_VOICE_DRAFT_PREFIX, peer_admission},
    group::Request as GroupRequest,
};

use super::{PHYSICAL_ROUTE_FIELDS, Store, json_equal, now, string};

mod discord_release;
mod history;
pub(super) mod recovery;
#[cfg(test)]
mod repair_claim_tests;
mod slack;
pub(crate) use history::history_gap;
use slack::{SlackSource, recorded_slack_head_input, restore_slack_clock};

#[derive(Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum GatewayReceipt {
    Accepted,
    Rejected,
    Unresolved,
}

#[derive(Serialize)]
pub struct QueuedEvent {
    pub sequence: i64,
    pub event: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reconciliation: Option<bool>,
}

pub(crate) enum DiscordSourceReceipt {
    Absent,
    LegacyVoiceConfirmation,
    Admitted(Value),
}

struct EventRow {
    sequence: i64,
    data: String,
    attempted_at: Option<i64>,
}

impl EventRow {
    fn read(row: &Row<'_>) -> rusqlite::Result<Self> {
        Ok(Self {
            sequence: row.get(0)?,
            data: row.get(1)?,
            attempted_at: row.get(2)?,
        })
    }

    fn decode(self) -> Result<QueuedEvent> {
        let event: Value = serde_json::from_str(&self.data)?;
        let reconciliation =
            (event["kind"] == "answer" && self.attempted_at.is_some()).then_some(true);
        Ok(QueuedEvent {
            sequence: self.sequence,
            event,
            reconciliation,
        })
    }
}

pub(in crate::store) fn record_history_sequence(tx: &Transaction<'_>) -> Result<()> {
    tx.execute(
        "INSERT INTO metadata(key,value) VALUES ('gateway:history-sequence',?)
         ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        [tx.last_insert_rowid().to_string()],
    )?;
    Ok(())
}

enum Admission<'a> {
    Ordinary,
    DiscordIntake(i64),
    Group(u64),
    Slack { source: SlackSource<'a>, legacy: Option<&'a Value>, admit_fresh: bool },
}

// Private dispositions, not HEAD errors. delivered_at keeps both out of HEAD.
// The old diagnostic-only value is history evidence, never an interactive claim.
const GATEWAY_REPAIR: &str = "gateway-repair";
const INTERACTIVE_REPAIR: &str = "gateway-repair:";

#[derive(Debug)]
struct RepairClaimContended;

impl fmt::Display for RepairClaimContended {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Gateway repair claim is contended before taking an attempt")
    }
}

impl std::error::Error for RepairClaimContended {}

impl Store {
    pub(crate) fn repair_epoch(&self) -> &str {
        &self.repair_epoch
    }

    pub fn admit(&self, event: &Value) -> Result<bool> {
        self.admit_event(event, Admission::Ordinary, false)
    }

    pub(crate) fn admit_discord_intake(&self, event: &Value, sequence: i64) -> Result<bool> {
        ensure!(matches!(event["kind"].as_str(), Some("message" | "discord-name-message"))
            && event["input"]["route"]["platform"] == "discord", "Invalid Discord intake event");
        self.admit_event(event, Admission::DiscordIntake(sequence), false)
    }

    pub(crate) fn admit_repair(&self, event: &Value) -> Result<bool> {
        self.admit_event(event, Admission::Ordinary, true)
    }

    pub(crate) fn admit_slack_message(
        &self,
        event: &Value,
        legacy: Option<&Value>,
        admit_fresh: bool,
        repair: bool,
    ) -> Result<bool> {
        ensure!(event["kind"] == "message", "Invalid Slack Gateway event");
        let source = SlackSource::from_input(&event["input"])?;
        self.admit_event(event, Admission::Slack { source, legacy, admit_fresh }, repair)
    }

    pub(crate) fn admit_group(&self, request: &GroupRequest, daily_limit: u64) -> Result<bool> {
        self.admit_event(
            &serde_json::json!({"kind": "group", "request": request}),
            Admission::Group(daily_limit),
            false,
        )
    }

    fn admit_event(&self, event: &Value, admission: Admission<'_>, repair: bool) -> Result<bool> {
        let kind = string(event, "kind")?;
        ensure!(!repair || kind == "message", "Invalid Gateway repair input");
        let key = match kind {
            "message" | "discord-peer-message" | "discord-name-message" => format!("message:{}", string(&event["input"], "id")?),
            "answer" => format!("answer:{}", string(event, "approvalId")?),
            "dashboard-refresh" => format!("dashboard-refresh:{}", string(event, "interactionId")?),
            "group" if matches!(admission, Admission::Group(_)) => {
                format!("group:{}", string(&event["request"], "id")?)
            }
            "restart" => format!(
                "restart:{}:{}",
                string(event, "requestId")?,
                string(event, "outcome")?
            ),
            "reconnect" => format!("reconnect:{}", Uuid::new_v4()),
            _ => bail!("Unknown Gateway event kind"),
        };
        // Command authority belongs to first admission, not to whichever
        // version of HEAD later reads the queue. Never upgrade an old row.
        let input = &event["input"];
        let serialized = if kind == "message"
            && input["text"].as_str().is_some_and(|text| super::js_trim(text) == "/reset")
            && !string(input, "id")?.contains(":edit:")
            && input["attachments"].as_array().is_some_and(Vec::is_empty)
            && input["telegramProtectedCommand"] != true
            && (input["route"]["platform"] != "slack"
                || input["unresolvedReply"] != true && (input["slackVerifiedRoutingBody"] == true
                    || input["invocationId"].is_string() && input["messageId"].is_null()))
        {
            let mut receipt = event.clone();
            receipt["resetCommand"] = Value::Bool(true);
            serde_json::to_string(&receipt)?
        } else {
            serde_json::to_string(event)?
        };
        let mut db = self.db()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let history_recovery = kind == "reconnect" && event["historyRecovery"] == true;
        if kind == "reconnect" && !history_recovery {
            let duplicate: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM gateway_events WHERE delivered_at IS NULL AND data=?)",
                [&serialized],
                |row| row.get(0),
            )?;
            if duplicate {
                return Ok(false);
            }
        }
        if let Some(existing) = recorded_event(&tx, &key)? {
            if let Admission::Slack { source, legacy, .. } = admission {
                source.verify_replay(&existing["input"], &event["input"], legacy)?;
            } else if !json_equal(&identity(existing)?, &identity(event.clone())?, false) {
                bail!("Gateway ingress identity conflict");
            }
            return Ok(false);
        }
        if kind == "discord-peer-message" && !peer_admission(&tx, &event["input"])? {
            return Ok(false);
        }
        if let Admission::Slack { source, legacy, admit_fresh } = admission {
            let observed = &event["input"];
            // History can deliver straight to HEAD without a Gateway row.
            if let Some(head) = recorded_slack_head_input(&tx, source.id)? {
                source.verify_replay(&head, observed, legacy)?;
                return Ok(false);
            }
            if !admit_fresh {
                return Ok(false);
            }
        } else if repair {
            let input = &event["input"];
            // Discord history can already have been admitted directly by HEAD
            // (also in DMs). Never turn an existing owner source into new work.
            if let Some(saved) = recorded_owner_input(&tx, string(input, "id")?)? {
                let recorded = serde_json::json!({"kind":"message","input":saved});
                ensure!(json_equal(&identity(recorded)?, &identity(event.clone())?, false),
                    "Gateway ingress identity conflict");
                return Ok(false);
            }
        }
        let received_at = now()?;
        if let Admission::Group(limit) = admission {
            const DAY_MS: i64 = 24 * 60 * 60 * 1000;
            let today = received_at.div_euclid(DAY_MS) * DAY_MS;
            let route = &event["request"]["route"];
            let count: u64 = tx.query_row(
                "SELECT COUNT(*) FROM gateway_events WHERE identity LIKE 'group:%'
                   AND received_at >= ?1 AND received_at < ?2
                   AND json_extract(data,'$.request.route.platform')=?3
                   AND json_extract(data,'$.request.route.guildId')=?4
                   AND json_extract(data,'$.request.route.channelId')=?5",
                params![
                    today, today + DAY_MS,
                    string(route, "platform")?, string(route, "guildId")?, string(route, "channelId")?,
                ],
                |row| row.get(0),
            )?;
            if count >= limit {
                return Ok(false);
            }
        }
        tx.execute(
            "INSERT INTO gateway_events(identity,data,received_at,delivered_at,delivery_error)
             VALUES (?,?,?,?,?)",
            params![key, serialized, received_at, repair.then_some(received_at),
                repair.then(|| format!("{INTERACTIVE_REPAIR}{}", self.repair_epoch))],
        )?;
        if history_recovery {
            record_history_sequence(&tx)?;
        }
        if let Admission::DiscordIntake(sequence) = admission {
            let route = &input["route"];
            let retired = tx.execute(
                "DELETE FROM discord_owner_intake WHERE sequence=? AND account_id=? AND owner_id=?
                 AND channel_id=? AND json_extract(data, '$.id')=?",
                params![sequence, string(route, "accountId")?, string(route, "authorityId")?,
                    route["threadId"].as_str().unwrap_or(string(route, "channelId")?), string(input, "messageId")?],
            )?;
            ensure!(retired == 1, "Discord intake no longer matches its admission");
        }
        tx.commit()?;
        if repair {
            self.repair.notify_one();
        } else if kind != "reconnect" || history_recovery {
            self.ingress.notify_one();
        }
        Ok(true)
    }

    /// Only this Store's admitted inputs can become work. Prior-boot and
    /// diagnostic receipts still deduplicate sources, including unclaimed ones.
    #[cfg(test)]
    pub(crate) fn claim_repair(&self) -> Result<Option<Value>> {
        self.claim_repair_after(&mut 0)
    }

    pub(crate) fn repair_claim_contended(error: &anyhow::Error) -> bool {
        error.is::<RepairClaimContended>()
    }

    pub(crate) fn claim_repair_after(&self, considered: &mut i64) -> Result<Option<Value>> {
        // Never block the async repair reader behind another user's SQLite
        // busy wait. The shared connection's ordinary timeout is unchanged.
        let mut db = match self.db.try_lock() {
            Ok(db) => db,
            Err(TryLockError::WouldBlock) => return Err(RepairClaimContended.into()),
            Err(TryLockError::Poisoned(_)) => bail!("Gateway coordination database lock was poisoned"),
        };
        let previous = db.query_row("PRAGMA busy_timeout", [], |row| row.get::<_, u64>(0))?;
        db.busy_timeout(Duration::ZERO)?;
        let result = self.claim_repair_transaction(&mut db, considered);
        db.busy_timeout(Duration::from_millis(previous))?;
        result
    }

    fn claim_repair_transaction(&self, db: &mut Connection, considered: &mut i64) -> Result<Option<Value>> {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate).map_err(|error| {
            if matches!(&error, rusqlite::Error::SqliteFailure(inner, _)
                if matches!(inner.code, ErrorCode::DatabaseBusy | ErrorCode::DatabaseLocked))
            {
                anyhow::Error::new(error).context(RepairClaimContended)
            } else {
                error.into()
            }
        })?;
        let row = tx.query_row(
            "SELECT sequence,data FROM gateway_events
             WHERE delivery_error=? AND attempted_at IS NULL AND sequence>? ORDER BY sequence LIMIT 1",
            params![format!("{INTERACTIVE_REPAIR}{}", self.repair_epoch), *considered],
            |row| Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?)),
        ).optional()?;
        let Some((sequence, data)) = row else { return Ok(None) };
        // If an attempted write/commit loses its receipt, the single live
        // reader must not execute this source even if SQLite later shows it
        // unattempted. The repair epoch separately excludes it after reboot.
        *considered = sequence;
        let mut event: Value = serde_json::from_str(&data)?;
        let input = event["input"].take();
        tx.execute("UPDATE gateway_events SET attempted_at=? WHERE sequence=?", params![now()?, sequence])?;
        tx.commit()?;
        Ok(Some(input))
    }

    pub(super) fn require_repair_claim(&self, tx: &Transaction<'_>, input: &Value) -> Result<()> {
        // The repair workflow may spend ten minutes after booting the native
        // session. Allow the preceding claim/start and terminal close/notice.
        const CLAIM_LIMIT_MS: i64 = 670_000;
        let rejected = || crate::adapter::EffectError::rejected("No current Gateway repair claim for this receipt");
        let row = tx.query_row(
            "SELECT data,received_at,attempted_at FROM gateway_events
             WHERE identity=? AND delivery_error=? AND attempted_at IS NOT NULL",
            params![format!("message:{}", string(input, "id")?), format!("{INTERACTIVE_REPAIR}{}", self.repair_epoch)],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?, row.get::<_, i64>(2)?)),
        ).optional()?;
        let (saved, admitted_at, claimed_at) = row.ok_or_else(rejected)?;
        let saved: Value = serde_json::from_str(&saved)?;
        let sent_at = saved["input"]["receivedAt"].as_f64().map(|ms| ms.floor() as i64);
        // A close sent while fresh may wait behind the read-only or recovery
        // turn. Check freshness when it arrived, then bound its active claim.
        ensure!(saved["input"] == *input
            && sent_at.is_some_and(|sent| crate::group::fresh(sent, admitted_at))
            && claimed_at >= admitted_at
            && (0..=CLAIM_LIMIT_MS).contains(&now()?.saturating_sub(claimed_at)), rejected());
        Ok(())
    }

    /// History is delivered to HEAD directly. Prefer its existing receipt
    /// when present, and preserve its previously admitted projection.
    pub(crate) fn slack_admitted_input(&self, input: &Value, legacy: Option<&Value>) -> Result<Option<Value>> {
        let source = SlackSource::from_input(input)?;
        let mut db = self.db()?;
        let tx = db.transaction()?;
        let saved = if let Some(head) = recorded_slack_head_input(&tx, source.id)? {
            Some(head)
        } else {
            recorded_event(&tx, &format!("message:{}", source.id))?
                .map(|mut event| event["input"].take())
        };
        if let Some(saved) = &saved {
            source.verify_replay(saved, input, legacy)?;
        }
        Ok(saved)
    }

    /// A Telegram poll can be interrupted after admission but before the
    /// cursor write. Prove the source against its original receipt; never
    /// rewrite the row or admit the compatibility projection as new work.
    pub(crate) fn telegram_admitted_input(
        &self,
        event: &Value,
        addressed_elsewhere: bool,
        legacy: Option<(&str, &str)>,
    ) -> Result<bool> {
        let input = &event["input"];
        let id = string(input, "id")?;
        let saved = self.db()?.query_row(
            "SELECT data FROM gateway_events WHERE identity=?",
            [format!("message:{id}")],
            |row| row.get::<_, String>(0),
        ).optional()?;
        let Some(saved) = saved else { return Ok(false) };
        let saved: Value = serde_json::from_str(&saved)?;
        if saved["kind"] != "message" || saved["input"]["receivedAt"] != input["receivedAt"] {
            bail!("Gateway ingress identity conflict");
        }
        let saved_identity = identity(saved.clone())?;
        let mut candidate = identity(event.clone())?;
        if !addressed_elsewhere && json_equal(&saved_identity, &candidate, false) {
            return Ok(true);
        }
        let original = &saved["input"];
        // A pre-reset receipt can already have a protected-command verdict.
        // Compare the old qualified text without discarding that verdict.
        if !addressed_elsewhere
            && let Some((text, view)) = legacy
            && super::js_trim(text).starts_with("/reset@")
            && input["telegramOriginalText"].as_str() == Some(text)
            && original["routingText"].as_str() == Some(view)
            && original.get("telegramOriginalText").is_none()
            && original.get("telegramProtectedCommand").is_some()
        {
            let fields = candidate["input"].as_object_mut().context("Invalid Telegram Gateway input")?;
            fields.remove("telegramOriginalText");
            fields.insert("text".into(), Value::String(text.to_owned()));
            if json_equal(&saved_identity, &candidate, false) {
                return Ok(true);
            }
        }
        if original.get("telegramProtectedCommand").is_none()
            && original.get("telegramOriginalText").is_none()
        {
            let input_identity = candidate["input"]
                .as_object_mut()
                .context("Invalid Telegram Gateway input")?;
            input_identity.remove("telegramProtectedCommand");
            input_identity.remove("telegramOriginalText");
            let recorded_view = original.get("routingText");
            // Existing receipts with the newer suffix placement but without
            // provenance must also match their already-recorded routing view.
            if !addressed_elsewhere && recorded_view == input.get("routingText")
                && json_equal(&saved_identity, &candidate, false)
            {
                return Ok(true);
            }
            if let Some((text, view)) = legacy
                && recorded_view.is_none_or(|recorded| recorded.as_str() == Some(view))
            {
                candidate["input"]["text"] = Value::String(text.to_owned());
                if json_equal(&saved_identity, &candidate, false) {
                    return Ok(true);
                }
            }
        }
        bail!("Gateway ingress identity conflict")
    }

    /// A late completion may arrive after the activity queue has drained or
    /// the Gateway has restarted. Compare against durable edits, not the last
    /// reaction. History can also have gone straight to HEAD.
    pub(crate) fn discord_activity_current(&self, message: &Value) -> Result<bool> {
        let account = string(&message["route"], "accountId")?;
        let id = string(message, "messageId")?;
        ensure!(account.bytes().chain(id.bytes()).all(|b| b.is_ascii_digit()), "Invalid Discord identity");
        let edits = format!("discord:{account}:{id}:edit:*");
        let db = self.db()?;
        let mut latest = db.query_row(
            "SELECT json_extract(data,'$.input.id'), json_extract(data,'$.input.receivedAt')
             FROM gateway_events WHERE identity GLOB ?
             ORDER BY 2 DESC, sequence DESC LIMIT 1",
            [format!("message:{edits}")],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?)),
        ).optional()?;
        if has_head_inputs(&db)? && let Some(head) = db.query_row(
            "SELECT inputs.id, json_extract(inputs.data,'$.receivedAt') FROM inputs
             JOIN metadata ON metadata.key='user-source:'||inputs.id AND metadata.value='true'
             WHERE inputs.id GLOB ? ORDER BY 2 DESC, inputs.sequence DESC LIMIT 1",
            [edits],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?)),
        ).optional()? && latest.as_ref().is_none_or(|live| head.1 > live.1) {
            latest = Some(head);
        }
        Ok(latest.is_none_or(|(input, _)| message["inputId"] == input))
    }

    /// Recover the original admitted representation, not a new policy
    /// projection of that source. History is delivered directly to the head,
    /// so some sources have a head receipt but no Gateway event.
    pub(crate) fn discord_admitted_input(&self, input: &Value, confirmation: bool) -> Result<DiscordSourceReceipt> {
        let id = string(input, "id")?;
        let db = self.db()?;
        let gateway = db.query_row(
            "SELECT data FROM gateway_events WHERE identity=?",
            [format!("message:{id}")],
            |row| row.get::<_, String>(0),
        ).optional()?;
        let mut saved = if let Some(data) = gateway {
            let mut event: Value = serde_json::from_str(&data)?;
            if event["kind"] != message_event_kind(&event["input"])
                || (event["kind"] == "discord-peer-message") != input["discordPeerBotId"].is_string() {
                bail!("Invalid recorded Discord Gateway message");
            }
            event["input"].take()
        } else {
            let Some(input) = recorded_owner_input(&db, id)? else {
                return Ok(DiscordSourceReceipt::Absent);
            };
            input
        };
        let legacy_confirmation = confirmation
            && saved.get("discordOriginalText").is_none()
            && saved["text"].as_str().and_then(|text| text.strip_prefix(CONFIRMED_VOICE_DRAFT_PREFIX))
                .is_some_and(|draft| !draft.trim().is_empty());
        let mut source = saved.clone();
        let fields = source.as_object_mut().context("Invalid recorded Discord input")?;
        // Addressing is a policy projection, not part of the platform message.
        // Return the recorded projection, including its original authority.
        fields.remove("discordNameAddressed");
        if let Some(original) = fields.remove("discordOriginalText") {
            if !original.is_string() {
                bail!("Invalid recorded original Discord text");
            }
            source["text"] = original;
        } else if legacy_confirmation {
            // The legacy receipt contains a draft, not physical command text.
            // Verify every other source field before excluding this control.
            source["text"] = input["text"].clone();
        }
        // Use the existing Gateway identity check (including its narrowly
        // scoped Discord CDN signature handling), with the exact original text.
        let source = identity(serde_json::json!({"kind":"message","input":source}))?;
        let observed = identity(serde_json::json!({"kind":"message","input":input}))?;
        if saved["receivedAt"] != input["receivedAt"] || !json_equal(&source, &observed, false) {
            bail!("Discord admitted source identity conflict");
        }
        if legacy_confirmation {
            return Ok(DiscordSourceReceipt::LegacyVoiceConfirmation);
        }
        let incoming = input["attachments"].as_array().context("Invalid Discord attachments")?;
        let admitted = saved["attachments"].as_array_mut().context("Invalid recorded Discord attachments")?;
        for file in admitted {
            if let Some(fresh) = incoming.iter().find(|fresh| fresh["id"] == file["id"]) {
                file["url"] = fresh["url"].clone();
            }
        }
        Ok(DiscordSourceReceipt::Admitted(saved))
    }

    pub(crate) fn group_request(&self, id: &str) -> Result<Option<GroupRequest>> {
        let data = self.db()?.query_row(
            "SELECT data FROM gateway_events WHERE identity=? AND delivery_error IS NOT 'rejected'",
            [format!("group:{id}")],
            |row| row.get::<_, String>(0),
        ).optional()?;
        let Some(data) = data else { return Ok(None) };
        let event: Value = serde_json::from_str(&data)?;
        if event["kind"] != "group" || event["request"]["id"] != id {
            return Ok(None);
        }
        Ok(Some(GroupRequest::deserialize(&event["request"])?))
    }

    pub fn next(&self, sequence: Option<i64>) -> Result<Option<QueuedEvent>> {
        let db = self.db()?;
        let row = if let Some(sequence) = sequence {
            db.query_row(
                "SELECT sequence,data,attempted_at FROM gateway_events
                 WHERE sequence=? AND delivered_at IS NULL",
                [sequence],
                EventRow::read,
            )
            .optional()?
        } else {
            let held: bool = db.query_row(
                "SELECT EXISTS(SELECT 1 FROM metadata WHERE key = ? AND
                    json_extract(value,'$.stage') IN ('stopping','sleeping','starting','launching'))",
                [super::HEAD_ROTATION],
                |row| row.get(0),
            )?;
            if held {
                return Ok(None);
            }
            recovery::next(&db)?
        };
        let Some(row) = row else { return Ok(None) };
        let mut frame = row.decode()?;
        restore_slack_clock(&db, &mut frame.event)?;
        Ok(Some(frame))
    }

    pub(crate) fn reconciliation_event(&self, barrier: &str) -> Result<QueuedEvent> {
        self.db()?.query_row(
            "SELECT sequence,data,attempted_at FROM gateway_events WHERE delivered_at IS NULL
             AND identity LIKE 'reconnect:%' AND json_extract(data,'$.barrier')=?",
            [barrier],
            EventRow::read,
        )?.decode()
    }

    pub fn attempt(&self, sequence: i64) -> Result<()> {
        self.db()?.execute(
            "UPDATE gateway_events SET attempted_at=COALESCE(attempted_at,?) WHERE sequence=? AND delivered_at IS NULL",
            params![now()?, sequence],
        )?;
        Ok(())
    }

    pub fn receipt(&self, sequence: i64, outcome: GatewayReceipt) -> Result<()> {
        let (delivered_at, error) = match outcome {
            GatewayReceipt::Accepted => (Some(now()?), None),
            GatewayReceipt::Rejected => (Some(now()?), Some("rejected")),
            GatewayReceipt::Unresolved => (None, Some("unresolved")),
        };
        self.db()?.execute(
            "UPDATE gateway_events SET delivered_at=?,delivery_error=? WHERE sequence=? AND delivered_at IS NULL",
            params![delivered_at, error, sequence],
        )?;
        Ok(())
    }

    pub fn has_pending_answer(&self, approval_id: &str, route: &Value) -> Result<bool> {
        Ok(self.answer_for_route(approval_id, route, true)?.is_some())
    }

    /// Proves admission of this exact response, not successful HEAD delivery.
    /// A completed receipt or rejection does not erase the committed event.
    pub fn has_durable_answer(&self, id: &str, route: &Value, response_hash: &str) -> Result<bool> {
        let Some(event) = self.answer_for_route(id, route, false)? else {
            return Ok(false);
        };
        let Some(response) = event
            .get("response")
            .filter(|response| response.is_object())
        else {
            return Ok(false);
        };
        Ok(answer_digest(response)? == response_hash)
    }

    fn answer_for_route(
        &self,
        id: &str,
        route: &Value,
        pending_only: bool,
    ) -> Result<Option<Value>> {
        let data = self.db()?.query_row(
            "SELECT data FROM gateway_events WHERE identity=?1 AND (?2=0 OR delivered_at IS NULL)",
            params![format!("answer:{id}"), pending_only],
            |row| row.get::<_, String>(0),
        ).optional()?;
        let Some(data) = data else { return Ok(None) };
        let event: Value = serde_json::from_str(&data)?;
        let event_route = &event["route"];
        if event["kind"] != "answer"
            || event["approvalId"] != id
            || !event_route.is_object()
            || !route.is_object()
            || PHYSICAL_ROUTE_FIELDS
                .iter()
                .any(|field| event_route.get(*field) != route.get(*field))
            || event_route.get("topicId") != route.get("topicId")
        {
            return Ok(None);
        }
        Ok(Some(event))
    }

    pub fn pending(&self) -> Result<u64> {
        Ok(self.db()?.query_row(
            "SELECT COUNT(*) FROM gateway_events WHERE delivered_at IS NULL",
            [],
            |row| row.get(0),
        )?)
    }

    pub(crate) fn has_wake_input(&self) -> Result<bool> {
        // Controller attach, a replayed Discord connection, and Telegram's
        // adapter-owned cursor are not demand. A history gap is: the owner
        // may have written while disconnected and never send another message.
        Ok(self.db()?.query_row(
            "SELECT EXISTS(SELECT 1 FROM gateway_events
                WHERE delivered_at IS NULL
                  AND (identity NOT LIKE 'reconnect:%' OR json_extract(data,'$.historyRecovery') = 1))",
            [],
            |row| row.get(0),
        )?)
    }

    pub(crate) fn pending_barrier(&self) -> Result<Option<String>> {
        Ok(self
            .db()?
            .prepare_cached(&recovery::PENDING_BARRIER)?
            .query_row([], |row| row.get(0))
            .optional()?)
    }

    pub fn unresolved(&self) -> Result<u64> {
        Ok(self.db()?.query_row(
            "SELECT COUNT(*) FROM gateway_events WHERE delivered_at IS NULL AND delivery_error='unresolved'",
            [],
            |row| row.get(0),
        )?)
    }
}

/// Lowercase SHA-256 of compact JSON after recursively sorting object keys.
/// Array order and scalar types/values remain part of the response identity.
pub fn answer_digest(response: &Value) -> Result<String> {
    let mut canonical = response.clone();
    canonical.sort_all_objects();
    Ok(format!("{:x}", Sha256::digest(serde_json::to_vec(&canonical)?)))
}

pub(crate) fn discord_attachment_identity_url(raw: &str) -> Cow<'_, str> {
    let Ok(mut url) = Url::parse(raw) else { return Cow::Borrowed(raw) };
    if url.scheme() != "https"
        || !matches!(url.host_str(), Some("cdn.discordapp.com" | "media.discordapp.net"))
    {
        return Cow::Borrowed(raw);
    }
    let mut params: Vec<_> = url.query_pairs()
        .filter(|(key, _)| !matches!(key.as_ref(), "ex" | "is" | "hm"))
        .map(|(key, value)| (key.into_owned(), value.into_owned()))
        .collect();
    params.sort_by(|(left, _), (right, _)| left.encode_utf16().cmp(right.encode_utf16()));
    if params.is_empty() {
        url.set_query(None);
    } else {
        url.query_pairs_mut().clear().extend_pairs(params);
    }
    Cow::Owned(url.into())
}

pub(super) fn recorded_event(db: &Connection, key: &str) -> Result<Option<Value>> {
    let data = db.query_row(
        "SELECT data FROM gateway_events WHERE identity=?",
        [key],
        |row| row.get::<_, String>(0),
    ).optional()?;
    Ok(data.map(|data| serde_json::from_str(&data)).transpose()?)
}

fn has_head_inputs(db: &Connection) -> Result<bool> {
    Ok(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE name='inputs' AND type='table')",
        [],
        |row| row.get(0),
    )?)
}

fn recorded_owner_input(db: &Connection, id: &str) -> Result<Option<Value>> {
    if !has_head_inputs(db)? {
        return Ok(None);
    }
    let data = db.query_row(
        "SELECT inputs.data FROM inputs
         JOIN metadata ON metadata.key='user-source:'||inputs.id AND metadata.value='true'
         WHERE inputs.id=?",
        [id],
        |row| row.get::<_, String>(0),
    ).optional()?;
    data.as_deref().map(physical_head_input).transpose()
}

fn physical_head_input(data: &str) -> Result<Value> {
    let mut input: Value = serde_json::from_str(data)?;
    input.as_object_mut().context("Invalid recorded head input")?.remove("workflow");
    // HEAD adds a logical topic. All physical route fields must still match.
    input["route"].as_object_mut().context("Invalid recorded head route")?.remove("topicId");
    Ok(input)
}

pub(crate) fn message_event_kind(input: &Value) -> &'static str {
    if input["discordPeerBotId"].is_string() { "discord-peer-message" }
    else if input["discordNameAddressed"] == true { "discord-name-message" }
    else { "message" }
}

fn identity(mut event: Value) -> Result<Value> {
    if event["kind"] == "group" {
        let request = event.get_mut("request")
            .and_then(Value::as_object_mut)
            .context("Invalid Gateway group request")?;
        // Policy changes cannot re-admit the same source or poison a poll cursor.
        // Preserve the original recorded policy, while verifying the source payload.
        request.remove("revision");
        request.remove("mode");
        return Ok(event);
    }
    if !matches!(event["kind"].as_str(), Some("message" | "discord-peer-message" | "discord-name-message")) {
        return Ok(event);
    }
    // Ledger-only ordering does not change a redelivered platform revision.
    if let Some(fields) = event.as_object_mut() {
        fields.remove("historyDeferred");
        fields.remove("resetCommand");
    }
    let input = event
        .get_mut("input")
        .and_then(Value::as_object_mut)
        .context("Invalid Gateway input")?;
    // An adapter upgrade can add the routing view when redelivering an old
    // event. Its originally admitted data stays immutable.
    for key in ["receivedAt", "reply", "unresolvedReply", "discordContext", "routingText", "slackVerifiedRoutingBody", "ownerWrittenPrefix"] {
        input.remove(key);
    }
    let discord = input
        .get("route")
        .and_then(|route| route.get("platform"))
        .and_then(Value::as_str)
        == Some("discord");
    let files = input
        .get_mut("attachments")
        .and_then(Value::as_array_mut)
        .context("Invalid Gateway attachments")?;
    for file in &mut *files {
        let file = file.as_object_mut().context("Invalid Gateway attachment")?;
        file.remove("voice");
        file.remove("durationSeconds");
        if discord
            && let Some(location) = file.get_mut("url")
            && let Some(raw) = location.as_str()
        {
            *location = Value::String(discord_attachment_identity_url(raw).into_owned());
        }
    }
    files.sort_by(|a, b| a["id"].as_str().cmp(&b["id"].as_str()));
    Ok(event)
}
