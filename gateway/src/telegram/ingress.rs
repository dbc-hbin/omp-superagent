use std::borrow::Cow;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::{
    adapter::EffectError,
    group::{Candidate, Room},
    picker::PREFIX,
};

use super::{
    Core,
    entities::{
        Entity, QualifiedCommand, command_blocked, command_suffix, legacy_suffix, protected_command,
        routing_text, without_suffix, written_prefix,
    },
    files::{Attachment, Media, MediaKind},
    model::{Chat, Identity, Policy, Route, SAFE_INTEGER, Sender},
};

#[derive(Deserialize)]
pub(super) struct Update {
    pub message: Option<Message>,
    pub edited_message: Option<Message>,
    pub callback_query: Option<Callback>,
}

#[derive(Deserialize)]
pub(super) struct Callback {
    pub id: String,
    pub from: Sender,
    pub data: Option<String>,
    pub message: Option<Message>,
}

#[derive(Deserialize)]
pub(super) struct Message {
    pub message_id: u64,
    pub date: u64,
    pub edit_date: Option<u64>,
    pub from: Option<Sender>,
    pub chat: Chat,
    pub message_thread_id: Option<u64>,
    pub text: Option<String>,
    pub caption: Option<String>,
    pub reply_to_message: Option<Box<Message>>,
    external_reply: Option<Value>,
    pub reply_markup: Option<Markup>,
    quote: Option<Quote>,
    sender_chat: Option<Value>,
    forward_origin: Option<Value>,
    forward_from: Option<Value>,
    forward_sender_name: Option<String>,
    forward_from_chat: Option<Value>,
    forward_date: Option<u64>,
    #[serde(default)]
    is_automatic_forward: bool,
    via_bot: Option<Value>,
    business_connection_id: Option<String>,
    sender_business_bot: Option<Value>,
    #[serde(default)]
    entities: Vec<Entity>,
    #[serde(default)]
    caption_entities: Vec<Entity>,
    #[serde(default)]
    photo: Vec<Media>,
    document: Option<Media>,
    audio: Option<Media>,
    video: Option<Media>,
    voice: Option<Media>,
    video_note: Option<Media>,
    animation: Option<Value>,
    sticker: Option<Value>,
    paid_media: Option<Value>,
    contact: Option<Value>,
    location: Option<Value>,
    venue: Option<Value>,
    dice: Option<Value>,
    story: Option<Value>,
    poll: Option<Value>,
    game: Option<Value>,
}

#[derive(Deserialize)]
pub(super) struct Markup {
    pub inline_keyboard: Vec<Vec<RemoteButton>>,
}

#[derive(Deserialize)]
pub(super) struct RemoteButton {
    pub callback_data: Option<String>,
}

