use std::collections::HashMap;

use serde_json::{Map, Value, json};

pub(crate) const FIELD: &str = "modelJournal";
const PROMOTION: &str = "superagent_lane_model_promotion";

pub(crate) enum Query<'a> {
    Default,
    Fallback { after: Option<&'a str> },
}

impl<'a> Query<'a> {
    pub(crate) fn parse(value: &'a Value) -> Option<Self> {
        let fields = value.as_object()?;
        match fields.get("kind")?.as_str()? {
            "default" if fields.len() == 1 => Some(Self::Default),
            "fallback" if fields.len() == 1 => Some(Self::Fallback { after: None }),
            "fallback" if fields.len() == 2 => Some(Self::Fallback {
                after: Some(fields.get("after")?.as_str()?),
            }),
            _ => None,
        }
    }
}

fn nonempty(value: &Value) -> Option<&str> {
    value.as_str().filter(|text| !text.is_empty())
}

/// Use the single stock reply, not the file or a separate cursor query.
/// Validate all IDs, then walk the exact active branch, newest first.
fn active(data: &Value, query: Query<'_>) -> Option<Value> {
    let entries = data.get("entries")?.as_array()?;
    let leaf = data.get("leafId")?;
    if leaf.is_null() && entries.is_empty() {
        return Some(json!({"leaf": null, "changes": []}));
    }
    let mut cursor = Some(nonempty(leaf)?);
    let mut by_id = HashMap::with_capacity(entries.len());
    for entry in entries {
        let id = nonempty(entry.get("id")?)?;
        if by_id.insert(id, entry).is_some() {
            return None;
        }
    }

    let default = matches!(query, Query::Default);
    let after = match query {
        Query::Default => None,
        Query::Fallback { after } => after,
    };
    let mut crossed = after.is_none();
    let mut changes = Vec::new();
    let mut receipts = HashMap::new();
    let mut promotion = None;
    while let Some(id) = cursor {
        // Removal rejects cycles as well as missing links.
        let entry = by_id.remove(id)?;
        cursor = match entry.get("parentId")? {
            Value::Null => None,
            parent => Some(nonempty(parent)?),
        };
        if Some(id) == after {
            if changes.is_empty() {
                return None;
            }
            crossed = true;
        }
        if entry["type"] == "model_change" {
            let model = nonempty(entry.get("model")?)?;
            let role = match entry.get("role") {
                Some(role) => Some(role.as_str()?),
                None => None,
            };
            let fallback = match entry.get("resolvedModelIsFallback") {
                Some(flag) => Some(flag.as_bool()?),
                None => None,
            };
            if !default || (changes.is_empty() && role.unwrap_or("default") == "default") {
                let mut change = Map::from_iter([
                    ("id".into(), json!(id)),
                    ("model".into(), json!(model)),
                ]);
                if let Some(role) = role {
                    change.insert("role".into(), json!(role));
                }
                if let Some(fallback) = fallback {
                    change.insert("resolvedModelIsFallback".into(), json!(fallback));
                }
                changes.push(Value::Object(change));
                if default {
                    promotion = receipts.get(id).copied();
                }
            }
        } else if default && changes.is_empty() && entry["type"] == "custom"
            && entry["customType"] == PROMOTION
            && let Some(receipt) = entry.get("data")
            && let Some(target) = receipt.get("entryId").and_then(Value::as_str)
        {
            receipts.entry(target).or_insert(receipt);
        }
    }
    if !crossed {
        return None;
    }
    let mut projected = Map::from_iter([
        ("leaf".into(), leaf.clone()),
        ("changes".into(), Value::Array(changes)),
    ]);
    if let Some(receipt) = promotion {
        // Return the exact model object for the controller's selector check.
        let fields = ["model", "selector"]
            .into_iter()
            .filter_map(|key| Some((key.to_owned(), receipt.get(key)?.clone())));
        projected.insert("promotionReceipt".into(), Value::Object(Map::from_iter(fields)));
    }
    Some(Value::Object(projected))
}

pub(crate) fn project(data: &Value, query: Query<'_>) -> Value {
    Value::Object(Map::from_iter([(FIELD.into(), active(data, query).unwrap_or(Value::Null))]))
}
