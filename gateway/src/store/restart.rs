use std::fmt;

use anyhow::Result;
use rusqlite::{Connection, OptionalExtension, TransactionBehavior};
use serde_json::Value;

use super::{Store, get_meta, json_equal, purpose_request::related_route, set_meta, string};
use crate::release::{self, ACTIVE_RELEASE};

#[derive(Debug)]
pub(crate) struct AuthorityError(pub &'static str);

impl fmt::Display for AuthorityError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.0)
    }
}

impl std::error::Error for AuthorityError {}

const RESTART_SOURCE: AuthorityError = AuthorityError(
    "Gateway restart requires its original completed owner command and sent acknowledgement",
);
const RESTART_CONFLICT: AuthorityError = AuthorityError("Gateway restart identity conflict");
const PURPOSE_SOURCE: AuthorityError =
    AuthorityError("Discord purpose requires an original received owner source");

pub(super) fn original_owner_context_source(
    db: &Connection,
    source_id: &str,
    denied: AuthorityError,
) -> Result<Value> {
    let data: Option<String> = db
        .query_row(
            "SELECT inputs.data FROM inputs
             JOIN metadata ON metadata.key='user-source:'||inputs.id AND metadata.value='true'
             WHERE inputs.id=? AND inputs.state<>'cancelled'",
            [source_id],
            |row| row.get(0),
        )
        .optional()?;
    let data = data.ok_or(denied)?;
    Ok(serde_json::from_str(&data)?)
}

impl Store {
    pub fn validate_discord_purpose(&self, request: &Value) -> Result<()> {
        let source_id = string(request, "sourceId")?;
        let db = self.db()?;
        let tx = db.unchecked_transaction()?;
        let input = original_owner_context_source(&tx, source_id, PURPOSE_SOURCE)?;
        if input["id"] != source_id {
            return Err(AuthorityError("Discord purpose source identity mismatch").into());
        }
        let source = &input["route"];
        let destination = &request["route"];
        if source["platform"] != "discord"
            || destination["platform"] != "discord"
            || !related_route(source, destination, true)
        {
            return Err(AuthorityError(
                "Discord purpose destination is unrelated to the original source",
            )
            .into());
        }
        Ok(tx.commit()?)
    }

    pub fn get_restart(&self, request_id: Option<&str>) -> Result<Option<Value>> {
        let db = self.db()?;
        get_restart(&db, request_id)
    }

    pub fn validate_restart(&self, request: &Value) -> Result<Value> {
        let db = self.db()?;
        let tx = db.unchecked_transaction()?;
        let input = validate_restart(&tx, request)?;
        tx.commit()?;
        Ok(input)
    }

    pub fn set_restart(&self, record: &Value) -> Result<()> {
        let id = string(record, "requestId")?;
        let input_id = string(record, "inputId")?;
        let source_key = format!("gateway:restart-source:{input_id}");
        let mut db = self.db()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let previous = get_restart(&tx, Some(id))?;
        let latest = get_restart(&tx, None)?;
        let source = get_meta(&tx, &source_key)?;
        if source.as_deref().is_some_and(|source| source != id)
            || previous.as_ref().is_some_and(|previous| {
                [
                    "inputId",
                    "ackOutputId",
                    "gatewayPid",
                    "engine",
                    "headPid",
                    "sessionId",
                    "sessionFile",
                    "releaseUpdate",
                ]
                .iter()
                .any(|key| previous.get(key) != record.get(key))
            })
        {
            return Err(RESTART_CONFLICT.into());
        }
        if previous.is_none() {
            let input = validate_restart(&tx, record)?;
            if !json_equal(&input["releaseUpdate"], &record["releaseUpdate"], false) {
                return Err(RESTART_SOURCE.into());
            }
        }
        let serialized = serde_json::to_string(record)?;
        set_meta(&tx, &format!("gateway:restart:{id}"), &serialized)?;
        // A late update belongs only to its request, not to the latest receipt.
        if previous.is_none()
            || latest
                .as_ref()
                .is_none_or(|latest| latest["requestId"] == id)
        {
            set_meta(&tx, "gateway:restart", &serialized)?;
        }
        set_meta(&tx, &source_key, id)?;
        tx.commit()?;
        Ok(())
    }

