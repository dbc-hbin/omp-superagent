use serde_json::Value;

use super::{PHYSICAL_ROUTE_FIELDS, js_trim};

pub(super) enum Action<'a> {
    Inspect,
    List,
    Change(Option<&'a str>),
}

pub(crate) struct ContextRequest<'a> {
    pub(super) source_id: &'a str,
    pub(super) route: &'a Value,
    pub(super) raw: &'a Value,
    pub(super) action: Action<'a>,
}

impl<'a> ContextRequest<'a> {
    pub(crate) fn parse(operation: &str, value: &'a Value) -> Option<Self> {
        let platform = match operation {
            "inspectSlackContext" | "slackPurpose" => "slack",
            "discordPurpose" => "discord",
            _ => return None,
        };
        let data = value.as_object()?;
        let source_id = bounded(&value["sourceId"], 1000)?;
        let route = &value["route"];
        let fields = route.as_object()?;
        if fields.len() != PHYSICAL_ROUTE_FIELDS.len()
            || route["platform"] != platform
            || ["accountId", "authorityId", "channelId"]
                .into_iter()
                .any(|key| route[key].as_str().is_none_or(str::is_empty))
            || ["guildId", "threadId"].into_iter().any(|key| {
                !fields.get(key).is_some_and(|value| {
                    value.is_null() || value.as_str().is_some_and(|id| !id.is_empty())
                })
            })
            || platform == "discord" && route["guildId"].is_null() && !route["threadId"].is_null()
        {
            return None;
        }
        let action = match (operation, value["action"].as_str(), data.len()) {
            ("inspectSlackContext", None, 2) => Action::Inspect,
            ("slackPurpose" | "discordPurpose", Some("list"), 3) => Action::List,
            ("slackPurpose" | "discordPurpose", Some("clear"), 3) => Action::Change(None),
            ("slackPurpose" | "discordPurpose", Some("set"), 4) => {
                Action::Change(Some(bounded(&value["purpose"], 4000)?))
            }
            _ => return None,
        };
        Some(Self {
            source_id,
            route,
            raw: value,
            action,
        })
    }

    pub(crate) fn is_inspection(&self) -> bool {
        matches!(self.action, Action::Inspect)
    }
}

fn bounded(value: &Value, max: usize) -> Option<&str> {
    value
        .as_str()
        .filter(|text| !js_trim(text).is_empty() && text.encode_utf16().count() <= max)
}

pub(super) fn related_route(source: &Value, route: &Value, allow_parent: bool) -> bool {
    PHYSICAL_ROUTE_FIELDS
        .into_iter()
        .all(|key| key == "threadId" || source[key] == route[key])
        && (source["threadId"] == route["threadId"] || allow_parent && route["threadId"].is_null())
}
