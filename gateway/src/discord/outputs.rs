use std::collections::{HashMap, HashSet};
use std::sync::{Arc, atomic::Ordering};
use std::time::Duration;

use reqwest::{Response, Url};
use twilight_http::request::{Form, Method, RequestBuilder};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::sync::Mutex;
use tokio::time::{Instant, timeout_at};
use tokio_util::sync::CancellationToken;

use crate::picker::Picker;
use crate::result_attachment::VerifiedResultAttachment;

use super::rest::{FILE_LIMIT, Rest, broken, no_mentions};
use super::{
    Effect, EffectError, State, embeds, markdown,
    model::{RemoteAttachment, RemoteMessage, Route, hash, snowflake, utf16},
};

mod send;

const MESSAGE_LIMIT: usize = 2_000;
// Leave time to persist and return the receipt before the head's 30 s IPC timeout.
pub(super) const OUTPUT_SEND_BUDGET: Duration = Duration::from_secs(25);
// Discord clears the typing indicator after ~10 s; renew before a gap is visible.
#[cfg(not(test))]
const TYPING_INTERVAL: Duration = Duration::from_secs(8);
#[cfg(test)]
const TYPING_INTERVAL: Duration = Duration::from_millis(25);
const TYPING_MAX: Duration = Duration::from_secs(30 * 60);

pub(super) struct Typing {
    next_id: u64,
    channels: HashMap<String, TypingChannel>,
}

struct TypingChannel {
    id: u64,
    lanes: HashSet<String>,
    cancel: CancellationToken,
    deadline: Instant,
}

impl Typing {
    pub(super) fn new() -> Self {
        Self {
            next_id: 0,
            channels: HashMap::new(),
        }
    }

    fn start(
        &mut self,
        channel_id: &str,
        lane: &str,
        max_duration: Duration,
    ) -> Option<(u64, CancellationToken, Instant)> {
        let deadline = Instant::now() + max_duration;
        if let Some(entry) = self.channels.get_mut(channel_id) {
            entry.deadline = entry.deadline.max(deadline);
            entry.lanes.insert(lane.to_owned());
            return None;
        }
        self.next_id = self.next_id.wrapping_add(1);
        let id = self.next_id;
        let cancel = CancellationToken::new();
        let mut lanes = HashSet::new();
        lanes.insert(lane.to_owned());
        self.channels.insert(
            channel_id.to_owned(),
            TypingChannel {
                id,
                lanes,
                cancel: cancel.clone(),
                deadline,
            },
        );
        Some((id, cancel, deadline))
    }

    fn stop(&mut self, channel_id: &str, lane: &str) {
        if let Some(entry) = self.channels.get_mut(channel_id)
            && entry.lanes.remove(lane)
            && entry.lanes.is_empty()
        {
            entry.cancel.cancel();
            self.channels.remove(channel_id);
        }
    }

    fn finish_if(&mut self, channel_id: &str, id: u64) {
        if self
            .channels
            .get(channel_id)
            .is_some_and(|entry| entry.id == id)
        {
            self.channels.remove(channel_id);
        }
    }

    fn refresh_deadline(&mut self, channel_id: &str, id: u64) -> Option<Instant> {
        if let Some(entry) = self.channels.get(channel_id)
            && entry.id == id
            && Instant::now() < entry.deadline
        {
            return Some(entry.deadline);
        }
        self.finish_if(channel_id, id);
        None
    }

    pub(super) fn stop_all(&mut self) {
        for (_, entry) in self.channels.drain() {
            entry.cancel.cancel();
        }
    }
}

