use serde_json::{Value, json};
use uuid::Uuid;

use crate::adapter::EffectError;

use super::Inner;
use super::media::{message_payload, plain};
use super::wire::{Route, js_len, same_optional};

const TITLE_MARKER: &str = "omp-work-thread-title";

fn new_title_id() -> String {
    format!("{TITLE_MARKER}:{}", Uuid::new_v4().simple())
}

fn render_title(title: &str, id: &str) -> Vec<Value> {
    vec![json!({"type":"section","block_id":id,"text":plain(title)})]
}

pub(super) fn title_blocks(title: &str) -> Vec<Value> {
    render_title(title, &new_title_id())
}

fn title_fields(root: &Value) -> Option<(&str, &str)> {
    let [block] = root["blocks"].as_array()?.as_slice() else {
        return None;
    };
    let id = block["block_id"].as_str()?;
    // Recognize older starters with the unversioned marker. New blocks need
    // a fresh ID for each message and edit, even when the title is reused.
    let marked = id == TITLE_MARKER
        || id.strip_prefix(TITLE_MARKER)
            .and_then(|suffix| suffix.strip_prefix(':'))
            .is_some_and(|revision| {
                revision.len() == 32 && revision.bytes().all(|byte| byte.is_ascii_hexdigit())
            });
    if !marked
        || block["type"] != "section"
        || block["text"]["type"] != "plain_text"
        || block.get("accessory").is_some()
        || block.get("fields").is_some()
    {
        return None;
    }
    Some((id, block["text"]["text"].as_str()?))
}

pub(super) fn title_text(root: &Value) -> Option<&str> {
    title_fields(root).map(|(_, title)| title)
}

impl Inner {
    pub(super) async fn update_thread_title(
        &self,
        route: Route,
        update: &Value,
    ) -> Result<Value, EffectError> {
        if update.get("archived").is_some() || update.get("appliedTags").is_some() {
            return Err(EffectError::rejected(
                "Slack does not expose thread archive or forum tag controls; use lane stop or resume for work",
            ));
        }
        let title = update["title"].as_str()
            .filter(|title| !title.trim().is_empty() && js_len(title) <= 100)
            .ok_or_else(|| EffectError::rejected("Slack work title must contain 1–100 characters"))?;
        let root = route.thread_id.as_ref()
            .ok_or_else(|| EffectError::rejected("Slack work title requires an exact thread"))?;
        let mut info = self.inspect_thread(route.clone()).await?;
        if info["editableTitle"] != true {
            return Err(EffectError::rejected("The authenticated Slack bot did not create this managed work starter"));
        }
        if info["title"] == title {
            return Ok(info);
        }
        let id = new_title_id();
        let mut args = message_payload(title, render_title(title, &id))?;
        args["channel"] = json!(route.channel_id);
        args["ts"] = json!(root);
        args["as_user"] = json!(true);
        let receipt: Value = self.api.call("chat.update", args).await?;
        let unconfirmed =
            || EffectError::uncertain("Slack work title update has no authoritative receipt");
        let message = &receipt["message"];
        if receipt["channel"] != route.channel_id
            || receipt["ts"] != root.as_str()
            || !same_optional(message, "channel", &route.channel_id)
            || !same_optional(message, "ts", root.as_str())
            || !same_optional(message, "thread_ts", root.as_str())
        {
            return Err(unconfirmed());
        }
        let expected = Some((id.as_str(), title));
        let confirmed = if message.get("blocks").is_some() {
            title_fields(message) == expected
        } else if receipt["text"].is_string() {
            // Slack's canonical receipt only includes channel, ts and text.
            // A read of the exact root must verify the new title revision;
            // a missing or stale read must never cause another mutation.
            let (current, bot_starter) =
                self.thread_root(&route).await.map_err(|_| unconfirmed())?;
            bot_starter && title_fields(&current) == expected
        } else {
            false
        };
        if !confirmed {
            return Err(unconfirmed());
        }
        info["title"] = json!(title);
        Ok(info)
    }
}
