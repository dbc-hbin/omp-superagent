use serde::Deserialize;
use serde_json::{Value, json};

use crate::{adapter::EffectError, group::{Candidate, Output as GroupOutput}};

use super::Inner;
use super::api::Identity;
use super::socket::{Ack, Event};
use super::wire::{
    Attachment, Inbound, Route, Ts, file_id, same_optional, short_hash, slack_id,
};

#[path = "commands.rs"]
pub(crate) mod commands;
#[path = "ingress_addressing.rs"]
mod addressing;
use self::commands::{control_text, written_choice, written_command_name};

const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;

#[derive(Deserialize)]
struct Message {
    ts: Ts,
    thread_ts: Option<Ts>,
    text: Option<String>,
    edited: Option<Edit>,
}

#[derive(Deserialize, PartialEq, Eq)]
struct Edit {
    user: String,
    ts: Ts,
}

#[derive(Deserialize)]
struct File {
    id: String,
    user: String,
    name: String,
    size: u64,
    mimetype: Option<String>,
    is_external: Option<bool>,
}

pub(super) struct SlackMessage {
    pub(super) input: Value,
    pub(super) legacy: Option<Value>,
    pub(super) admit_fresh: bool,
    pub(super) repair: bool,
}

fn has_content(value: &Value) -> bool {
    !value.is_null() && !value.as_array().is_some_and(Vec::is_empty)
}

impl Inner {
    pub(super) async fn send_group(&self, output: GroupOutput<Route>) -> Result<String, EffectError> {
        let mut route = output.route;
        self.destination(&route).await?;
        if route.thread_id.is_none() {
            route.thread_id = Some(Ts::parse(&output.message_id)
                .ok_or_else(|| EffectError::rejected("Invalid Slack source message ID"))?);
        }
        self.post(&route, &output.text, None).await.map(|receipt| receipt.as_str().to_owned())
    }

    pub(super) async fn handle_event(
        &self,
        identity: &Identity,
        ack: Ack,
        event: Event,
    ) -> Result<(), EffectError> {
        match event {
            Event::Events { body, replayed, repair_arrival } => {
                self.receive_message(identity, &body, replayed, repair_arrival, ack).await
            }
            Event::Slash { body, repair_arrival } => self.receive_slash(identity, &body, repair_arrival, ack).await,
            Event::Interactive(body) => self.interact(&body, ack).await,
            Event::Unknown => ack.send(None).await,
        }
    }

    async fn incoming_route(
        &self,
        identity: &Identity,
        channel: &str,
        thread: Option<Ts>,
    ) -> Result<Option<Route>, EffectError> {
        let dm = channel.starts_with('D');
        if !dm && !self.channels.contains(channel) {
            return Ok(None);
        }
        let route = Route {
            platform: "slack".into(),
            account_id: identity.account.clone(),
            authority_id: self.owner.clone(),
            guild_id: (!dm).then(|| self.team.clone()),
            channel_id: channel.to_owned(),
            thread_id: thread,
            topic_id: None,
        };
        self.destination(&route).await?;
        Ok(Some(route))
    }

