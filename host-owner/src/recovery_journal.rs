use serde_json::Value;

pub(crate) const FIELD: &str = "recoveryJournal";

pub(crate) enum Scope {
    All,
    From(String),
}

impl Scope {
    pub(crate) fn parse(query: &Value) -> Option<Self> {
        if query == true { return Some(Self::All); }
        let fields = query.as_object()?;
        if fields.len() != 1 { return None; }
        Some(Self::From(fields.get("from")?.as_str()?.to_owned()))
    }
}

/// Keep the same native entry sequence within the consumer's scope.
/// Only discard material headRecoveryEvidence cannot see. In particular, keep
/// assistant and receipt payloads intact: quota, passive-output checks and the
/// JS fingerprint require their exact values and the receipt's property order.
pub(crate) fn project(data: &mut Value, scope: &Scope) {
    let Some(entries) = data.get_mut("entries").and_then(Value::as_array_mut) else {
        return;
    };
    if let Scope::From(id) = scope {
        // Evidence uses the first matching ID, even if later IDs repeat. A missing
        // cursor cannot prove anything. The cursor row itself supplies only its ID.
        let Some(first) = entries.iter().position(|entry| entry.get("id").and_then(Value::as_str) == Some(id)) else {
            entries.clear();
            return;
        };
        entries.drain(..first);
        entries[0] = serde_json::json!({ "id": id });
    }
    for entry in entries {
        let extra: &[&str] = match entry.get("type").and_then(Value::as_str) {
            Some("message") => {
                if let Some(message) = entry.get_mut("message").and_then(Value::as_object_mut)
                    && message.get("role").and_then(Value::as_str) != Some("assistant")
                {
                    message.retain(|key, _| matches!(key.as_str(), "role" | "stopReason"));
                }
                &["message"]
            }
            Some("custom") => match entry.get("customType").and_then(Value::as_str) {
                Some("rpc_prompt_result") => &["data", "timestamp"],
                Some("rpc_agent_start" | "provider_refusal" | "session_exit") => &["data"],
                _ => &[],
            },
            Some("custom_message") if entry["customType"] == "eval-state-context" => &["content"],
            Some("model_usage") => &["usage"],
            _ => &[],
        };
        if let Some(fields) = entry.as_object_mut() {
            fields.retain(|key, _| {
                matches!(key.as_str(), "id" | "type" | "customType") || extra.contains(&key.as_str())
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::project;
    use serde_json::{Value, json};

    #[test]
    fn cursor_keeps_the_first_match_and_preserves_every_later_row() {
        let entries = json!({"entries":[{"id":"before"},{"id":"a","data":42},null,{"id":"a","type":"model_usage","usage":null},{"id":"after"}]});
        let mut found = entries.clone();
        project(&mut found, &super::Scope::From("a".into()));
        assert_eq!(found["entries"], json!([{"id":"a"},null,{"id":"a","type":"model_usage","usage":null},{"id":"after"}]));
        let mut missing = entries;
        project(&mut missing, &super::Scope::From("absent".into()));
        assert_eq!(missing["entries"], json!([]));
    }

    #[test]
    fn recovery_journal_preserves_opaque_proof_and_effect_inputs() {
        let mut data = json!({"entries": [
            {"id": "duplicate", "type": "custom", "customType": "rpc_agent_start", "data": {
                "sessionId": "fixture", "sessionFile": "/fixture.jsonl", "hostPid": 9,
                "instanceKey": "run", "runOrdinal": 1,
            }},
            {"id": "duplicate", "type": "message", "message": {"role": "user", "content": "not evidence"}},
            {"id": "assistant", "type": "message", "message": {"role": "assistant", "stopReason": "error",
                "errorMessage": "quota", "providerPayload": null, "usage": {"server": {"search": 1}},
                "content": [{"type": "future-tool", "payload": {"z": 1, "a": 2}}],
            }},
            {"id": "refused", "type": "custom", "customType": "provider_refusal", "data": {
                "stopType": "sensitive", "content": [{"type": "fallback", "from": {"model": "x"}, "to": null}],
            }},
            {"id": "receipt", "type": "custom", "customType": "rpc_prompt_result",
                "timestamp": "Jan 1 2026 10:00:00 GMT", "data": {"hostPid": 9, "frame": {
                    "status": "error", "id": "request", "error": {"message": "quota", "code": "usage_limit_reached"},
                    "extension": {"z": 0.0000001, "9": null, "2": false, "a": 9007199254740993_u64},
                }},
            },
            {"id": "usage", "type": "model_usage", "usage": {"server": ["1", -1, 0, 1]}},
            {"id": "exit", "type": "custom", "customType": "session_exit", "data": {
                "reason": "fixture", "kind": "normal", "recordedAt": "", "pendingToolCalls": null,
            }},
            {"id": "snapshot", "type": "custom_message", "customType": "eval-state-context", "content": null},
            {"id": "foreign", "type": "custom", "customType": "rpc_prompt_result", "data": [1, null]},
            {"id": null, "type": {"z": 0, "a": 1}, "customType": ["future"], "payload": "not evidence"},
            [null], null,
        ]});
        let original = data["entries"].as_array().unwrap().clone();
        project(&mut data, &super::Scope::All);
        let projected = data["entries"].as_array().unwrap();
        let encoded = |row: &Value| serde_json::to_string(row).unwrap();
        // These entire rows contain the values used by the JS proof. Compare
        // the encoding too, since Value equality ignores field order.
        for index in [0, 2, 3, 4, 5, 6, 7, 8, 10, 11] {
            assert_eq!(encoded(&projected[index]), encoded(&original[index]));
        }
        assert_eq!(projected[1], json!({"id": "duplicate", "type": "message", "message": {"role": "user"}}));
        assert_eq!(encoded(&projected[9]), r#"{"id":null,"type":{"z":0,"a":1},"customType":["future"]}"#);
        assert_eq!(projected.len(), original.len());
    }
}
