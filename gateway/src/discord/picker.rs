use serde_json::{Value, json};

use crate::picker::{ACCEPTED, CANCELLED, Change, EXPIRED, Menu, ModelTarget};

use super::model::{Interaction, Route, read, snowflake};
use super::responses::Callback;
use super::rest::{Rest, no_mentions};
use super::{Effect, State};

pub(super) fn components(menu: &Menu) -> Value {
    let mut rows = Vec::with_capacity(2 + usize::from(menu.target_select.is_some()));
    if let Some(target) = &menu.target_select {
        let mut options = vec![json!({
            "label": "HEAD", "value": ModelTarget::Head, "default": target.selected == Some(ModelTarget::Head),
        })];
        if let Some(label) = &target.lane_label {
            options.push(json!({
                "label": label, "value": ModelTarget::Lane, "default": target.selected == Some(ModelTarget::Lane),
            }));
        }
        rows.push(json!({
            "type": 1,
            "components": [{
                "type": 3, "custom_id": target.control, "options": options,
                "placeholder": "Choose a destination",
            }],
        }));
    }
    if !menu.options.is_empty() {
        let options = menu
            .options
            .iter()
            .map(|item| json!({"label": item.label, "value": item.value}))
            .collect::<Vec<_>>();
        let mut select = json!({"type": 3, "custom_id": menu.select_id, "options": options});
        if menu.select_disabled {
            select["disabled"] = json!(true);
            select["placeholder"] = json!("Choose a destination first");
        }
        rows.push(json!({"type": 1, "components": [select]}));
    }
    let buttons = menu
        .buttons
        .iter()
        .map(|item| json!({"type": 2, "style": 2, "label": item.label, "custom_id": item.control}))
        .collect::<Vec<_>>();
    rows.push(json!({"type": 1, "components": buttons}));
    Value::Array(rows)
}

impl State {
    pub(super) async fn picker_interaction(
        &self,
        interaction: &Interaction,
        callback: &Callback,
        ready: bool,
        fresh: bool,
    ) -> Effect<()> {
        if interaction.kind != 3
            || !ready
            || !snowflake(&interaction.id)
            || interaction.user().is_none_or(|user| user.id != self.config.owner_id || user.bot)
        {
            return self.rest.ephemeral(interaction, EXPIRED).await;
        }
        let value = match (callback.component_type, callback.values.as_slice()) {
            (Some(2), []) => None,
            (Some(3), [value]) => Some(value.as_str()),
            _ => return self.rest.ephemeral(interaction, EXPIRED).await,
        };
        // Verify privacy outside the shared picker lock. The registry must still
        // match the exact card and publication, even on an allowlisted channel.
        let guild = interaction.guild_id.as_deref();
        let Some(channel) = interaction.channel_id() else {
            return self.rest.ephemeral(interaction, EXPIRED).await;
        };
        let board = self.saved_dashboard(guild, channel)?;
        if let Some(route) = &board {
            if !fresh || !Rest::valid_receipt(interaction)
                || interaction.user.as_ref().is_some_and(|user| user.bot || user.id != self.config.owner_id)
                || interaction.message.as_ref().is_none_or(|source| !source.author.bot || !source.belongs(route))
            {
                return self.rest.ephemeral(interaction, EXPIRED).await;
            }
            // A deferred component update acknowledges the click without changing
            // the card. Only a verified registry match may edit @original.
            self.rest.callback(interaction, json!({"type":6})).await?;
            if self.live_dashboard(route).await?.is_none() { return Ok(()); }
        }
        // The next interaction may arrive before the HTTP receipt for either
        // the initial send or a just-displayed page. Check after that receipt.
        let _delivery = self.ctx.pickers.delivery().await;
        if board.is_some() && self.saved_dashboard(guild, channel)? != board {
            return Ok(());
        }
        let change = self.ctx.pickers.choose(&callback.custom_id, value, |route, id| {
            let Ok(route) = read::<Route>(route) else {
                return false;
            };
            let authorized = if route.dashboard_message().is_some() {
                board.as_ref() == Some(&route)
            } else {
                !self.group_route(&route) && self.assert_route(&route).is_ok()
            };
            authorized
                && interaction.guild_id == route.guild_id
                && channel == route.destination()
                && interaction.message.as_ref().is_some_and(|source| {
                    source.id == id
                        && source.belongs(&route)
                        && source.components.iter().flat_map(|row| &row.components).any(|component| {
                            component.custom_id.as_deref() == Some(callback.custom_id.as_str())
                        })
                })
        })?;
        let Some(change) = change else {
            if board.is_some() { return Ok(()); }
            return self.rest.ephemeral(interaction, EXPIRED).await;
        };
        let edit = async |content: &str, controls: Value| {
            let data = json!({"content": content, "components": controls, "allowed_mentions": no_mentions()});
            if board.is_some() {
                self.rest.edit_original(interaction, data).await
            } else {
                self.rest.callback(interaction, json!({"type": 7, "data": data})).await
            }
        };
        match change {
            Change::Show(navigation) => {
                let menu = &navigation.menu;
                let result = edit(&menu.text, components(menu)).await;
                self.ctx.pickers.navigated(&navigation, &result)?;
                result
            }
            Change::Cancel => {
                let text = if board.is_some() { "모델 선택을 취소했습니다." } else { CANCELLED };
                edit(text, json!([])).await
            }
            Change::Select(selection) => {
                self.ctx.admit_picker(&selection).await?;
                let accepted = match selection.target {
                    Some(ModelTarget::Head) | None if board.is_some() => "모델 변경을 요청했습니다.",
                    Some(ModelTarget::Lane) => "Selection accepted. The lane result will appear in this conversation.",
                    Some(ModelTarget::Head) | None => ACCEPTED,
                };
                edit(accepted, json!([])).await
            }
        }
    }
}