    async fn receive_message(
        &self,
        identity: &Identity,
        body: &Value,
        replayed: bool,
        repair_arrival: Option<i64>,
        ack: Ack,
    ) -> Result<(), EffectError> {
        if body["team_id"] != self.team || !same_optional(body, "api_app_id", &identity.app_id) {
            return ack.send(None).await;
        }
        let event = &body["event"];
        let Some(channel) = event["channel"].as_str().filter(|id| slack_id(id)) else {
            return ack.send(None).await;
        };
        if event["type"] != "message"
            || event
                .get("channel_type")
                .is_some_and(|kind| !matches!(kind.as_str(), Some("im" | "channel" | "group")))
        {
            return ack.send(None).await;
        }
        if self.ctx.group_room(Some(&self.team), channel).is_some() {
            if !replayed {
                self.group_message(identity, channel, event).await?;
            }
            return ack.send(None).await;
        }
        let source = if event["subtype"] == "message_changed"
            && event["message"]["edited"].is_object()
        {
            &event["message"]
        } else {
            event
        };
        let broadcast = source["subtype"] == "thread_broadcast";
        if !same_optional(source, "channel", channel)
            || !(self.owner_message(source) || broadcast && self.owner_author(source))
        {
            return ack.send(None).await;
        }
        let Ok(message) = Message::deserialize(source) else {
            return ack.send(None).await;
        };
        let thread = message.thread().cloned();
        if broadcast && (thread.is_none() || !message.valid(source, &self.owner)) {
            return ack.send(None).await;
        }
        let Some(route) = self.incoming_route(identity, channel, thread).await? else {
            return ack.send(None).await;
        };
        let normalized = if broadcast {
            // A channel mirror is not the reply and need not carry its files.
            // Never let the pointer take the real reply's admission identity.
            let reply = match self.history_message(&route, &message.ts).await {
                Ok(reply) => reply,
                Err(error) if error.certainty == "rejected" && error.retry_after_ms.is_none() => {
                    return ack.send(None).await;
                }
                Err(error) => return Err(error),
            };
            // Don't let a stale original pointer admit a newer edit, and
            // never take control text or file metadata from the mirror.
            match Message::deserialize(&reply) {
                Ok(exact) if self.owner_message(&reply)
                    && same_optional(&reply, "channel", channel)
                    && exact.edited == message.edited
                    && message.text.as_ref().is_none_or(|text| exact.text.as_ref() == Some(text)) =>
                {
                    self.normalize_parsed(&reply, &route, exact, identity)
                }
                _ => None,
            }
        } else {
            self.normalize_parsed(source, &route, message, identity)
        };
        if let Some(SlackMessage { input, legacy, admit_fresh, repair }) = normalized {
            let live_repair = repair && repair_arrival.is_some() && !broadcast && event.get("subtype").is_none()
                && input["messageId"].as_str().and_then(Ts::parse).and_then(|ts| ts.whole_millis())
                    .is_some_and(crate::commands::fresh_repair);
            let event = json!({"kind":"message","input":input});
            self.ledger(move |context| context.admit_slack_message(
                event, legacy.as_ref(), admit_fresh && (!repair || live_repair), repair,
            )).await?;
        }
        ack.send(None).await
    }

    async fn group_message(&self, identity: &Identity, channel: &str, event: &Value) -> Result<(), EffectError> {
        let Some(user) = event["user"].as_str().filter(|id| id.starts_with(['U', 'W']) && slack_id(id)) else {
            return Ok(());
        };
        if user == identity.bot_user
            || event["is_bot"] == true
            || event["is_app_user"] == true
            || ["subtype", "edited", "bot_id", "bot_profile", "app_id", "files", "attachments"]
                .iter().any(|key| has_content(&event[*key]))
            || !["team", "user_team", "source_team"].iter().all(|key| same_optional(event, key, &self.team))
            || !self.ctx.group_room(Some(&self.team), channel).is_some_and(|room| room.permits(user))
        {
            return Ok(());
        }
        let Ok(message) = Message::deserialize(event) else { return Ok(()) };
        let Some(text) = message.text.as_deref().filter(|text| text.starts_with('!')) else {
            return Ok(());
        };
        let Some(sent_ms) = message.ts.whole_millis() else { return Ok(()) };
        let thread = message.thread_ts.filter(|root| root != &message.ts);
        if let Some(route) = self.incoming_route(identity, channel, thread).await? {
            self.ctx.admit_group(json!(route), Candidate {
                message_id: message.ts.as_str(),
                user_id: user,
                text,
                sent_ms,
                qualified_command: None,
            }).map_err(|_| EffectError::uncertain("Slack group admission could not be confirmed"))?;
        }
        Ok(())
    }

