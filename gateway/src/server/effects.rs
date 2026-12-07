use std::{sync::Arc, time::Duration};

use anyhow::{Context, ensure};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use tokio::sync::oneshot;
use tokio::time::{Instant, timeout, timeout_at};
use uuid::Uuid;

use super::{
    Hub,
    events::safe_integer,
    protocol::{Fault, WireResult, effect_id, object, rejected},
    repair::DELIVERY_LIMIT,
};
use crate::{
    adapter::EffectError,
    group::Reply as GroupReply,
    result_attachment::{LegacyPayload, Reference, Snapshot, VerifiedResultAttachment},
    store::{
        EffectStart, PHYSICAL_ROUTE_FIELDS, discord_presence::OPERATION as PRESENCE,
        purpose_request::ContextRequest,
    },
};

#[path = "slack_context.rs"]
mod slack_context;

impl Hub {
    pub(super) async fn effect(
        self: &Arc<Self>,
        mut data: Map<String, Value>,
    ) -> WireResult<Value> {
        let (id, operation, mut args) = match (
            data.remove("id"),
            data.remove("operation"),
            data.remove("args"),
        ) {
            (Some(Value::String(id)), Some(Value::String(operation)), Some(Value::Array(args)))
                if effect_id(&id) =>
            {
                (id, operation, args)
            }
            _ => return Err(rejected("Invalid Gateway effect")),
        };
        let allowed = match operation.as_str() {
            "send"
            | "sendGroup"
            | "showApproval"
            | "dismissApproval"
            | "inspectDiscordContext"
            | "discordPurpose"
            | "inspectSlackContext"
            | "slackPurpose"
            | PRESENCE => args.len() == 1,
            "setActivity" | "updateThread" => args.len() == 2,
            "fetchAfter" => (2..=3).contains(&args.len())
                || matches!(args.as_slice(), [route, _, _, peers] if route["platform"] == "discord" && peers == true),
            "inspectThread" => (1..=2).contains(&args.len()),
            "canCreateThread" => (1..=3).contains(&args.len()),
            "createThread" => (2..=5).contains(&args.len()),
            _ => false,
        };
        if !allowed {
            return Err(rejected("Unknown Gateway effect"));
        }
        let presence = operation == PRESENCE;
        if presence && !data.is_empty() {
            return Err(rejected("Invalid messenger presence effect"));
        }
        let group_output = if operation == "sendGroup" {
            let reply = GroupReply::deserialize(&args[0]).map_err(|_| rejected("Invalid group reply"))?;
            let request = self.store.group_request(&reply.source_id)?
                .filter(|request| self.adapters.rooms.current_request(request))
                .ok_or_else(|| rejected("Group reply source is unavailable or no longer authorized"))?;
            let text = request.reply_text(&reply)?;
            Some(json!({
                "id": id, "route": request.route, "messageId": request.message_id, "text": text
            }))
        } else {
            self.adapters.authorize_effect(&operation, &args)?;
            None
        };
        let attachment = if let ("send", [output]) = (operation.as_str(), args.as_mut_slice())
            && output.get("resultAttachment").is_some()
        {
            Some(self.claim_result_attachment(&id, output)?)
        } else {
            None
        };
        let ledger_args = attachment.as_ref().map_or(args.as_slice(), |attempt| attempt.fingerprint.as_slice());
        if !presence
            && let EffectStart::Previous(result) = self.store.begin_effect(&id, &operation, ledger_args)?
        {
            return Ok(result);
        }
        let (send, result) = oneshot::channel();
        let hub = Arc::clone(self);
        // An HTTP cancellation is not permission to cancel a remote mutation
        // after its attempt has been journaled. Shutdown drains this task too.
        drop(self.effects.spawn(async move {
            let dispatched = match group_output {
                Some(output) => hub.adapters.send_group(output).await.map_err(Fault::from),
                None if presence => hub
                    .adapters
                    .messenger_presence(&id, &args[0])
                    .await
                    .map_err(Fault::from),
                None => match attachment {
                    Some(attempt) => hub.dispatch_result_attachment(&args[0], attempt.payload).await,
                    None => hub.dispatch_effect(&operation, &args).await,
                },
            };
            let result = match dispatched {
                Ok(value)
                    if value.is_null()
                        && matches!(operation.as_str(), "setActivity" | "dismissApproval") =>
                {
                    json!({"ok": true})
                }
                Ok(value) => json!({"ok": true, "value": value}),
                Err(fault) => fault.into_json(),
            };
            let receipt = if presence {
                Ok(result)
            } else {
                hub.store.finish_effect(&id, &result).map(|()| result)
            };
            drop(send.send(receipt));
        }));
        Ok(result.await.map_err(anyhow::Error::from)??)
    }

