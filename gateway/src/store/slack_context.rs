use anyhow::Result;
use rusqlite::{Connection, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::{
    AuthorityError, PHYSICAL_ROUTE_FIELDS, Store, get_meta, js_trim, json_equal,
    restart::original_owner_context_source, set_meta,
};

const INVALID: AuthorityError = AuthorityError("Invalid Slack context request");
const SOURCE: AuthorityError =
    AuthorityError("Slack context requires an original received owner message or command");
const SCOPE: AuthorityError = AuthorityError("Slack context destination is unrelated to its source");
const CONFLICT: AuthorityError = AuthorityError("Slack purpose source identity conflict");

enum Action<'a> {
    Inspect,
    List,
    Change(Option<&'a str>),
}

pub(crate) struct Request<'a> {
    source_id: &'a str,
    route: &'a Value,
    raw: &'a Value,
    action: Action<'a>,
}

#[derive(Deserialize, Serialize)]
struct Receipt {
    request: Value,
    result: Vec<Note>,
}

#[derive(Deserialize, Serialize)]
pub(crate) struct Note {
    route: Value,
    pub(crate) purpose: String,
}

impl Note {
    pub(crate) fn in_thread(&self) -> bool {
        !self.route["threadId"].is_null()
    }
}

fn bounded(value: &Value, max: usize) -> Option<&str> {
    value.as_str().filter(|text| {
        !js_trim(text).is_empty() && text.encode_utf16().count() <= max
    })
}

impl<'a> Request<'a> {
    pub(crate) fn parse(operation: &str, value: &'a Value) -> Result<Self, AuthorityError> {
        let data = value.as_object().ok_or(INVALID)?;
        let source_id = bounded(&value["sourceId"], 1000).ok_or(INVALID)?;
        let route = &value["route"];
        let fields = route.as_object().ok_or(INVALID)?;
        if fields.len() != PHYSICAL_ROUTE_FIELDS.len()
            || route["platform"] != "slack"
            || ["accountId", "authorityId", "channelId"].into_iter()
                .any(|key| route[key].as_str().is_none_or(str::is_empty))
            || ["guildId", "threadId"].into_iter().any(|key| {
                !fields.get(key).is_some_and(|value| {
                    value.is_null() || value.as_str().is_some_and(|id| !id.is_empty())
                })
            })
        {
            return Err(INVALID);
        }
        let action = match (operation, value["action"].as_str(), data.len()) {
            ("inspectSlackContext", None, 2) => Action::Inspect,
            ("slackPurpose", Some("list"), 3) => Action::List,
            ("slackPurpose", Some("clear"), 3) => Action::Change(None),
            ("slackPurpose", Some("set"), 4) => {
                Action::Change(Some(bounded(&value["purpose"], 4000).ok_or(INVALID)?))
            }
            _ => return Err(INVALID),
        };
        Ok(Self { source_id, route, raw: value, action })
    }

    fn check_source(&self, db: &Connection) -> Result<()> {
        let input = original_owner_context_source(db, self.source_id, SOURCE)?;
        let source = &input["route"];
        if input["id"] != self.source_id || !input["pickerSelection"].is_null()
            || input["messageId"].as_str().is_some_and(|ts| {
                let account = source["accountId"].as_str().unwrap_or_default();
                let channel = source["channelId"].as_str().unwrap_or_default();
                self.source_id.starts_with(&format!("slack:{account}:{channel}:{ts}:edit:"))
            })
        {
            return Err(SOURCE.into());
        }
        if PHYSICAL_ROUTE_FIELDS.into_iter().filter(|key| *key != "threadId")
            .any(|key| source[key] != self.route[key])
            || source["threadId"] != self.route["threadId"]
                && (matches!(self.action, Action::Inspect) || !self.route["threadId"].is_null())
        {
            return Err(SCOPE.into());
        }
        Ok(())
    }

    pub(crate) fn is_inspection(&self) -> bool {
        matches!(self.action, Action::Inspect)
    }
}

fn route_key(route: &Value) -> Value {
    Value::Array(PHYSICAL_ROUTE_FIELDS.map(|key| route[key].clone()).to_vec())
}

fn note_key(route: &Value) -> String {
    format!("slack:purpose:{}", route_key(route))
}

fn notes(db: &Connection, route: &Value) -> Result<Vec<Note>> {
    let mut parent = route.clone();
    parent["threadId"] = Value::Null;
    let mut result = Vec::new();
    for target in [&parent, route].into_iter().take(if route == &parent { 1 } else { 2 }) {
        if let Some(purpose) = get_meta(db, &note_key(target))? {
            result.push(Note { route: target.clone(), purpose });
        }
    }
    Ok(result)
}

impl Store {
    pub(crate) fn validate_slack_context_source(&self, request: &Request<'_>) -> Result<()> {
        let db = self.db()?;
        request.check_source(&db)
    }

    pub(crate) fn slack_context_notes(&self, request: &Request<'_>) -> Result<Vec<Note>> {
        let mut db = self.db()?;
        let behavior = match request.action {
            Action::Inspect | Action::List => TransactionBehavior::Deferred,
            Action::Change(_) => TransactionBehavior::Immediate,
        };
        let tx = db.transaction_with_behavior(behavior)?;
        // Recheck after the remote membership read, inside the note transaction.
        request.check_source(&tx)?;
        let Action::Change(purpose) = request.action else {
            return notes(&tx, request.route);
        };
        let receipt_key = format!(
            "slack:purpose-receipt:{}", json!([request.source_id, route_key(request.route)])
        );
        if let Some(saved) = get_meta(&tx, &receipt_key)? {
            let saved: Receipt = serde_json::from_str(&saved)?;
            if !json_equal(&saved.request, request.raw, false) {
                return Err(CONFLICT.into());
            }
            return Ok(saved.result);
        }
        let key = note_key(request.route);
        if let Some(purpose) = purpose {
            set_meta(&tx, &key, purpose)?;
        } else {
            tx.execute("DELETE FROM metadata WHERE key=?", [&key])?;
        }
        let result = notes(&tx, request.route)?;
        let receipt = json!({ "request": request.raw, "result": result });
        set_meta(&tx, &receipt_key, &receipt.to_string())?;
        tx.commit()?;
        Ok(result)
    }
}
