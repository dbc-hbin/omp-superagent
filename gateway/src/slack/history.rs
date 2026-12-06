use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};

use serde::Deserialize;
use serde_json::{Value, json};

use crate::adapter::EffectError;

use super::Inner;
use super::ingress::SlackMessage;
use super::media::TEXT_LIMIT;
use super::thread;
use super::wire::{Route, Ts, js_len, same_optional};

#[derive(Deserialize)]
struct History {
    messages: Vec<Value>,
    has_more: Option<bool>,
    is_limited: Option<bool>,
    response_metadata: Option<Metadata>,
}

#[derive(Deserialize)]
struct Metadata {
    next_cursor: Option<String>,
}

impl Inner {
    pub(super) async fn inspect_thread(&self, route: Route) -> Result<Value, EffectError> {
        let (message, bot_starter) = self.thread_root(&route).await?;
        let title = if bot_starter { thread::title_text(&message) } else { None };
        let mut info = json!({
            "route": route, "title": title.unwrap_or("Slack thread"), "archived": null, "requiresTag": false,
            "availableTags": [], "appliedTags": [], "botStarter": bot_starter,
        });
        if title.is_some() {
            info["editableTitle"] = Value::Bool(true);
        }
        Ok(info)
    }

    pub(super) async fn thread_root(&self, route: &Route) -> Result<(Value, bool), EffectError> {
        let root = route
            .thread_id
            .as_ref()
            .filter(|_| route.topic_id.is_none())
            .ok_or_else(|| {
                EffectError::rejected("Slack thread inspection requires an exact physical root")
            })?;
        let parent = Route {
            thread_id: None,
            ..route.physical()
        };
        self.destination(&parent).await?;
        let message = self.history_message(&parent, root).await?;
        let identity = self.identity().await?;
        let bot_starter = message["type"] == "message"
            && message["user"] == identity.bot_user
            && message["bot_id"] == identity.bot_id
            && same_optional(&message, "app_id", &identity.app_id)
            && message.get("subtype").is_none_or(|subtype| subtype == "bot_message")
            && ["team", "user_team", "source_team"]
                .iter()
                .all(|key| same_optional(&message, key, &self.team));
        // Edits do not change the physical root or its author.
        if !root_in_route(&message, &parent, root)
            || !(bot_starter || self.owner_message(&message))
        {
            return Err(EffectError::rejected(
                "Slack thread root is not the original authorized owner or bot message",
            ));
        }
        Ok((message, bot_starter))
    }

    pub(super) async fn history_message(
        &self,
        route: &Route,
        ts: &Ts,
    ) -> Result<Value, EffectError> {
        let mut args = json!({
            "channel": route.channel_id, "oldest": ts, "latest": ts, "inclusive": true,
            "limit": 1, "include_all_metadata": true,
        });
        let thread = route.thread_id.as_ref().filter(|thread| *thread != ts);
        let method = if let Some(root) = thread {
            args["ts"] = json!(root);
            args["limit"] = json!(2);
            "conversations.replies"
        } else {
            "conversations.history"
        };
        let history: History = self.api.call(method, args).await.map_err(|error| {
            let definitive = error.is_definitive_history_denial();
            let mut effect = EffectError::from(error);
            if !definitive {
                // A failed read is not proof of absence (including a 429 without
                // Retry-After or a workspace temporarily unavailable for migration).
                effect.certainty = "uncertain";
            }
            effect
        })?;
        if let Some(message) = history.messages.into_iter().find(|message| {
            message["ts"] == ts.as_str()
                && thread.is_none_or(|root| {
                    message["thread_ts"] == root.as_str()
                        && message["subtype"] != "thread_broadcast"
                })
        }) {
            return Ok(message);
        }
        if history.is_limited == Some(true)
            || history.has_more == Some(true)
            || history.response_metadata
                .and_then(|metadata| metadata.next_cursor)
                .is_some_and(|cursor| !cursor.trim().is_empty())
        {
            return Err(EffectError::uncertain(
                "Slack exact message lookup returned incomplete history",
            ));
        }
        Err(EffectError::rejected(
            "Slack stored message is not accessible in its original conversation",
        ))
    }

