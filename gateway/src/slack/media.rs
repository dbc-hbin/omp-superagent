use std::time::Duration;

use reqwest::{Response, Url};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::adapter::EffectError;

use super::Inner;
use super::api::secure_url;
use super::wire::{Attachment, Route, Ts, file_id, js_len, same_optional};

#[path = "output.rs"]
mod output;

const FILE_LIMIT: usize = 8 * 1024 * 1024;
pub(super) const TEXT_LIMIT: usize = 3_000;
const MESSAGE_BLOCKS: usize = 50;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum ReceiptProof {
    Standard,
    ExactThread,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct MessageRef {
    route: Route,
    message_id: Ts,
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum Activity {
    Received,
    Thinking,
    Idle,
}

#[derive(Deserialize)]
struct Posted {
    channel: String,
    ts: Ts,
    #[serde(default)]
    message: Value,
}

impl Posted {
    fn confirms(&self, route: &Route) -> bool {
        self.channel == route.channel_id
            && route.thread_id.as_ref() != Some(&self.ts)
            && same_optional(&self.message, "channel", &route.channel_id)
            && same_optional(&self.message, "ts", self.ts.as_str())
            && (self.message.get("thread_ts").is_none()
                || matches_thread(&self.message, route, &self.ts))
    }
}

#[derive(Deserialize)]
struct UploadTicket {
    file_id: String,
    upload_url: String,
}

#[derive(Deserialize)]
struct UploadComplete {
    files: Vec<FileRef>,
}

#[derive(Deserialize)]
struct FileRef {
    id: String,
}

pub(super) fn plain(text: &str) -> Value {
    let text = if text.is_empty() { "(empty)" } else { text };
    json!({ "type": "plain_text", "text": text, "emoji": false })
}

pub(super) fn sections(text: &str) -> Vec<Value> {
    let mut blocks = Vec::new();
    let mut start = 0;
    let mut len = 0;
    for (index, point) in text.char_indices() {
        if len + point.len_utf16() > TEXT_LIMIT {
            blocks.push(json!({ "type": "section", "text": plain(&text[start..index]) }));
            start = index;
            len = 0;
        }
        len += point.len_utf16();
    }
    blocks.push(json!({ "type": "section", "text": plain(&text[start..]) }));
    blocks
}

pub(super) fn message_payload(text: &str, blocks: Vec<Value>) -> Result<Value, EffectError> {
    let mut args = blocks_payload(blocks)?;
    let text = if text.is_empty() {
        "(empty output)"
    } else {
        text
    };
    let fallback = text
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;");
    if js_len(&fallback) <= TEXT_LIMIT {
        args["text"] = json!(fallback);
    }
    Ok(args)
}

fn blocks_payload(blocks: Vec<Value>) -> Result<Value, EffectError> {
    if blocks.len() > MESSAGE_BLOCKS {
        return Err(EffectError::rejected(
            "Slack card exceeds 50 blocks; use the local OMP interface",
        ));
    }
    Ok(json!({ "blocks": blocks, "parse": "none", "link_names": false }))
}

fn matches_thread(message: &Value, route: &Route, ts: &Ts) -> bool {
    match &route.thread_id {
        // A thread output is a reply, not its parent message.
        Some(root) => root != ts && message["thread_ts"] == root.as_str(),
        None => same_optional(message, "thread_ts", ts.as_str()),
    }
}

fn file_shares<'a>(file: &'a Value, channel: &'a str) -> impl Iterator<Item = &'a Value> {
    ["public", "private"].into_iter().flat_map(move |kind| {
        file["shares"][kind][channel].as_array().into_iter().flatten()
    })
}

impl Inner {
    pub(super) async fn post(
        &self,
        route: &Route,
        text: &str,
        blocks: Option<Vec<Value>>,
    ) -> Result<Ts, EffectError> {
        self.post_payload(
            route, message_payload(text, blocks.unwrap_or_else(|| sections(text)))?, ReceiptProof::Standard,
        ).await
    }

    async fn post_payload(&self, route: &Route, mut args: Value, proof: ReceiptProof) -> Result<Ts, EffectError> {
        args["channel"] = json!(route.channel_id);
        if let Some(root) = &route.thread_id {
            args["thread_ts"] = json!(root);
        }
        args["mrkdwn"] = json!(false);
        args["unfurl_links"] = json!(false);
        args["unfurl_media"] = json!(false);
        let receipt: Posted = self.api.call("chat.postMessage", args).await?;
        if !receipt.confirms(route) {
            return Err(EffectError::uncertain(
                "Slack send has no authoritative destination receipt",
            ));
        }
        if proof == ReceiptProof::ExactThread && route.thread_id.is_some()
            && receipt.message.get("thread_ts").is_none()
        {
            let unconfirmed = || EffectError::uncertain("Slack repair post was not confirmed in its exact thread");
            let message = self.history_message(route, &receipt.ts).await.map_err(|_| unconfirmed())?;
            let identity = self.identity().await.map_err(|_| unconfirmed())?;
            if message["type"] != "message"
                || message["user"] != identity.bot_user || message["bot_id"] != identity.bot_id
                || !same_optional(&message, "app_id", &identity.app_id)
                || !same_optional(&message, "channel", &route.channel_id)
                || !["team", "user_team", "source_team"].iter().all(|key| same_optional(&message, key, &self.team))
                || !matches_thread(&message, route, &receipt.ts)
            {
                return Err(unconfirmed());
            }
        }
        Ok(receipt.ts)
    }

    async fn upload(
        &self, route: &Route, filename: String, bytes: Vec<u8>, proof: ReceiptProof,
    ) -> Result<String, EffectError> {
        let ticket: UploadTicket = self
            .api
            .call(
                "files.getUploadURLExternal",
                json!({ "filename": filename, "length": bytes.len() }),
            )
            .await?;
        if !file_id(&ticket.file_id) {
            return Err(EffectError::rejected(
                "Slack returned an invalid upload ticket",
            ));
        }
        let url = authorized_file_url(&ticket.upload_url, "/upload/v1/", false)
            .ok_or_else(|| EffectError::rejected("Slack returned an unauthorized upload URL"))?;
        let response = self
            .api
            .file_upload(url)
            .timeout(Duration::from_secs(60))
            .header(reqwest::header::CONTENT_TYPE, "application/octet-stream")
            .body(bytes)
            .send()
            .await
            .map_err(|_| {
                EffectError::rejected("Slack file upload failed before publication was attempted")
            })?;
        if !response.status().is_success() {
            return Err(EffectError::rejected(
                "Slack file bytes were not accepted; publication was not attempted",
            ));
        }
        drop(response);
        let mut args = json!({
            "files": [{ "id": ticket.file_id, "title": filename }], "channel_id": route.channel_id,
        });
        if let Some(root) = &route.thread_id {
            args["thread_ts"] = json!(root);
        }
        let receipt: UploadComplete = self.api.call("files.completeUploadExternal", args).await?;
        if !receipt.files.iter().any(|file| file.id == ticket.file_id) {
            return Err(EffectError::uncertain(
                "Slack file publication has no authoritative receipt",
            ));
        }
        if let (ReceiptProof::ExactThread, Some(root)) = (proof, &route.thread_id) {
            // Completion only acknowledges the file ID, not where it was
            // shared. Read back the matching bot-owned share, never reupload.
            let unconfirmed = || EffectError::uncertain("Slack repair file was not confirmed in its exact thread");
            let readback: Value = self.api.call("files.info", json!({"file":ticket.file_id}))
                .await.map_err(|_| unconfirmed())?;
            let file = &readback["file"];
            let identity = self.identity().await.map_err(|_| unconfirmed())?;
            if file["id"] != ticket.file_id || file["user"] != identity.bot_user
                || file["mode"] != "hosted" || file["is_external"] != false
                || file["file_access"] == "check_file_info" || !same_optional(file, "team_id", &self.team)
                || !file_shares(file, &route.channel_id).any(|share| {
                    share["team_id"] == self.team && share["thread_ts"] == root.as_str()
                        && share["ts"].as_str().and_then(Ts::parse).is_some_and(|ts| ts != *root)
                })
            {
                return Err(unconfirmed());
            }
        }
        Ok(format!("file:{}", ticket.file_id))
    }

    pub(super) async fn activity(
        &self,
        target: MessageRef,
        activity: Activity,
    ) -> Result<(), EffectError> {
        self.destination(&target.route).await?;
        let (method, reaction, idempotent) = match activity {
            Activity::Received => ("reactions.add", "eyes", "already_reacted"),
            Activity::Thinking => ("reactions.add", "thought_balloon", "already_reacted"),
            Activity::Idle => ("reactions.remove", "thought_balloon", "no_reaction"),
        };
        let result = self.api.call::<Value>(method, json!({
            "channel": target.route.channel_id, "timestamp": target.message_id, "name": reaction,
        })).await;
        match result {
            Ok(_) => Ok(()),
            Err(error) if error.is_code(idempotent) => Ok(()),
            Err(error) => Err(error.into()),
        }
    }

    pub(super) async fn download(
        &self,
        route: Route,
        attachment: Attachment,
    ) -> Result<Response, EffectError> {
        self.destination(&route).await?;
        if !file_id(&attachment.id)
            || attachment.url != format!("slack-file:{}", attachment.id)
            || attachment.size > (1_u64 << 53) - 1
        {
            return Err(EffectError::rejected(
                "Slack attachment reference is not an authorized file ID",
            ));
        }
        let result: Value = self
            .api
            .call("files.info", json!({ "file": attachment.id }))
            .await?;
        let file = &result["file"];
        if file["id"] != attachment.id
            || file["user"] != self.owner
            || file["mode"] != "hosted"
            || file["is_external"] != false
            || file["file_access"] == "check_file_info"
            || !same_optional(file, "team_id", &self.team)
        {
            return Err(EffectError::rejected(
                "Slack file is not an owned hosted workspace attachment",
            ));
        }
        if !file_shares(file, &route.channel_id).any(|share| {
            share["team_id"] == self.team
                && share["ts"].as_str().and_then(Ts::parse).is_some_and(|ts| {
                    match &route.thread_id {
                        Some(root) => share["thread_ts"] == root.as_str() || &ts == root,
                        None => share.get("thread_ts").is_none_or(|thread| thread == ts.as_str()),
                    }
                })
        }) {
            return Err(EffectError::rejected(
                "Slack file has no authoritative share in the original destination",
            ));
        }
        let path = format!("/files-pri/{}-{}/", self.team, attachment.id);
        let url = file
            .get("url_private_download")
            .filter(|value| !value.is_null())
            .unwrap_or(&file["url_private"]);
        let url = url
            .as_str()
            .and_then(|raw| authorized_file_url(raw, &path, true))
            .ok_or_else(|| {
                EffectError::rejected(
                    "Slack private file URL is not on the allowed workspace/file path",
                )
            })?;
        let response = self
            .api
            .private_download(url)
            .timeout(Duration::from_secs(60))
            .send()
            .await
            .map_err(|_| EffectError::rejected("Slack private attachment download failed"))?;
        if response.status().is_redirection() {
            return Err(EffectError::rejected(
                "Slack private attachment download failed",
            ));
        }
        Ok(response)
    }
}

fn authorized_file_url(raw: &str, path: &str, reject_encoded_path: bool) -> Option<Url> {
    let url = Url::parse(raw).ok()?;
    let accepted_path = url.path().starts_with(path)
        && (!reject_encoded_path || {
            let path = url.path().to_ascii_lowercase();
            !["%2f", "%5c", "%2e"]
                .iter()
                .any(|sequence| path.contains(sequence))
        });
    (secure_url(&url, "https")
        && url.host_str() == Some("files.slack.com")
        && url.fragment().is_none()
        && accepted_path)
        .then_some(url)
}

#[cfg(test)]
#[path = "media_tests.rs"]
mod tests;
