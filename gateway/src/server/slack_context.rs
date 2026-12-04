use serde_json::{Value, json};

use crate::store::purpose_request::ContextRequest;

use super::super::{Hub, protocol::{WireResult, rejected}};

impl Hub {
    pub(super) async fn slack_context_effect(&self, operation: &str, data: &Value) -> WireResult<Value> {
        let request = ContextRequest::parse(operation, data)
            .ok_or_else(|| rejected("Invalid Slack context request"))?;
        self.store.validate_slack_context_source(&request)?;
        // Both effects require the same authenticated membership read. Only
        // local SQLite metadata changes; Slack itself is never written.
        let mut snapshot = self.adapters.effect("inspectSlackContext", std::slice::from_ref(data)).await?;
        let notes = self.store.slack_context_notes(&request)?;
        if !request.is_inspection() {
            return Ok(json!(notes));
        }
        for note in notes {
            let target = if note.in_thread() { "thread" } else { "channel" };
            snapshot[target]["purpose"] = json!(note.purpose);
        }
        Ok(snapshot)
    }
}