    pub(super) async fn fetch_after(
        &self,
        route: Route,
        source: Ts,
        before_us: Option<i64>,
    ) -> Result<Vec<Value>, EffectError> {
        self.destination(&route).await?;
        let before = before_us.map(Ts::from_epoch_micros);
        if before.as_ref().is_some_and(|limit| source.compare(limit).is_ge()) {
            return Ok(Vec::new());
        }
        let identity = self.identity().await?;
        let route = route.physical();
        let mut cursor: Option<String> = None;
        let mut oldest = source.clone();
        let mut latest = before.clone();
        let mut seen_cursors = HashSet::new();
        let mut results = Vec::new();
        let mut seen_inputs = HashMap::new();
        loop {
            let mut args = json!({ "channel": route.channel_id, "oldest": oldest, "inclusive": false, "limit": 100 });
            if let Some(value) = &latest {
                args["latest"] = json!(value);
            }
            if let Some(value) = &cursor {
                args["cursor"] = json!(value);
            }
            let method = if let Some(root) = &route.thread_id {
                args["ts"] = json!(root);
                "conversations.replies"
            } else {
                "conversations.history"
            };
            let page: History = self.api.call(method, args).await?;
            if page.is_limited == Some(true) {
                return Err(EffectError::rejected(
                    "Slack history is incomplete or retention-limited",
                ));
            }
            let mut low: Option<Ts> = None;
            let mut high: Option<Ts> = None;
            for message in &page.messages {
                let timestamp = message["ts"]
                    .as_str()
                    .and_then(Ts::parse)
                    .ok_or_else(|| EffectError::rejected("Slack returned malformed history"))?;
                if low
                    .as_ref()
                    .is_none_or(|low| timestamp.compare(low).is_lt())
                {
                    low = Some(timestamp.clone());
                }
                if high
                    .as_ref()
                    .is_none_or(|high| timestamp.compare(high).is_gt())
                {
                    high = Some(timestamp.clone());
                }
                if timestamp.compare(&source).is_gt()
                    && before.as_ref().is_none_or(|limit| {
                        timestamp.compare(limit).is_lt()
                            && message["edited"]["ts"].as_str().and_then(Ts::parse)
                                .is_none_or(|edit| edit.compare(limit).is_lt())
                    })
                    && let Some(SlackMessage { input, legacy, admit_fresh, repair }) =
                        self.normalize(message, &route, &identity)
                {
                    let input = self.ledger(move |context| {
                        let admitted = context.slack_admitted_input(&input, legacy.as_ref())?;
                        Ok(admitted.or_else(|| (admit_fresh && !repair).then_some(input)))
                    }).await?;
                    let Some(input) = input else { continue };
                    let id = input["id"].as_str().ok_or_else(|| {
                        EffectError::rejected("Slack history input has no source identity")
                    })?;
                    if let Some(index) = seen_inputs.get(id).copied() {
                        results[index] = (timestamp, input);
                    } else {
                        seen_inputs.insert(id.to_owned(), results.len());
                        results.push((timestamp, input));
                    }
                }
            }
            let next = page
                .response_metadata
                .and_then(|meta| meta.next_cursor)
                .map(|cursor| cursor.trim().to_owned())
                .filter(|cursor| !cursor.is_empty());
            if let Some(cursor_id) = next {
                if !seen_cursors.insert(cursor_id.clone()) {
                    return Err(EffectError::rejected(
                        "Slack history pagination cursor did not advance",
                    ));
                }
                cursor = Some(cursor_id);
                continue;
            }
            cursor = None;
            if page.has_more != Some(true) {
                break;
            }
            if route.thread_id.is_some() {
                oldest = high
                    .filter(|high| high.compare(&oldest).is_gt()
                        && before.as_ref().is_none_or(|limit| high.compare(limit).is_lt()))
                    .ok_or_else(|| {
                        EffectError::rejected("Slack reply pagination did not advance")
                    })?;
            } else {
                latest = Some(
                    low.filter(|low| {
                        low.compare(&source).is_gt()
                            && latest
                                .as_ref()
                                .is_none_or(|latest| low.compare(latest) == Ordering::Less)
                    })
                    .ok_or_else(|| {
                        EffectError::rejected("Slack history pagination did not advance")
                    })?,
                );
            }
        }
        results.sort_by(|(left, _), (right, _)| left.compare(right));
        Ok(results.into_iter().map(|(_, input)| input).collect())
    }

    pub(super) async fn create_thread(
        &self,
        route: Route,
        title: &str,
        source: Option<Ts>,
    ) -> Result<Route, EffectError> {
        self.destination(&route).await?;
        if route.thread_id.is_some() {
            return Err(EffectError::rejected(
                "Slack cannot nest conversation threads",
            ));
        }
        if title.trim().is_empty() || js_len(title) > TEXT_LIMIT {
            return Err(EffectError::rejected(
                "Slack thread title must contain 1–3000 characters",
            ));
        }
        let root = match source {
            Some(ts) => {
                let source = self.history_message(&route, &ts).await?;
                if !root_in_route(&source, &route, &ts) || !self.owner_message(&source) {
                    return Err(EffectError::rejected(
                        "Slack thread source is not an authorized owner root message",
                    ));
                }
                ts
            }
            None => self.post(&route, title, Some(thread::title_blocks(title))).await?,
        };
        Ok(Route {
            thread_id: Some(root),
            ..route.physical()
        })
    }
}

fn root_in_route(source: &Value, route: &Route, root: &Ts) -> bool {
    same_optional(source, "channel", &route.channel_id)
        && same_optional(source, "thread_ts", root.as_str())
}