#[derive(Deserialize)]
struct Quote {
    text: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Inbound {
    pub id: String,
    pub route: Route,
    message_id: String,
    text: String,
    routing_text: String,
    telegram_protected_command: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    telegram_original_text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    owner_written_prefix: Option<usize>,
    received_at: u64,
    attachments: Vec<Attachment>,
    #[serde(skip_serializing_if = "Option::is_none")]
    reply: Option<Reply>,
    #[serde(skip_serializing_if = "Option::is_none")]
    unresolved_reply: Option<bool>,
    #[serde(skip)]
    addressed_elsewhere: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Reply {
    message_id: String,
    author_id: Option<String>,
    text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    quote: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    attachment_ids: Option<Vec<String>>,
}

impl Message {
    fn media(&self) -> impl Iterator<Item = (&Media, MediaKind)> {
        let photo = self.photo.iter().reduce(|largest, candidate| {
            let area = |media: &Media| u128::from(media.width) * u128::from(media.height);
            if area(candidate) > area(largest) { candidate } else { largest }
        });
        [
            (photo, MediaKind::Photo),
            (self.document.as_ref(), MediaKind::Document),
            (self.audio.as_ref(), MediaKind::Audio),
            (self.video.as_ref(), MediaKind::Video),
            (self.voice.as_ref(), MediaKind::Voice),
            (self.video_note.as_ref(), MediaKind::VideoNote),
        ].into_iter().filter_map(|(media, kind)| Some((media?, kind)))
    }

    fn content(&self) -> (&str, &[Entity]) {
        if let Some(text) = self.text.as_deref() {
            (text, &self.entities)
        } else {
            (self.caption.as_deref().unwrap_or_default(), &self.caption_entities)
        }
    }

    fn has_media(&self) -> bool {
        !self.photo.is_empty() || self.document.is_some() || self.audio.is_some()
            || self.video.is_some() || self.voice.is_some() || self.video_note.is_some()
            || [
                &self.animation, &self.sticker, &self.paid_media, &self.contact,
                &self.location, &self.venue, &self.dice, &self.story, &self.poll, &self.game,
            ].iter().any(|field| field.is_some())
    }

    fn written_repair(&self, me: &Identity) -> Option<Cow<'_, str>> {
        let text = self.text.as_deref()?;
        if self.edit_date.is_some() || self.reply_to_message.is_some() || self.external_reply.is_some()
            || self.quote.is_some() || self.forward_date.is_some() || self.forward_sender_name.is_some()
            || self.sender_business_bot.is_some() || self.business_connection_id.is_some()
            || self.reply_markup.is_some() || self.caption.is_some() || self.has_media()
        {
            return None;
        }
        let verb = match self.entities.as_slice() {
            [] => "/repair",
            [entity] if entity.kind == "bot_command" && entity.offset == Some(0)
                && entity.length == Some("/repair".len()) => "/repair",
            [_] => {
                let command = QualifiedCommand::leading(text, &self.entities)?;
                if !text.starts_with(command.token) || command.name != "repair"
                    || !command.addressed_to(me.username.as_deref())
                {
                    return None;
                }
                command.token
            }
            _ => return None,
        };
        crate::commands::repair_text(text, verb)
    }
}

pub(super) fn normalize(policy: &Policy, me: &Identity, message: &Message) -> Option<Inbound> {
    if !message.from.is_some_and(|sender| policy.owner(sender))
        || message.sender_chat.is_some()
        || message.forward_origin.is_some()
        || message.forward_from.is_some()
        || message
            .forward_sender_name
            .as_deref()
            .is_some_and(|name| !name.is_empty())
        || message.forward_from_chat.is_some()
        || message.is_automatic_forward
        || message.via_bot.is_some()
        || message
            .business_connection_id
            .as_deref()
            .is_some_and(|id| !id.is_empty())
        || message.message_id == 0
        || message.message_id > SAFE_INTEGER
    {
        return None;
    }
    let route = policy.route(me, &message.chat, message.message_thread_id)?;
    let (original, entities) = message.content();
    let suffix = command_suffix(
        QualifiedCommand::leading(original, entities),
        me.username.as_deref(),
    );
    let addressed_elsewhere = suffix.is_none();
    let suffix = suffix.unwrap_or(0..0);
    let text = without_suffix(original, &suffix);
    let telegram_original_text = (!suffix.is_empty()).then(|| original.to_owned());
    let view = routing_text(original, &text, entities, suffix.clone());
    let telegram_protected_command = command_blocked(original, entities, view.as_deref());
    let owner_written_prefix = crate::commands::needs_written_prefix(&text).then(|| {
        if message.edit_date.is_some() || message.forward_date.is_some()
            || message.sender_business_bot.is_some() || addressed_elsewhere || telegram_protected_command
            || view.is_none()
        {
            return 0;
        }
        written_prefix(original, entities, &suffix).unwrap_or(0)
    });
    let routing_text = view.unwrap_or_default();
    let attachments: Vec<_> = message.media()
        .filter_map(|(media, kind)| Attachment::from_media(media, kind))
        .collect();
    if text.is_empty() && attachments.is_empty() {
        return None;
    }
    let revision = match message.edit_date {
        Some(edited) => format!(
            "edit:{edited}:{}",
            Attachment::revision(original, &attachments)
        ),
        None => "original".to_owned(),
    };
    let id = format!(
        "telegram:{}:{}:{}:{revision}",
        route.account_id, route.channel_id, message.message_id
    );
    let received_at = message
        .edit_date
        .unwrap_or(message.date)
        .checked_mul(1000)?;
    if received_at > SAFE_INTEGER {
        return None;
    }
    let reply = message.reply_to_message.as_deref().and_then(|source| {
        let from = policy.route(me, &source.chat, source.message_thread_id)?;
        if source.message_id == 0 || source.message_id > SAFE_INTEGER || !route.same_physical(&from)
        {
            return None;
        }
        Some(Reply {
            message_id: source.message_id.to_string(),
            author_id: (source.date != 0)
                .then_some(source.from)
                .flatten()
                .map(|sender| sender.id.to_string()),
            text: if source.date == 0 {
                None
            } else {
                source.text.clone().or_else(|| source.caption.clone())
            },
            quote: message.quote.as_ref().map(|quote| quote.text.clone()),
            attachment_ids: (source.date != 0 && source.from.is_some_and(|sender| policy.owner(sender)))
                .then(|| source.media().map(|(file, _)| file.file_id.clone()).collect()),
        })
    });
    let unresolved_reply = (message.external_reply.is_some() || message.forward_date.is_some()
        || reply.is_none() && (message.reply_to_message.is_some() || message.quote.is_some()))
        .then_some(true);
    Some(Inbound {
        id,
        route,
        message_id: message.message_id.to_string(),
        text,
        routing_text,
        telegram_protected_command,
        telegram_original_text,
        owner_written_prefix,
        received_at,
        attachments,
        reply,
        unresolved_reply,
        addressed_elsewhere,
    })
}

impl Core {
    pub(super) async fn process(&self, update: Update, group_since: u64) -> Result<(), EffectError> {
        let me = self.identity().await?;
        if let Some(callback) = update.callback_query {
            if callback.message.as_ref().is_some_and(|message| {
                let chat = message.chat.id.to_string();
                self.ctx.group_room(Some(&chat), &chat).is_some()
            }) {
                return Ok(());
            }
            if let Some(control) = callback
                .data
                .as_deref()
                .filter(|data| data.starts_with(PREFIX))
            {
                return self.handle_picker(&me, &callback, control).await;
            }
            return self.handle_callback(&me, &callback).await;
        }
        let initial = update.message.is_some();
        let Some(message) = update.message.or(update.edited_message) else {
            return Ok(());
        };
        if let Some(route) = self.policy.route(&me, &message.chat, message.message_thread_id)
            && let Some(room) = self.ctx.group_room(route.guild_id.as_deref(), &route.channel_id)
        {
            if initial && message.date >= group_since {
                self.group_message(&me, room, route, &message)?;
            }
            return Ok(());
        }
        let Some(mut input) = normalize(&self.policy, &me, &message) else {
            return Ok(());
        };
        if !initial && input.owner_written_prefix.is_some() {
            input.owner_written_prefix = Some(0);
        }
        // Verify the immutable receipt before a redelivery can write attachment
        // capabilities or be reinterpreted as a reply to an active card.
        let (original, entities) = message.content();
        let legacy = legacy_suffix(original, entities, me.username.as_deref()).map(|suffix| {
            let text = without_suffix(original, &suffix);
            let view = routing_text(original, &text, entities, suffix).unwrap_or_default();
            (text, view)
        });
        let mut event = json!({"kind":"message","input":input});
        if self.ctx.telegram_admitted_input(
            &event,
            input.addressed_elsewhere,
            legacy.as_ref().map(|(text, view)| (text.as_str(), view.as_str())),
        )
            .map_err(|_| super::ledger_error())?
            || input.addressed_elsewhere
        {
            return Ok(());
        }
        if initial && let Some(command) = message.written_repair(&me) {
            if message.date >= group_since && i64::try_from(input.received_at).is_ok_and(crate::commands::fresh_repair) {
                event["input"]["routingText"] = json!(command);
                self.ctx.admit_repair(event).map_err(|_| super::ledger_error())?;
            }
            return Ok(());
        }
        if message.reply_to_message.is_some() && self.handle_reply(&me, &message, &input).await? {
            return Ok(());
        }
        for attachment in &input.attachments {
            attachment.save(self, &input.route)?;
        }
        self.admit(event)
    }