    pub(crate) fn confirm_release_restart(
        &self, record: &Value, active: &Value, agy_selection: Option<&str>,
    ) -> Result<()> {
        let id = string(record, "requestId")?;
        let input_id = string(record, "inputId")?;
        let mut db = self.db()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if record["state"] != "started" || !record["successorPid"].is_u64()
            || !record["replacementPid"].is_u64() || record["releaseUpdate"].is_null()
            || active["requestId"] != id || record["releaseUpdate"] != active["target"]
            || get_restart(&tx, None)?.as_ref() != Some(record)
            || get_meta(&tx, "gateway:restart-active")?.is_some_and(|other| !other.is_empty())
        {
            return Ok(());
        }
        let Some(raw) = get_meta(&tx, "head:restart-fence")?.filter(|raw| !raw.is_empty()) else {
            return Ok(());
        };
        if get_meta(&tx, &format!("head:restart:{input_id}"))?.as_ref() != Some(&raw) {
            return Ok(());
        }
        let fence: Value = serde_json::from_str(&raw)?;
        let ready: Value = match get_meta(&tx, &format!("head:release-ready:{id}"))? {
            Some(raw) => serde_json::from_str(&raw)?,
            None => return Ok(()),
        };
        let initialized = if let Some(selection) = agy_selection {
            let input = validate_restart(&tx, record)?;
            let socket: Value = match get_meta(&tx, "gateway:socket")? {
                Some(raw) => serde_json::from_str(&raw)?,
                None => return Ok(()),
            };
            record["engine"] == "agy" && fence["engine"] == "agy"
                && record["sessionFile"] == "" && record["sessionId"].as_str().is_some_and(|s| !s.trim().is_empty())
                && ["gatewayPid", "headPid", "successorPid", "replacementPid"].iter()
                    .all(|key| record[key].as_u64().is_some_and(|pid| pid > 0))
                && record["successorPid"] != record["gatewayPid"] && record["replacementPid"] != record["headPid"]
                && socket["pid"] == record["successorPid"] && fence["checkpoint"]["agySelection"] == selection
                && input["releaseUpdate"] == record["releaseUpdate"]
                && get_restart(&tx, Some(id))?.as_ref() == Some(record)
                && get_meta(&tx, &format!("gateway:restart-source:{input_id}"))?.as_deref() == Some(id)
                && get_meta(&tx, "head:engine")?.as_deref() == Some("agy")
                && get_meta(&tx, "head:agy:sessionId")?.as_deref() == record["sessionId"].as_str()
                && get_meta(&tx, "main:sessionId")?.as_deref() == record["sessionId"].as_str()
        } else {
            let bootstrap: Value = match get_meta(&tx, "head:preset-bootstrap")? {
                Some(raw) => serde_json::from_str(&raw)?,
                None => return Ok(()),
            };
            record["engine"].as_str().unwrap_or("omp") == "omp"
                && fence["engine"].as_str().unwrap_or("omp") == "omp"
                && bootstrap["sessionId"] == record["sessionId"] && bootstrap["state"] == "complete"
        };
        let stop = get_meta(&tx, "gateway:operator-stop")?;
        if ["requestId", "inputId", "ackOutputId", "sessionId", "sessionFile", "releaseUpdate"]
            .iter().all(|key| fence[key] == record[key])
            && fence["ownerPid"] == record["headPid"]
            && matches!(fence["state"].as_str(), Some("handoff" | "accepted" | "uncertain"))
            && fence["checkpoint"].is_object()
            && ready["gatewayPid"] == record["successorPid"]
            && ready["headPid"] == record["replacementPid"]
            && fence["stopBoundary"].as_str() == stop.as_deref()
            && initialized
        {
            set_meta(&tx, ACTIVE_RELEASE, &serde_json::to_string(active)?)?;
        }
        tx.commit()?;
        Ok(())
    }
}

