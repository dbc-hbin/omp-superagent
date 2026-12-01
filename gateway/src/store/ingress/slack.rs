use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, OptionalExtension};
use serde_json::{Number, Value, json};

use crate::slack::valid_timestamp;

use super::{identity, json_equal, physical_head_input, recorded_owner_input, string};

pub(super) fn recorded_slack_head_input(db: &Connection, id: &str) -> Result<Option<Value>> {
    let has_deferred: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE name='deferred_routing' AND type='table')",
        [],
        |row| row.get(0),
    )?;
    if has_deferred {
        // HEAD reconciles this queue before it looks for a completed input.
        // A deferred row was already authenticated but has no user-source
        // metadata until HEAD finishes routing it.
        let data = db
            .query_row("SELECT data FROM deferred_routing WHERE id=?", [id], |row| {
                row.get::<_, String>(0)
            })
            .optional()?;
        if let Some(data) = data {
            return physical_head_input(&data).map(Some);
        }
    }
    recorded_owner_input(db, id)
}

#[derive(Clone, Copy)]
pub(super) struct SlackSource<'a> {
    pub(super) id: &'a str,
    timestamp: &'a str,
}

impl<'a> SlackSource<'a> {
    pub(super) fn from_input(input: &'a Value) -> Result<Self> {
        let route = &input["route"];
        ensure!(
            route["platform"] == "slack" && input.get("invocationId").is_none(),
            "Invalid Slack physical message"
        );
        let account = string(route, "accountId")?;
        let channel = string(route, "channelId")?;
        let message = string(input, "messageId")?;
        let id = string(input, "id")?;
        let base = format!("slack:{account}:{channel}:{message}:");
        let revision = id.strip_prefix(&base).context("Invalid Slack source identity")?;
        ensure!(valid_timestamp(message), "Invalid Slack message timestamp");
        let timestamp = if revision == "original" {
            message
        } else {
            let (timestamp, digest) = revision
                .strip_prefix("edit:")
                .and_then(|revision| revision.split_once(':'))
                .context("Invalid Slack source revision")?;
            ensure!(
                valid_timestamp(timestamp)
                    && digest.len() == 24
                    && digest.bytes().all(|byte| byte.is_ascii_hexdigit()),
                "Invalid Slack source revision"
            );
            timestamp
        };
        Ok(Self { id, timestamp })
    }

    pub(super) fn verify_replay(&self, saved: &Value, observed: &Value, legacy: Option<&Value>) -> Result<()> {
        let saved_clock = saved["receivedAt"].as_f64().context("Invalid saved Slack timestamp")?.to_bits();
        let observed_clock = observed["receivedAt"].as_f64().context("Invalid Slack timestamp")?.to_bits();
        ensure!(
            saved_clock == observed_clock || self.other_clock(observed_clock) == Some(saved_clock),
            "Gateway ingress identity conflict"
        );
        ensure!(slack_payload_matches(saved, observed, legacy)?, "Gateway ingress identity conflict");
        Ok(())
    }

    fn other_clock(&self, clock: u64) -> Option<u64> {
        // The adapter derives milliseconds from the original message or the
        // authored edit, not from the time of delivery.
        let millis = self.timestamp.parse::<f64>().ok()? * 1_000.0;
        let canonical = millis.to_bits();
        let legacy = legacy_slack_clock(millis)?.to_bits();
        if canonical == legacy {
            None
        } else if clock == canonical {
            Some(legacy)
        } else if clock == legacy {
            Some(canonical)
        } else {
            None
        }
    }
}

fn legacy_slack_clock(millis: f64) -> Option<f64> {
    // With serde_json 1.0.154's default decoder, a serialized Slack clock's
    // integer significand was rounded to f64 before decimal rescaling.
    let wire = Number::from_f64(millis)?.to_string();
    let (mantissa, exponent) = match wire.split_once('e') {
        Some((mantissa, exponent)) => (mantissa, exponent.parse::<i32>().ok()?),
        None => (wire.as_str(), 0),
    };
    let (whole, fraction) = mantissa.split_once('.').unwrap_or((mantissa, ""));
    let mut significand = whole.parse::<u64>().ok()?;
    for digit in fraction.bytes() {
        significand = significand.checked_mul(10)?.checked_add(u64::from(digit - b'0'))?;
    }
    let exponent = exponent.checked_sub(i32::try_from(fraction.len()).ok()?)?;
    let scale = format!("1e{}", exponent.unsigned_abs()).parse::<f64>().ok()?;
    // Deliberately reproduce the old integer-to-binary64 rounding.
    let significand = significand as f64;
    Some(if exponent < 0 { significand / scale } else { significand * scale })
}

fn slack_payload_matches(saved: &Value, observed: &Value, legacy: Option<&Value>) -> Result<bool> {
    let source_identity = |input| identity(json!({"kind":"message","input":input}));
    let recorded = source_identity(saved)?;
    if json_equal(&recorded, &source_identity(observed)?, false) {
        return Ok(true);
    }
    if let Some(legacy) = legacy {
        return Ok(json_equal(&recorded, &source_identity(legacy)?, false));
    }
    Ok(false)
}

pub(super) fn restore_slack_clock(db: &Connection, event: &mut Value) -> Result<()> {
    if event["kind"] != "message" || event["input"]["route"]["platform"] != "slack" {
        return Ok(());
    }
    let input = &mut event["input"];
    let Ok(source) = SlackSource::from_input(input) else { return Ok(()) };
    let Some(other) = input["receivedAt"].as_f64().and_then(|clock| source.other_clock(clock.to_bits())) else {
        return Ok(());
    };
    // A lost ACK can leave the original row pending after HEAD retained the
    // old wire clock. Replay only that proven clock; never rewrite either row
    // or replace other parts of the message from a different receipt.
    if let Some(mut head) = recorded_slack_head_input(db, source.id)?
        && head["receivedAt"].as_f64().map(f64::to_bits) == Some(other)
        && slack_payload_matches(&head, input, None)?
    {
        input["receivedAt"] = head["receivedAt"].take();
    }
    Ok(())
}