async fn typing_loop(
    rest: Arc<Rest>,
    typing: Arc<Mutex<Typing>>,
    channel_id: String,
    id: u64,
    cancel: CancellationToken,
    mut deadline: Instant,
    interval: Duration,
) {
    loop {
        if cancel.is_cancelled() {
            break;
        }
        if Instant::now() >= deadline {
            match typing.lock().await.refresh_deadline(&channel_id, id) {
                Some(next) => deadline = next,
                None => break,
            }
        }
        let delay = match rest.typing(&channel_id).await {
            Ok(()) => interval,
            Err(error) if error.certainty == "rejected" && !error.message.contains("(429") => {
                typing.lock().await.finish_if(&channel_id, id);
                break;
            }
            Err(error) => error
                .retry_after_ms
                .map_or(interval, |ms| Duration::from_millis(ms).max(interval)),
        };
        let wait = delay.min(deadline.saturating_duration_since(Instant::now()));
        tokio::select! {
            biased;
            () = cancel.cancelled() => break,
            () = tokio::time::sleep(wait) => (),
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Output {
    id: String,
    route: Route,
    text: String,
    answer_model: Option<String>,
    lane_model: Option<String>,
    reply_to: Option<MessageReference>,
    /// A durable status message this output replaces in place.
    edit_of: Option<MessageReference>,
    /// Initial status message; falls back to one attachment instead of splitting.
    #[serde(default)]
    status: bool,
    picker: Option<Picker>,
}

impl Output {
    fn model_label(&self) -> Effect<String> {
        for label in self.answer_model.iter().chain(self.lane_model.iter()) {
            if !label.split_once(':').is_some_and(|(engine, model)| matches!(engine, "omp" | "agy") && !model.is_empty())
                || utf16(label) > 256 || label.chars().any(|ch| ch.is_whitespace() || ch.is_control())
            {
                return Err(EffectError::rejected("Discord models must be bounded engine:model identifiers"));
            }
        }
        let Some(head) = self.answer_model.as_deref() else { return Ok(String::new()); };
        Ok(match self.lane_model.as_deref() {
            Some(lane) => format!("head) {head} ▪︎ lane) {lane}"),
            None => format!("head) {head}"),
        })
    }

    fn validate_reply(&self) -> Effect<()> {
        if let Some(reply) = &self.reply_to
            && (!snowflake(&reply.message_id) || reply.route.physical() != self.route.physical())
        {
            return Err(EffectError::rejected(
                "Discord reply requires a real message in the exact destination conversation",
            ));
        }
        Ok(())
    }
}

fn model_subtext(label: &str) -> String {
    if label.is_empty() { return String::new(); }
    let mut footer = String::from("-# ");
    for ch in label.chars() {
        if "\\`*_~|[]<>".contains(ch) { footer.push('\\'); }
        footer.push(ch);
    }
    footer
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct MessageReference {
    route: Route,
    message_id: String,
    input_id: Option<String>,
    #[serde(default)]
    require_existing: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum Activity {
    Received,
    Thinking,
    Idle,
    Answered,
}

#[derive(Deserialize)]
pub(super) struct Attachment {
    id: String,
    url: String,
    size: u64,
}

pub(super) fn nonce(id: &str, route: &Route, part: usize) -> String {
    hash(&json!([id, route.key(), part]))
}

pub(super) fn attachment_url(value: &str) -> Option<Url> {
    let url = Url::parse(value).ok()?;
    if url.scheme() != "https"
        || !matches!(
            url.host_str(),
            Some("cdn.discordapp.com" | "media.discordapp.net")
        )
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
        || url.fragment().is_some()
        || url.path().to_ascii_lowercase().contains("%2f")
        || url.path().to_ascii_lowercase().contains("%5c")
    {
        return None;
    }
    let path = url.path_segments()?.collect::<Vec<_>>();
    matches!(path.as_slice(), ["attachments", channel, id, name]
        if snowflake(channel) && snowflake(id) && !name.is_empty())
    .then_some(url)
}

pub(super) struct Payload {
    pub body: Value,
    file: Option<(String, Vec<u8>)>,
}

impl Payload {
    fn text(content: String) -> Self {
        Self {
            body: json!({ "content": content, "allowed_mentions": no_mentions() }),
            file: None,
        }
    }

    /// One payload per Discord message, in order: up to `parts` text messages,
    /// or one text attachment named after `nonce` when the text needs more.
    /// Valid ```card fences become embeds on the last payload.
    fn split(text: &str, mut cards: Vec<Value>, nonce: &str, parts: usize, label: &str) -> Effect<Vec<Self>> {
        let rendered = markdown::render(text, FILE_LIMIT);
        if rendered.text.len() > FILE_LIMIT {
            return Err(EffectError::rejected(
                "Discord text attachment exceeds the safe 8 MiB upload limit",
            ));
        }
        let footer = if cards.is_empty() { model_subtext(label) } else { String::new() };
        let footer_units = if footer.is_empty() { 0 } else { utf16(&footer) + 2 };
        let mut payloads = if rendered.text.is_empty() {
            vec![Self::text(if cards.is_empty() { "(empty output)".to_owned() } else { String::new() })]
        } else if footer.is_empty() && utf16(&rendered.text) <= MESSAGE_LIMIT {
            vec![Self::text(rendered.text.into_owned())]
        } else if let Some(chunks) = markdown::split(&rendered, MESSAGE_LIMIT, parts, footer_units) {
            chunks.into_iter().map(Self::text).collect()
        } else {
            let name = format!("omp-{nonce}.txt");
            vec![Self::attachment(
                "Full text is attached (exceeds Discord's message limit).",
                name,
                rendered.text.into_owned().into_bytes(),
            )]
        };
        if let Some(last) = payloads.last_mut() {
            if let Some(card) = cards.last_mut() && !label.is_empty() { card["footer"] = json!({"text":label}); }
            if !cards.is_empty() { last.body["embeds"] = Value::Array(cards); }
            if !footer.is_empty() {
                let content = last.body["content"].as_str().unwrap_or_default();
                let separator = if content.is_empty() { "" } else { "\n\n" };
                last.body["content"] = json!(format!("{content}{separator}{footer}"));
            }
        }
        Ok(payloads)
    }

    fn attachment(content: &str, name: String, bytes: Vec<u8>) -> Self {
        let mut payload = Self::text(content.to_owned());
        payload.body["attachments"] = json!([{ "id": 0, "filename": name }]);
        payload.file = Some((name, bytes));
        payload
    }

    pub fn create(&mut self, nonce: &str) {
        self.body["nonce"] = json!(nonce);
        self.body["enforce_nonce"] = json!(true);
    }

    pub fn edit(&mut self) {
        if self.file.is_none() {
            self.body["attachments"] = json!([]);
        }
        // An edit replaces the whole message: drop embeds the new text lacks.
        if self.body.get("embeds").is_none() {
            self.body["embeds"] = json!([]);
        }
    }

    pub fn apply(self, request: RequestBuilder) -> RequestBuilder {
        match self.file {
            None => request.json(&self.body),
            Some((name, bytes)) => request.form(
                Form::new().json_part(b"payload_json", self.body.to_string().as_bytes())
                    .file_part(b"files[0]", name.as_bytes(), &bytes),
            ),
        }
    }
}

impl State {
    async fn output_payloads(
        &self, route: &Route, text: &str, nonce: &str, parts: usize, label: &str, deadline: Instant,
    ) -> Effect<Vec<Payload>> {
        let (content, cards) = embeds::extract(text, utf16(label));
        if !cards.is_empty() && route.guild_id.is_some() {
            // Thread permissions come from its parent. Unverified permission keeps
            // the original text; never try a second post after an external send.
            let permission = async {
                let parent = self.channel_by_id(&route.channel_id, true).await?;
                if parent.guild_id != route.guild_id || parent.is_thread() { return Ok(false); }
                self.permissions(&parent).await.map(|bits| super::permissions::has(bits, super::permissions::EMBED_LINKS))
            };
            // Reserve time for the text send even if permission lookup stalls.
            let lookup_budget = deadline.saturating_duration_since(Instant::now()) / 2;
            if !matches!(tokio::time::timeout(lookup_budget, permission).await, Ok(Ok(true))) {
                return Payload::split(text, Vec::new(), nonce, parts, label);
            }
        }
        Payload::split(&content, cards, nonce, parts, label)
    }

    pub(super) async fn control_payload(
        &self, route: &Route, text: &str, nonce: &str, components: Value, deadline: Instant,
    ) -> Effect<Payload> {
        let mut payload = self.output_payloads(route, text, nonce, 1, "", deadline).await?.remove(0);
        payload.body["components"] = components;
        Ok(payload)
    }

    pub(super) async fn send_result_attachment(&self, output: &Output, file: VerifiedResultAttachment) -> Effect<String> {
        let deadline = Instant::now() + OUTPUT_SEND_BUDGET;
        if output.route.authority_id != self.config.owner_id || output.route.dashboard_message().is_some() || output.picker.is_some()
            || output.status || output.edit_of.is_some() || !output.text.is_empty()
        {
            return Err(EffectError::rejected("Discord result attachments require owner authority and a standalone file"));
        }
        output.validate_reply()?;
        let label = output.model_label()?;
        let not_started = || EffectError::rejected("Discord output deadline expired before sending");
        let channel = timeout_at(deadline, self.work_output_destination(&output.route))
            .await
            .map_err(|_| not_started())??;
        #[derive(Deserialize)]
        struct Receipt {
            #[serde(flatten)]
            message: RemoteMessage,
            attachments: Vec<RemoteAttachment>,
        }
        let size = file.bytes.len();
        let mut payload = Payload::attachment(&model_subtext(&label), file.name.clone(), file.bytes);
        payload.create(&nonce(&output.id, &output.route, 0));
        if let Some(reply) = &output.reply_to {
            payload.body["message_reference"] =
                json!({"message_id": reply.message_id, "fail_if_not_exists": false});
        }
        let request = payload.apply(self.rest.request(
            Method::Post, &format!("channels/{}/messages", channel.id),
        ));
        if Instant::now() >= deadline {
            return Err(not_started());
        }
        let sent: Receipt = self.rest.response_before(request, deadline).await?;
        if !sent.message.belongs(&output.route) || !snowflake(&sent.message.id)
            || !matches!(sent.attachments.as_slice(), [item] if snowflake(&item.id)
                && item.filename == file.name && usize::try_from(item.size) == Ok(size)) {
            return Err(broken("Discord result attachment receipt could not be verified"));
        }
        Ok(sent.message.id)
    }

    /// Replace a status message in place. A rejected edit fails this output;
    /// it is never turned into a new post, and an ambiguous edit stays uncertain.
    async fn edit_status(
        &self,
        output: &Output,
        target: &MessageReference,
        deadline: Instant,
    ) -> Effect<String> {
        if !snowflake(&target.message_id)
            || target.route.physical() != output.route.physical()
            || output.picker.is_some()
        {
            return Err(EffectError::rejected(
                "Discord status edit requires a plain message in the exact destination conversation",
            ));
        }
        let label = output.model_label()?;
        let not_started =
            || EffectError::rejected("Discord output deadline expired before sending");
        let channel = timeout_at(deadline, self.work_output_destination(&output.route))
            .await
            .map_err(|_| not_started())??;
        let mut payload = self.output_payloads(
            &output.route, &output.text, &nonce(&output.id, &output.route, 0), 1, &label, deadline,
        ).await?.remove(0);
        payload.edit();
        let request = payload.apply(self.rest.request(
            Method::Patch,
            &format!("channels/{}/messages/{}", channel.id, target.message_id),
        ));
        if Instant::now() >= deadline {
            return Err(not_started());
        }
        let edited: RemoteMessage = self.rest.response_before(request, deadline).await?;
        if !edited.belongs(&output.route) || edited.id != target.message_id {
            return Err(broken("Discord status edit receipt could not be verified"));
        }
        Ok(edited.id)
    }

    pub(super) async fn activity(
        &self,
        source: &MessageReference,
        activity: Activity,
    ) -> Effect<()> {
        if !snowflake(&source.message_id) {
            return Err(EffectError::rejected(
                "Activity requires a Discord message snowflake",
            ));
        }
        let channel = self.destination(&source.route).await?;
        let reaction = |method, emoji: &str| self.rest.request(
            method,
            &format!("channels/{}/messages/{}/reactions/{emoji}/@me", channel.id, source.message_id),
        );
        const EYES: &str = "%F0%9F%91%80";
        const CHECK: &str = "%E2%9C%85";
        let (method, emoji) = match activity {
            Activity::Received if source.input_id.as_deref().is_some_and(|id| id.contains(":edit:")) => {
                // The old answer no longer describes the message. Still try
                // to show receipt if removing our previous check fails.
                let cleared = self.rest.empty(reaction(Method::Delete, CHECK)).await;
                let received = self.rest.empty(reaction(Method::Put, EYES)).await;
                return cleared.and(received);
            }
            Activity::Received => (Method::Put, EYES),
            Activity::Thinking => {
                if !self.stopping.load(Ordering::Acquire)
                    && let Some((id, cancel, deadline)) =
                        self.typing.lock().await.start(&channel.id, &source.message_id, TYPING_MAX)
                {
                    self.rest.detach(typing_loop(
                        Arc::clone(&self.rest),
                        Arc::clone(&self.typing),
                        channel.id,
                        id,
                        cancel,
                        deadline,
                        TYPING_INTERVAL,
                    ));
                }
                return Ok(());
            }
            Activity::Idle => {
                self.typing.lock().await.stop(&channel.id, &source.message_id);
                return Ok(());
            }
            Activity::Answered => {
                self.typing.lock().await.stop(&channel.id, &source.message_id);
                // Keep the receipt if Discord refuses the new reaction.
                self.rest.empty(reaction(Method::Put, CHECK)).await?;
                (Method::Delete, EYES)
            }
        };
        self.rest.empty(reaction(method, emoji)).await
    }

    pub(super) async fn download(&self, route: &Route, file: &Attachment) -> Effect<Response> {
        self.assert_route(route)?;
        let url = attachment_url(&file.url).ok_or_else(|| {
            EffectError::rejected("Attachment is not an authorized Discord CDN attachment")
        })?;
        let mut segments = url.path_segments().into_iter().flatten().skip(1);
        if file.size > 9_007_199_254_740_991
            || segments.next() != Some(route.destination())
            || segments.next() != Some(file.id.as_str())
        {
            return Err(EffectError::rejected(
                "Discord attachment does not belong to this destination and resource",
            ));
        }
        self.destination(route).await?;
        // Unit fixtures keep the validated CDN identity but use their real loopback HTTP server.
        #[cfg(test)]
        let url = match Url::parse(&self.rest.api) {
            Ok(mut origin) if origin.scheme() == "http" && origin.host_str() == Some("127.0.0.1") => {
                origin.set_path(url.path());
                origin.set_query(url.query());
                origin
            }
            _ => url,
        };
        let response = self
            .rest
            .client
            .get(url)
            .timeout(Duration::from_secs(60))
            .send()
            .await
            .map_err(|_| EffectError::rejected("Discord attachment download failed"))?;
        if !response.status().is_success() {
            return Err(EffectError::rejected(
                "Discord attachment download was rejected",
            ));
        }
        Ok(response)
    }
}