fn get_restart(db: &Connection, request_id: Option<&str>) -> Result<Option<Value>> {
    let key = match request_id {
        Some(id) => format!("gateway:restart:{id}"),
        None => "gateway:restart".to_owned(),
    };
    match get_meta(db, &key)? {
        Some(value) => Ok(serde_json::from_str(&value)?),
        None => Ok(None),
    }
}

fn validate_restart(db: &Connection, request: &Value) -> Result<Value> {
    let input_id = string(request, "inputId")?;
    let ack_id = string(request, "ackOutputId")?;
    if get_meta(db, &format!("user-source:{input_id}"))?.as_deref() != Some("true") {
        return Err(RESTART_SOURCE.into());
    }
    let source = db
        .query_row(
            "SELECT data,target,state FROM inputs WHERE id=?",
            [input_id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, Option<String>>(1)?,
                    row.get::<_, String>(2)?,
                ))
            },
        )
        .optional()?;
    let Some((data, target, state)) = source else {
        return Err(RESTART_SOURCE.into());
    };
    if target.as_deref() != Some("main") || state != "done" {
        return Err(RESTART_SOURCE.into());
    }
    let input: Value = serde_json::from_str(&data)?;
    let text = input["text"].as_str().unwrap_or_default();
    if input["id"] != input_id {
        return Err(RESTART_SOURCE.into());
    }
    if text == release::COMMAND {
        let route = &input["route"];
        let source = super::ingress::recorded_event(db, &format!("message:{input_id}"))?
            .ok_or(RESTART_SOURCE)?;
        let original = &source["input"];
        if source["kind"] != "message" || input["releaseUpdate"].is_null()
            || route["platform"] != "discord" || !route["guildId"].is_null()
            || !route["threadId"].is_null() || input["messageId"] != Value::Null
            || !input["interactionId"].is_string() || original["interactionId"] != input["interactionId"]
            || original["text"] != release::COMMAND
            || !json_equal(&original["releaseUpdate"], &input["releaseUpdate"], false)
            || ["platform", "accountId", "authorityId", "guildId", "channelId", "threadId"]
                .iter().any(|key| original["route"][key] != route[key])
        {
            return Err(RESTART_SOURCE.into());
        }
    } else if js_trim(text) != "/restart" || input.get("releaseUpdate").is_some() {
        return Err(RESTART_SOURCE.into());
    }
    if input["route"]["platform"] == "telegram" && input["pickerSelection"].is_null() {
        // A sent reply to a formatted example is not a restart acknowledgement.
        let blocked = input["telegramProtectedCommand"]
            .as_bool()
            .unwrap_or_else(|| {
                input["routingText"].as_str().is_some_and(|view| {
                    js_trim(view) != "/restart"
                        || view.split('/').next() != text.split('/').next()
                })
            });
        if blocked {
            return Err(RESTART_SOURCE.into());
        }
    }
    let ack = db
        .query_row(
            "SELECT source_id,route,state,remote_id FROM outputs WHERE id=?",
            [ack_id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, Option<String>>(3)?,
                ))
            },
        )
        .optional()?;
    let Some((source_id, route, state, remote_id)) = ack else {
        return Err(RESTART_SOURCE.into());
    };
    if source_id != input_id
        || state != "sent"
        || remote_id.as_deref().map(js_trim).is_none_or(str::is_empty)
        || !json_equal(&serde_json::from_str(&route)?, &input["route"], false)
    {
        return Err(RESTART_SOURCE.into());
    }
    Ok(input)
}

pub(crate) fn js_whitespace(c: char) -> bool {
    matches!(c,
        '\u{9}'..='\u{d}' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}'
            | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}'
    )
}

pub(crate) fn js_trim(value: &str) -> &str {
    value.trim_matches(js_whitespace)
}