    fn owner_author(&self, source: &Value) -> bool {
        source["type"] == "message"
            && source["user"] == self.owner
            && ["bot_id", "app_id"].iter().all(|key| {
                matches!(source.get(key), None | Some(Value::Null))
                    || source[*key].as_str().is_some_and(str::is_empty)
            })
            && ["team", "user_team", "source_team"]
                .iter()
                .all(|key| same_optional(source, key, &self.team))
    }

    pub(super) fn owner_message(&self, source: &Value) -> bool {
        self.owner_author(source) && source.get("subtype").is_none_or(|kind| kind == "file_share")
    }

    pub(super) fn normalize(
        &self,
        source: &Value,
        route: &Route,
        identity: &Identity,
    ) -> Option<SlackMessage> {
        if self.ctx.group_room(route.guild_id.as_deref(), &route.channel_id).is_some()
            || !self.owner_message(source)
            || !same_optional(source, "channel", &route.channel_id)
        {
            return None;
        }
        let Ok(message) = Message::deserialize(source) else {
            return None;
        };
        self.normalize_parsed(source, route, message, identity)
    }

    fn normalize_parsed(
        &self,
        source: &Value,
        route: &Route,
        message: Message,
        identity: &Identity,
    ) -> Option<SlackMessage> {
        if !message.valid(source, &self.owner) || message.thread() != route.thread_id.as_ref() {
            return None;
        }
        let text = message.text.unwrap_or_default();
        let files = &source["files"];
        let has_file = has_content(files) || source["subtype"] == "file_share";
        let mut canonical_files = Vec::new();
        let mut legacy_valid = true;
        for value in files.as_array().into_iter().flatten() {
            let Some(attachment) = File::deserialize(value)
                .ok()
                .and_then(|file| file.owned(&self.owner))
            else {
                legacy_valid = false;
                continue;
            };
            let hosted = (value["mode"].is_null() || value["mode"] == "hosted")
                && value["file_access"] != "check_file_info";
            canonical_files.push((attachment, hosted));
        }
        let original = message.edited.is_none();
        let (revision, age) = if let Some(edit) = message.edited {
            (
                format!(
                    "edit:{}:{}",
                    edit.ts.as_str(),
                    short_hash(&json!([text, canonical_edit_files(&canonical_files)]))
                ),
                edit.ts.millis(),
            )
        } else {
            ("original".to_owned(), message.ts.millis())
        };
        let old_attachments = (legacy_valid && canonical_files.iter().any(|(_, hosted)| !hosted))
            .then(|| json!(canonical_files.iter().map(|(file, _)| file).collect::<Vec<_>>()));
        let attachments: Vec<_> = canonical_files.into_iter()
            .filter_map(|(file, hosted)| hosted.then_some(file))
            .collect();
        // Dropping untrusted files must not turn attached text into a
        // standalone owner instruction or grant it a routing projection.
        let unresolved_reply = has_file || has_content(&source["attachments"]);
        let standalone = || {
            original && !unresolved_reply && source.get("subtype").is_none()
                && source["is_bot"] != true && source["is_app_user"] != true
                && !has_content(&source["bot_profile"])
                && addressing::verifies_written_body(source, &text)
        };
        let repair_text = crate::commands::repair_text(&text, "!repair")
            .filter(|_| standalone()).map(|text| text.into_owned());
        let repair = repair_text.is_some();
        let reset = text.trim_end_matches(crate::store::js_whitespace) == "!reset" && standalone();
        let control = repair_text.or_else(|| control_text(&text, reset));
        let old_text = (reset || written_command_name(&text) == Some("usage-reset") || repair).then(|| text.clone());
        let routing = if route.guild_id.is_some() && !unresolved_reply {
            addressing::routing_text(source, &text, &identity.bot_user)
        } else {
            None
        };
        let choice = written_choice(&text);
        let addressing_allowed = !self.require_addressing || route.guild_id.is_none()
            || control.is_some() || addressing::mentions_bot(source, &text, &identity.bot_user);
        let verified_body = crate::store::js_trim(&text) != "/reset"
            && original && !unresolved_reply && (addressing_allowed || choice)
            && match &routing {
                Some(routing) => routing.verified_body,
                None if route.thread_id.is_some() || addressing::workspace_placement(text.trim_start()).is_some() => {
                    addressing::verifies_unaddressed_body(source, &text, choice)
                }
                None => standalone() && addressing::plain_prose(&text),
            };
        let admit_fresh = !(text.is_empty() && attachments.is_empty() && has_file)
            && (addressing_allowed || choice && route.thread_id.is_some() && verified_body);
        let routing_text = routing.map(|routing| routing.text.into_owned());
        let owner_written_prefix = crate::commands::needs_written_prefix(&text).then(|| {
            if !original || has_content(&source["attachments"]) {
                return 0;
            }
            addressing::written_prefix(source, &text).unwrap_or(0)
        });
        let mut input = json!(Inbound {
            id: format!(
                "slack:{}:{}:{}:{revision}",
                route.account_id,
                route.channel_id,
                message.ts.as_str()
            ),
            route: route.clone(),
            message_id: Some(message.ts),
            invocation_id: None,
            text: control.unwrap_or(text),
            routing_text,
            slack_verified_routing_body: (reset || verified_body).then_some(true),
            owner_written_prefix,
            received_at: json!(age),
            attachments,
            unresolved_reply: unresolved_reply.then_some(true),
        });
        if repair && let Some(original) = &old_text {
            // The private receipt matches the exact typed !repair body,
            // not a different plain message already beginning with /repair.
            input["slackOriginalText"] = json!(original);
        }
        // With files, !reset stays literal: input is the filtered receipt and
        // legacy reproduces the pre-filter files for comparison only.
        let legacy = (legacy_valid && (old_text.is_some() || old_attachments.is_some())).then(|| {
            let mut legacy = input.clone();
            if let Some(fields) = legacy.as_object_mut() {
                if repair {
                    fields.remove("slackOriginalText");
                }
                if reset {
                    fields.remove("slackVerifiedRoutingBody");
                }
            }
            if let Some(text) = old_text {
                legacy["text"] = Value::String(text);
            }
            if let Some(attachments) = old_attachments {
                legacy["attachments"] = attachments;
            }
            legacy
        });
        Some(SlackMessage { input, legacy, admit_fresh, repair })
    }
}