    /// This is not a wire effect: only the Gateway repair reader holds a
    /// current-boot claim, and the ledger binds the output to the exact source.
    pub(super) async fn send_repair_receipt(self: &Arc<Self>, input: &Value, text: &str) -> anyhow::Result<()> {
        let deadline = Instant::now() + DELIVERY_LIMIT;
        let route = &input["route"];
        timeout(Duration::from_secs(10), self.adapters.effect("assertRoute", std::slice::from_ref(route))).await??;
        let id = Uuid::new_v4().to_string();
        let mut output = json!({"id":format!("repair:{id}"),"sourceId":input["id"],"route":route,"text":text});
        if route["platform"] == "discord" && input["messageId"].is_string() {
            output["replyTo"] = json!({"route":route,"messageId":input["messageId"],"requireExisting":true});
        }
        validate_reply(&output).map_err(|_| anyhow::anyhow!("Invalid repair receipt destination"))?;
        self.store.begin_repair_effect(&id, input, &output)?;
        let (send, receipt) = oneshot::channel();
        let hub = Arc::clone(self);
        // A timed-out workflow cannot authorize recovery. Still finish the
        // recorded attempt once; never post it a second time to obtain proof.
        drop(self.effects.spawn(async move {
            let delivered = if Instant::now() >= deadline {
                Err(EffectError::rejected("Repair receipt deadline expired before sending"))
            } else {
                timeout_at(deadline, hub.adapters.send_repair(&output)).await
                    .map_err(|_| EffectError::uncertain("Repair receipt deadline expired after dispatch"))
                    .and_then(|receipt| receipt)
                    .and_then(|value| {
                        if value.as_str().is_some_and(|id| !id.is_empty()) { Ok(value) }
                        else { Err(EffectError::uncertain("Repair session delivery was not confirmed")) }
                    })
            };
            let result = match delivered {
                Ok(value) => json!({"ok":true,"value":value}),
                Err(error) => Fault::from(error).into_json(),
            };
            drop(send.send(hub.store.finish_effect(&id, &result).map(|()| result)));
        }));
        let receipt = timeout_at(deadline, receipt).await
            .context("Repair session delivery did not arrive before its deadline")?
            .context("Repair session delivery was not confirmed")??;
        ensure!(receipt["ok"] == true && Instant::now() < deadline, "Repair session delivery was not confirmed in time");
        Ok(())
    }

