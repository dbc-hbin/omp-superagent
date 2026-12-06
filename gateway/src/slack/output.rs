use std::time::Duration;

use reqwest::Url;
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::time::{Instant, sleep_until, timeout_at};

use crate::adapter::EffectError;
use crate::picker::Picker;
use crate::result_attachment::VerifiedResultAttachment;

use super::super::picker::menu_blocks;
use super::super::api::secure_url;
use super::super::wire::{js_len, short_hash};
use super::{
    FILE_LIMIT, Inner, MessageRef, Posted, ReceiptProof, Route, TEXT_LIMIT, Ts, blocks_payload, matches_thread,
    message_payload, plain, same_optional,
};

#[path = "output_blocks.rs"]
mod blocks;

const SEND_BUDGET: Duration = Duration::from_secs(25);
// Slack generally permits one post per second in a channel. Do not depend on
// its burst allowance when publishing one logical output in multiple posts.
// https://docs.slack.dev/reference/methods/chat.postMessage/#rate_limiting
const POST_INTERVAL: Duration = Duration::from_secs(1);
const STATUS_PREFIX: &str = "omp-status:";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(in crate::slack) struct Output {
    id: String,
    route: Route,
    text: String,
    picker: Option<Picker>,
    #[serde(default)]
    status: bool,
    edit_of: Option<MessageRef>,
    reply_to: Option<JoinedReply>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct JoinedReply {
    #[serde(flatten)]
    source: MessageRef,
    require_existing: bool,
    joined_answer_id: Ts,
}

#[derive(Deserialize)]
struct Permalink {
    channel: String,
    permalink: String,
}

impl Output {
    fn status_payload(&self) -> Result<Value, EffectError> {
        if self.picker.is_some() || js_len(&self.text) > TEXT_LIMIT {
            return Err(EffectError::rejected(
                "Slack status requires plain text in a single message",
            ));
        }
        let block_id = format!(
            "{STATUS_PREFIX}{}",
            short_hash(&json!([self.id, self.route.key()]))
        );
        message_payload(
            &self.text,
            vec![json!({"type":"section","block_id":block_id,"text":plain(&self.text)})],
        )
    }
}

impl Inner {
    pub(in crate::slack) async fn send_result_attachment(
        &self,
        output: Output,
        file: VerifiedResultAttachment,
    ) -> Result<String, EffectError> {
        if output.route.authority_id != self.owner
            || output.picker.is_some()
            || output.status
            || output.edit_of.is_some()
            || output.reply_to.is_some()
            || !output.text.is_empty()
        {
            return Err(EffectError::rejected(
                "Slack result attachments require owner authority and a standalone file",
            ));
        }
        self.destination(&output.route).await?;
        self.upload(&output.route, file.name, file.bytes, ReceiptProof::Standard).await
    }

    pub(in crate::slack) async fn send(&self, output: Output, proof: ReceiptProof) -> Result<String, EffectError> {
        let deadline = Instant::now() + SEND_BUDGET;
        if output.text.len() > FILE_LIMIT {
            return Err(EffectError::rejected(
                "Slack text output exceeds the safe 8 MiB upload limit",
            ));
        }
        if let Some(reply) = &output.reply_to {
            let payload = timeout_at(deadline, self.joined_notice(&output, reply))
                .await
                .map_err(|_| not_started())?
                .map_err(|mut error| {
                    // Only read-only verification has run. This notice was not
                    // posted, even if Slack returned no authoritative read.
                    // Keep any provider-specified delay for a fresh attempt.
                    error.certainty = "rejected";
                    error
                })?;
            return self
                .send_parts(&output, vec![payload], deadline, proof)
                .await
                .map_err(|mut error| {
                    // The joined notice retry hint is reserved for preflight.
                    // Once posting begins, keep its outcome terminal as reported.
                    error.retry_after_ms = None;
                    error
                });
        }
        timeout_at(deadline, self.destination(&output.route))
            .await
            .map_err(|_| not_started())??;
        if let Some(target) = &output.edit_of {
            return self.edit_status(&output, target, deadline).await;
        }
        if output.status {
            return self
                .send_parts(&output, vec![output.status_payload()?], deadline, proof)
                .await;
        }
        if let Some(spec) = &output.picker {
            let _delivery = self.ctx.pickers.delivery().await;
            if let Some(opening) =
                self.ctx.pickers.open(&output.id, json!(output.route), &output.text, spec)?
            {
                let receipt = self
                    .post(
                        &output.route,
                        &opening.menu.text,
                        Some(menu_blocks(&opening.menu)),
                    )
                    .await?
                    .as_str()
                    .to_owned();
                self.ctx.pickers.posted(opening, receipt.clone())?;
                return Ok(receipt);
            }
        }
        let Some(parts) = blocks::inline(&output.text) else {
            if Instant::now() >= deadline {
                return Err(not_started());
            }
            let filename = format!(
                "omp-{}.txt",
                short_hash(&json!([output.id, output.route.key()]))
            );
            return self.upload(&output.route, filename, output.text.into_bytes(), proof).await;
        };
        let payloads = parts.into_iter().map(|part| match part {
            blocks::Part::Text(text) => {
                message_payload(&text, vec![json!({"type":"section","text":plain(&text)})])
            }
            // Slack derives accessibility text from supported blocks. Using
            // the original source or only the surrounding prose would omit
            // or obscure the actual card content for screen reader users.
            blocks::Part::Blocks(blocks) => blocks_payload(blocks),
        }).collect::<Result<Vec<_>, _>>()?;
        self.send_parts(&output, payloads, deadline, proof).await
    }

    async fn joined_notice(&self, output: &Output, reply: &JoinedReply) -> Result<Value, EffectError> {
        let route = &output.route;
        let source = &reply.source.message_id;
        let answer = &reply.joined_answer_id;
        if !reply.require_existing || reply.source.route.physical() != route.physical()
            || source == answer || output.status || output.edit_of.is_some() || output.picker.is_some() || !output.text.is_empty()
        {
            return Err(EffectError::rejected("Slack joined answer requires two exact messages in its original route"));
        }
        // Reads are only evidence for the not-yet-sent notice. A failed read
        // cannot cause an unanchored message to be posted.
        self.destination(route).await?;
        let (original, published) = tokio::try_join!(
            self.history_message(route, source), self.history_message(route, answer),
        )?;
        let identity = self.identity().await?;
        let exact = |message: &Value, ts: &Ts| {
            message["type"] == "message"
                && same_optional(message, "channel", &route.channel_id)
                && ["team", "user_team", "source_team"].iter().all(|key| same_optional(message, key, &self.team))
                && matches_thread(message, route, ts)
        };
        if !exact(&original, source) || !self.owner_message(&original) || !exact(&published, answer)
            || published["user"] != identity.bot_user || published["bot_id"] != identity.bot_id
            || !same_optional(&published, "app_id", &identity.app_id)
        {
            return Err(EffectError::rejected("Slack joined messages could not be verified on their exact route"));
        }
        let (source_url, answer_url) = tokio::try_join!(
            self.exact_permalink(route, source), self.exact_permalink(route, answer),
        )?;
        blocks_payload(vec![json!({"type":"rich_text","elements":[{
            "type":"rich_text_section","elements":[
                {"type":"link","url":source_url.as_str(),"text":"이 후속 메시지"},
                {"type":"text","text":"와 함께 처리한 "},
                {"type":"link","url":answer_url.as_str(),"text":"HEAD 통합 답변"}
            ]
        }]})])
    }

    async fn exact_permalink(&self, route: &Route, ts: &Ts) -> Result<Url, EffectError> {
        let receipt: Permalink = self.api.call("chat.getPermalink", json!({
            "channel":route.channel_id,"message_ts":ts,
        })).await?;
        let url = Url::parse(&receipt.permalink)
            .map_err(|_| EffectError::rejected("Slack returned an invalid message permalink"))?;
        let path = format!("/archives/{}/p{}", route.channel_id, ts.as_str().replace('.', ""));
        if receipt.channel != route.channel_id || !secure_url(&url, "https")
            || !url.domain().is_some_and(|host| host.ends_with(".slack.com"))
            || url.path() != path || url.fragment().is_some()
            || url.query_pairs().any(|(key, value)| match key.as_ref() {
                "cid" => value != route.channel_id,
                "thread_ts" => route.thread_id.as_ref().is_none_or(|root| value != root.as_str()),
                _ => true,
            })
        {
            return Err(EffectError::rejected("Slack returned an invalid message permalink"));
        }
        Ok(url)
    }

    async fn send_parts(
        &self,
        output: &Output,
        payloads: Vec<Value>,
        deadline: Instant,
        proof: ReceiptProof,
    ) -> Result<String, EffectError> {
        let mut sent: Vec<Ts> = Vec::with_capacity(payloads.len());
        let mut next_post = Instant::now();
        for payload in payloads {
            if next_post >= deadline || Instant::now() >= deadline {
                return Err(if sent.is_empty() { not_started() } else { partial() });
            }
            if Instant::now() < next_post {
                sleep_until(next_post).await;
            }
            if Instant::now() >= deadline {
                return Err(if sent.is_empty() { not_started() } else { partial() });
            }
            next_post = Instant::now() + POST_INTERVAL;
            let result = timeout_at(deadline, self.post_payload(&output.route, payload, proof))
                .await
                .map_err(|_| EffectError::uncertain("Slack message post missed its receipt deadline"))
                .and_then(|receipt| receipt);
            match result {
                Ok(ts) if sent.last().is_none_or(|before| ts.compare(before).is_gt()) => sent.push(ts),
                Ok(_) => return Err(EffectError::uncertain("Slack output part receipt did not advance")),
                Err(error) if sent.is_empty() => return Err(error),
                Err(_) => return Err(partial()),
            }
        }
        let (first, remaining) = sent.split_first()
            .ok_or_else(|| EffectError::uncertain("Slack message was not sent"))?;
        if let Some(last) = remaining.last() {
            // Slack timestamps are unique in a conversation, not across workspaces
            // or channels. The controller additionally checks the physical route.
            let entries = remaining.iter().map(|ts| (
                format!("slack:output-part:{}", json!([output.route.account_id, output.route.channel_id, ts])),
                output.id.as_str(),
            )).chain(std::iter::once((format!("slack:output-last:{}", output.id), last.as_str())));
            self.ctx.insert_meta_if_absent(entries)
                .map_err(|_| EffectError::uncertain("Slack output part receipts could not be saved"))?;
        }
        Ok(first.as_str().to_owned())
    }

    async fn edit_status(
        &self,
        output: &Output,
        target: &MessageRef,
        deadline: Instant,
    ) -> Result<String, EffectError> {
        let route = &output.route;
        if !output.status || target.route.physical() != route.physical() {
            return Err(EffectError::rejected(
                "Slack status edit requires the exact original destination",
            ));
        }
        let mut args = output.status_payload()?;
        let message = timeout_at(deadline, self.history_message(route, &target.message_id))
            .await
            .map_err(|_| not_started())?
            .map_err(|error| EffectError::rejected(error.message))?;
        let identity = self.identity().await?;
        if message["type"] != "message"
            || message["user"] != identity.bot_user
            || message["bot_id"] != identity.bot_id
            || !same_optional(&message, "app_id", &identity.app_id)
            || !same_optional(&message, "channel", &route.channel_id)
            || ["team", "user_team", "source_team"].iter()
                .any(|key| !same_optional(&message, key, &self.team))
            || !matches_thread(&message, route, &target.message_id)
            || !is_plain_status(&message)
        {
            return Err(EffectError::rejected(
                "Slack message is not the original bot-authored status in this destination",
            ));
        }
        args["channel"] = json!(route.channel_id);
        args["ts"] = json!(target.message_id);
        args["as_user"] = json!(true);
        if Instant::now() >= deadline {
            return Err(not_started());
        }
        let receipt: Posted = timeout_at(deadline, self.api.call("chat.update", args))
            .await
            .map_err(|_| EffectError::uncertain("Slack status update missed its receipt deadline"))??;
        if receipt.ts != target.message_id || !receipt.confirms(route) {
            return Err(EffectError::uncertain(
                "Slack status update has no authoritative destination receipt",
            ));
        }
        Ok(receipt.ts.as_str().to_owned())
    }
}

fn not_started() -> EffectError {
    EffectError::rejected("Slack output deadline expired before sending")
}

fn partial() -> EffectError {
    EffectError::uncertain("Slack output was only partially delivered")
}

fn is_plain_status(message: &Value) -> bool {
    let Some([block]) = message["blocks"].as_array().map(Vec::as_slice) else {
        return false;
    };
    let marked = block["block_id"].as_str().and_then(|id| id.strip_prefix(STATUS_PREFIX));
    block["type"] == "section"
        && marked.is_some_and(|id| !id.is_empty() && id.bytes().all(|byte| byte.is_ascii_hexdigit()))
        && block["text"]["type"] == "plain_text"
        && block.get("accessory").is_none()
        && block.get("fields").is_none()
        && ["attachments", "files"].iter().all(|key| {
            message.get(key).is_none_or(|items| items.as_array().is_some_and(Vec::is_empty))
        })
}
