use serde_json::{Value, json};
use tokio::time::{Instant, timeout_at};
use twilight_http::request::Method;

use super::{Output, OUTPUT_SEND_BUDGET, nonce};
use crate::discord::{
    Effect, EffectError, State,
    model::{RemoteMessage, read, snowflake},
    picker::components as picker_components,
    rest::broken,
};

/// More parts than this are sent as one text attachment instead.
const MESSAGE_PARTS: usize = 5;

impl Output {
    fn dashboard_control(&self, raw: &Value) -> bool {
        if self.edit_of.is_some() || self.status || self.reply_to.is_some()
            || self.answer_model.is_some() || self.lane_model.is_some() || raw.get("resultAttachment").is_some()
        { return false; }
        let Some((source, outcome)) = self.id.rsplit_once(':') else { return false };
        match outcome {
            "head-control" if raw.get("sourceId").is_none_or(|id| id == source) => {}
            "engine-uncertain" | "interrupted" | "resolved"
                if self.picker.is_none() && raw["sourceId"] == source => {}
            _ => return false,
        }
        let origin = if let Some(card) = source.strip_prefix("picker:") {
            if self.picker.is_some() { return false; }
            let Some(origin) = card.strip_suffix(":head-control") else { return false };
            origin
        } else {
            if self.picker.is_some() && (!matches!(raw["picker"]["kind"].as_str(), Some("model" | "effort"))
                || !raw["picker"]["modelTargets"]["lane"].is_null())
            { return false; }
            source
        };
        origin.strip_prefix(&format!("discord:{}:interaction:", self.route.account_id)).is_some_and(snowflake)
    }
}

impl State {
    pub(in crate::discord) async fn send(&self, raw: &Value) -> Effect<String> {
        let output = &read::<Output>(raw)?;
        let deadline = Instant::now() + OUTPUT_SEND_BUDGET;
        let board = output.route.dashboard_message();
        if board.is_some() {
            if !output.dashboard_control(raw) {
                return Err(EffectError::rejected("Invalid Discord dashboard control output"));
            }
        } else if let Some(target) = &output.edit_of {
            return self.edit_status(output, target, deadline).await;
        } else if output.picker.is_some() {
            self.assert_route(&output.route)?;
        }
        if output.status && output.picker.is_some() {
            return Err(EffectError::rejected(
                "Discord status requires a plain message",
            ));
        }
        output.validate_reply()?;
        let label = output.model_label()?;
        let not_started =
            || EffectError::rejected("Discord output deadline expired before sending");
        let (channel, reply_board, _publication) = if board.is_some() {
            let Some((channel, message, guard)) = timeout_at(deadline, self.live_dashboard(&output.route))
                .await.map_err(|_| not_started())?? else {
                return Err(EffectError::rejected("Discord dashboard is no longer current or private"));
            };
            (channel, Some(message["id"].clone()), Some(guard))
        } else {
            (timeout_at(deadline, self.work_output_destination(&output.route)).await.map_err(|_| not_started())??, None, None)
        };
        let first_nonce = nonce(&output.id, &output.route, 0);
        let _delivery = match &output.picker {
            Some(_) => Some(self.ctx.pickers.delivery().await),
            None => None,
        };
        let opening = match &output.picker {
            Some(spec) => self.ctx.pickers.open(&output.id, json!(output.route), &output.text, spec)?,
            None => None,
        };
        let payloads = match &opening {
            Some(card) => vec![self.control_payload(
                &output.route, &card.menu.text, &first_nonce, picker_components(&card.menu), deadline,
            ).await?],
            None => self.output_payloads(
                &output.route, &output.text, &first_nonce,
                if output.status { 1 } else { MESSAGE_PARTS }, &label, deadline,
            ).await?,
        };
        let mut sent_ids = Vec::with_capacity(payloads.len());
        for (part, mut payload) in payloads.into_iter().enumerate() {
            payload.create(&nonce(&output.id, &output.route, part));
            if let Some(id) = &reply_board {
                let route = &output.route;
                if self.saved_dashboard(route.guild_id.as_deref(), &route.channel_id)?.as_ref() != Some(route) {
                    return Err(if sent_ids.is_empty() {
                        EffectError::rejected("Discord dashboard changed before delivery")
                    } else {
                        broken("Discord dashboard changed after partial delivery")
                    });
                }
                payload.body["message_reference"] = json!({"message_id":id,"fail_if_not_exists":true});
            } else if part == 0 && let Some(reply) = &output.reply_to {
                payload.body["message_reference"] =
                    json!({"message_id": reply.message_id, "fail_if_not_exists": reply.require_existing});
            }
            let request = payload.apply(
                self.rest
                    .request(Method::Post, &format!("channels/{}/messages", channel.id)),
            );
            if Instant::now() >= deadline {
                return Err(if !sent_ids.is_empty() {
                    broken("Discord output deadline expired after partial delivery")
                } else {
                    not_started()
                });
            }
            let sent = match self.rest.response_before::<RemoteMessage>(request, deadline).await {
                Ok(sent)
                    if sent.belongs(&output.route)
                        && snowflake(&sent.id)
                        && !sent_ids.contains(&sent.id) =>
                {
                    sent
                }
                Ok(_) => {
                    return Err(broken(
                        "Discord message receipt identity could not be verified",
                    ));
                }
                // Earlier parts are already visible: never report a definite
                // rejection that would invite sending the whole output again.
                Err(_) if !sent_ids.is_empty() => {
                    return Err(broken("Discord delivered only part of a split message"));
                }
                Err(error) => return Err(error),
            };
            if let Some(card) = &opening {
                let controls = sent.components.iter().flat_map(|row| &row.components)
                    .filter_map(|component| component.custom_id.as_deref());
                let expected = card.menu.target_select.iter().map(|select| select.control.as_str())
                    .chain(std::iter::once(card.menu.select_id.as_str()))
                    .chain(card.menu.buttons.iter().map(|item| item.control.as_str()));
                if !controls.eq(expected) {
                    // Discord can return an older message for an enforced nonce.
                    // Do not register controls that were not actually posted.
                    return Err(broken("Discord picker send did not confirm these controls"));
                }
            }
            sent_ids.push(sent.id);
        }
        let mut sent_ids = sent_ids.into_iter();
        let first = sent_ids
            .next()
            .ok_or_else(|| broken("Discord message was not sent"))?;
        if let Some(card) = opening {
            self.ctx.pickers.posted(card, first.clone())?;
        }
        // Later receipts only identify an output after the entire split is verified.
        if !sent_ids.as_slice().is_empty() {
            let entries = sent_ids.map(|id| (format!("discord:output-part:{id}"), output.id.as_str()));
            self.ctx
                .insert_meta_if_absent(entries)
                .map_err(|_| broken("Discord output part receipts could not be saved"))?;
        }
        Ok(first)
    }
}