    fn group_message(&self, me: &Identity, room: &Room, route: Route, message: &Message) -> Result<(), EffectError> {
        let (Some(sender), Some(text)) = (message.from, message.text.as_deref()) else {
            return Ok(());
        };
        if sender.is_bot || sender.id == me.id || !(1..=SAFE_INTEGER).contains(&sender.id)
            || !(1..=SAFE_INTEGER).contains(&message.message_id)
            || message.edit_date.is_some()
            || message.sender_chat.is_some() || message.is_automatic_forward
            || message.forward_origin.is_some() || message.forward_from.is_some()
            || message.forward_sender_name.is_some() || message.forward_from_chat.is_some()
            || message.forward_date.is_some()
            || message.via_bot.is_some() || message.business_connection_id.is_some()
            || message.sender_business_bot.is_some() || message.caption.is_some()
            || message.has_media()
        {
            return Ok(());
        }
        let name = room.mode.command();
        if text.starts_with('!') && protected_command(&message.entities, 0..name.len() + 1) {
            return Ok(());
        }
        let qualified_command = QualifiedCommand::leading(text, &message.entities)
            .filter(|command| {
                text.starts_with(command.token) && command.name == name
                    && command.addressed_to(me.username.as_deref())
            })
            .map(|command| command.token);
        let Some(sent_ms) = i64::try_from(message.date).ok().and_then(|date| date.checked_mul(1000)) else {
            return Ok(());
        };
        self.ctx.admit_group(json!(route), Candidate {
            message_id: &message.message_id.to_string(),
            user_id: &sender.id.to_string(),
            text,
            sent_ms,
            qualified_command,
        }).map_err(|_| super::ledger_error())
    }
}