impl Message {
    fn thread(&self) -> Option<&Ts> {
        self.thread_ts.as_ref().filter(|root| *root != &self.ts)
    }

    fn valid(&self, source: &Value, owner: &str) -> bool {
        self.edited.as_ref().is_none_or(|edit| edit.user == owner)
            && ["thread_ts", "text"].iter()
                .all(|field| source.get(field).is_none_or(|field| !field.is_null()))
    }
}

impl File {
    fn owned(self, owner: &str) -> Option<Attachment> {
        if !file_id(&self.id) || self.user != owner || self.is_external == Some(true)
            || self.size > MAX_SAFE_INTEGER
        {
            return None;
        }
        Some(Attachment {
            url: format!("slack-file:{}", self.id),
            id: self.id,
            name: self.name,
            size: self.size,
            content_type: self.mimetype,
        })
    }
}

fn canonical_edit_files(files: &[(Attachment, bool)]) -> Vec<Value> {
    let mut identity: Vec<_> = files.iter().map(|(file, _)| {
        let key = format!("{},{},{},{}", file.id, file.name, file.size,
            file.content_type.as_deref().unwrap_or(""));
        (key, json!([file.id, file.name, file.size, file.content_type]))
    }).collect();
    // JS's default Array.sort compares each array's comma-joined UTF-16 string.
    identity.sort_by(|(left, _), (right, _)| left.encode_utf16().cmp(right.encode_utf16()));
    identity.into_iter().map(|(_, file)| file).collect()
}
