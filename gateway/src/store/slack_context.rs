use anyhow::Result;
use rusqlite::{Connection, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::{
    AuthorityError, PHYSICAL_ROUTE_FIELDS, Store, get_meta, json_equal,
    purpose_request::{Action, ContextRequest, related_route},
    restart::original_owner_context_source, set_meta,
};

const SOURCE: AuthorityError =
    AuthorityError("Slack context requires an original received owner message or command");
const SCOPE: AuthorityError = AuthorityError("Slack context destination is unrelated to its source");
const CONFLICT: AuthorityError = AuthorityError("Slack purpose source identity conflict");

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

impl ContextRequest<'_> {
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
        if !related_route(source, self.route, !self.is_inspection()) {
            return Err(SCOPE.into());
        }
        Ok(())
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
    pub(crate) fn validate_slack_context_source(&self, request: &ContextRequest<'_>) -> Result<()> {
        let db = self.db()?;
        request.check_source(&db)
    }

    pub(crate) fn slack_context_notes(&self, request: &ContextRequest<'_>) -> Result<Vec<Note>> {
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
