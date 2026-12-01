use serde_json::{Value, json};

use crate::adapter::EffectError;

use super::{Inner, wire::Route};

impl Inner {
    pub(super) async fn inspect_context(&self, route: Route) -> Result<Value, EffectError> {
        let channel = self.destination(&route).await?;
        let kind = if route.guild_id.is_some() { "workspace" } else { "dm" };
        let mut result = json!({"kind": kind, "channel": {"id": route.channel_id}});
        if let Some(name) = channel.name.as_str() {
            result["channel"]["name"] = json!(name);
        }
        for (key, field) in [("topic", channel.topic), ("slackPurpose", channel.purpose)] {
            if let Some(value) = field["value"].as_str() {
                result["channel"][key] = if value.is_empty() { Value::Null } else { json!(value) };
            }
        }
        if let Some(thread) = route.thread_id {
            result["thread"] = json!({"id": thread, "parentId": route.channel_id});
        }
        Ok(result)
    }
}