    fn claim_result_attachment(&self, effect_id: &str, output: &mut Value) -> WireResult<AttachmentAttempt> {
        validate_reply(output)?;
        let invalid = || rejected("Result attachment does not match the claimed outbox receipt");
        let wire = output.get("resultAttachment").ok_or_else(invalid)?;
        let reference = Reference::deserialize(wire).map_err(|_| invalid())?;
        let output_id = output["id"].as_str().ok_or_else(invalid)?;
        let key = serde_json::to_vec(&["result-attachment", output_id]).map_err(anyhow::Error::from)?;
        let hash = Sha256::digest(key);
        let mut uuid = [0; 16];
        uuid.copy_from_slice(&hash[..16]);
        if uuid::Uuid::from_bytes(uuid).hyphenated().to_string() != effect_id {
            return Err(invalid());
        }
        let (mut saved_output, stored) = self.store.claimed_result_output(output_id)?.ok_or_else(invalid)?;
        saved_output["resultAttachment"] = wire.clone();
        saved_output.sort_all_objects();
        output.sort_all_objects();
        if *output != saved_output {
            return Err(invalid());
        }
        let payload = match reference {
            Reference::Snapshot(snapshot) if stored == output["resultAttachment"] => {
                AttachmentPayload::Snapshot(snapshot)
            }
            Reference::Snapshot(_) => return Err(invalid()),
            Reference::Legacy(reference) => {
                let payload = LegacyPayload::deserialize(&stored).map_err(|_| invalid())?;
                if !reference.legacy || reference.name != payload.name {
                    return Err(invalid());
                }
                // Reconstruct exactly the sorted argument the pre-spool
                // Gateway hashed. A previously attempted upload stays closed.
                saved_output["resultAttachment"] = stored;
                saved_output.sort_all_objects();
                AttachmentPayload::Legacy(payload)
            }
        };
        let encoded = serde_json::to_vec(&[saved_output]).map_err(anyhow::Error::from)?;
        let fingerprint = [json!({"resultAttachmentEffectSha256":format!("{:x}", Sha256::digest(encoded))})];
        Ok(AttachmentAttempt { fingerprint, payload })
    }

    async fn dispatch_result_attachment(&self, output: &Value, payload: AttachmentPayload) -> WireResult<Value> {
        let state_dir = self.store.state_dir().to_path_buf();
        let file = tokio::task::spawn_blocking(move || -> Result<VerifiedResultAttachment, _> {
            match payload {
                AttachmentPayload::Snapshot(snapshot) => snapshot.load(&state_dir),
                AttachmentPayload::Legacy(payload) => payload.verify(),
            }
        }).await.map_err(anyhow::Error::from)??;
        self.adapters.send_result_attachment(output, file).await.map_err(Fault::from)
    }

    async fn dispatch_effect(&self, operation: &str, args: &[Value]) -> WireResult<Value> {
        if let ("fetchAfter", [route, cursor, gap, peer @ ..]) = (operation, args)
            && peer.len() <= 1 {
            if !peer.is_empty() && gap.is_null() {
                return self.fetch_history(args, None).await;
            }
            let sequence = safe_integer(gap).filter(|sequence| *sequence > 0)
                .ok_or_else(|| rejected("Invalid history gap sequence"))?;
            let platform = route["platform"].as_str().ok_or_else(|| rejected("Invalid history route"))?;
            let before = self.store.history_fence(sequence, platform)?
                .ok_or_else(|| rejected("History gap is not pending for this platform"))?;
            if matches!(platform, "discord" | "slack") {
                let mut fenced = vec![route.clone(), cursor.clone(), json!(before)];
                fenced.extend_from_slice(peer);
                return self.fetch_history(&fenced, Some(sequence)).await;
            }
            return self.fetch_history(&args[..2], Some(sequence)).await;
        }
        if operation == "fetchAfter" {
            return self.fetch_history(args, None).await;
        }
        match (operation, args) {
            ("send", [output]) => validate_reply(output)?,
            ("setActivity", [message, state]) => {
                if !matches!(state.as_str(), Some("received" | "thinking" | "idle")) {
                    return Err(rejected("Invalid message activity"));
                }
                if !object(message)?
                    .get("messageId")
                    .and_then(Value::as_str)
                    .is_some_and(|id| !id.is_empty())
                {
                    return Err(rejected("Message activity requires a real message ID"));
                }
            }
            ("canCreateThread", [_, tags]) | ("createThread", [_, _, _, tags]) => {
                thread_tags(tags)?
            }
            ("canCreateThread", [_, tags, _]) | ("createThread", [_, _, Value::Null, tags, _]) if !tags.is_null() => {
                thread_tags(tags)?
            }
            ("updateThread", [_, update]) => validate_thread_update(update)?,
            ("discordPurpose", [request]) => {
                ContextRequest::parse(operation, request)
                    .ok_or_else(|| rejected("Invalid Discord purpose request"))?;
                self.store.validate_discord_purpose(request)?;
            }
            ("inspectSlackContext" | "slackPurpose", [request]) => {
                return self.slack_context_effect(operation, request).await;
            }
            _ => {}
        }
        self.adapters.effect(operation, args).await.map_err(Fault::from)
    }

    async fn fetch_history(&self, args: &[Value], sequence: Option<i64>) -> WireResult<Value> {
        let value = self.adapters.effect("fetchAfter", args).await?;
        match value {
            // A live receipt already at the Gateway owns its original
            // ordering, including relative to slash commands without IDs.
            Value::Array(history) => Ok(Value::Array(self.store.ordered_history(&args[0], sequence, history)?)),
            value => Ok(value),
        }
    }
}

struct AttachmentAttempt {
    fingerprint: [Value; 1],
    payload: AttachmentPayload,
}

enum AttachmentPayload {
    Snapshot(Snapshot),
    Legacy(LegacyPayload),
}

/// Slack supports an attributed joined-answer notice, not a native reply to
/// another reply. All these references are exact physical message IDs.
fn validate_reply(output: &Value) -> WireResult<()> {
    let output = object(output)?;
    let destination = object(output.get("route").unwrap_or(&Value::Null))?;
    let platform = destination.get("platform").and_then(Value::as_str);
    if let Some(status) = output.get("status") {
        let Some(enabled) = status.as_bool() else {
            return Err(rejected("Status flag must be a boolean"));
        };
        if enabled && !matches!(platform, Some("discord" | "slack")) {
            return Err(rejected("Status delivery requires a Discord or Slack route"));
        }
    }
    for (field, reply) in ["replyTo", "editOf"].into_iter().filter_map(|key| output.get(key).map(|value| (key, value))) {
        let reply = object(reply)?;
        let source = object(reply.get("route").unwrap_or(&Value::Null))?;
        let valid_reference = reply.get("messageId").and_then(Value::as_str).is_some_and(|id| {
            match platform {
                Some("discord") => !reply.contains_key("joinedAnswerId")
                    && (1..=20).contains(&id.len()) && id.bytes().all(|byte| byte.is_ascii_digit()),
                Some("slack") if !output.contains_key("picker") && !output.contains_key("resultAttachment")
                    && crate::slack::valid_timestamp(id) => match field {
                        "editOf" => output.get("status") == Some(&Value::Bool(true))
                            && !reply.contains_key("joinedAnswerId"),
                        "replyTo" => output.get("text").and_then(Value::as_str) == Some("")
                            && output.get("status") != Some(&Value::Bool(true))
                            && !output.contains_key("editOf")
                            && reply.get("requireExisting") == Some(&Value::Bool(true))
                            && reply.get("joinedAnswerId").and_then(Value::as_str)
                                .is_some_and(|answer| answer != id && crate::slack::valid_timestamp(answer)),
                        _ => false,
                    },
                _ => false,
            }
        });
        if !valid_reference
            || PHYSICAL_ROUTE_FIELDS
                .iter()
                .any(|field| source.get(*field) != destination.get(*field))
        {
            return Err(rejected(
                "Reply or status edit requires a supported real message in the exact destination conversation",
            ));
        }
    }
    Ok(())
}

fn thread_tags(value: &Value) -> WireResult<()> {
    if !value
        .as_array()
        .is_some_and(|tags| tags.iter().all(Value::is_string))
    {
        return Err(rejected("Invalid thread tags"));
    }
    Ok(())
}

fn validate_thread_update(value: &Value) -> WireResult<()> {
    let update = object(value)?;
    if update.is_empty()
        || update
            .keys()
            .any(|key| !matches!(key.as_str(), "title" | "appliedTags" | "archived"))
        || update.get("title").is_some_and(|title| !title.is_string())
        || update
            .get("archived")
            .is_some_and(|archived| !archived.is_boolean())
    {
        return Err(rejected("Invalid thread update"));
    }
    if let Some(tags) = update.get("appliedTags") {
        thread_tags(tags)?;
    }
    Ok(())
}
