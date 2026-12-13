use serde_json::json;

use super::{Change, Picker, Pickers, ledger_error, time};
use crate::adapter::EffectError;

#[test]
fn navigation_rejection_preserves_the_visible_controls() -> Result<(), EffectError> {
    let pickers = Pickers::default();
    let spec: Picker = serde_json::from_value(json!({
        "kind":"model", "expiresAt":time()? + 60_000,
        "groups":[{"label":"local","options":["local/model"]}]
    })).map_err(|_| ledger_error())?;
    let opening = pickers.open("output", json!("fixture-route"), "Status", &spec)?
        .ok_or_else(ledger_error)?;
    let provider = opening.menu.options[0].control.clone();
    pickers.posted(opening, "card".to_owned())?;
    let linked = |route: &serde_json::Value, id: &str| route == "fixture-route" && id == "card";
    let Some(Change::Show(first)) = pickers.choose(&provider, None, linked)? else {
        panic!("provider should offer a model page");
    };
    pickers.navigated(&first, &Err(EffectError::rejected("platform refused the edit")))?;
    let Some(Change::Show(second)) = pickers.choose(&provider, None, linked)? else {
        panic!("the old provider control is still visible");
    };
    pickers.navigated(&second, &Ok(()))?;
    assert!(pickers.choose(&provider, None, linked)?.is_none());
    assert!(matches!(pickers.choose(&second.menu.options[0].control, None, linked)?, Some(Change::Select(_))));
    Ok(())
}

#[test]
fn unconfirmed_model_admission_cannot_switch_the_frozen_target() -> Result<(), EffectError> {
    let pickers = Pickers::default();
    let route = json!({"platform":"discord"});
    let spec: Picker = serde_json::from_value(json!({
        "kind":"model", "expiresAt":time()? + 60_000,
        "current":"local/model", "currentProvider":"local",
        "modelTargets":{"lane":{"id":"lane-browser","generation":3,"sessionId":null}},
        "groups":[{"label":"local","options":["local/model"]}]
    })).map_err(|_| ledger_error())?;
    let opening = pickers.open("output", route.clone(), "Status", &spec)?.ok_or_else(ledger_error)?;
    let target = opening.menu.target_select.as_ref().ok_or_else(ledger_error)?.control.clone();
    pickers.posted(opening, "card".to_owned())?;
    let choose = |control: &str, value: &str| {
        pickers.choose(control, Some(value), |original, id| original == &route && id == "card")
    };
    let Some(Change::Show(provider)) = choose(&target, "lane")? else {
        panic!("choosing lane should only display the next revision");
    };
    pickers.navigated(&provider, &Ok(()))?;
    assert_eq!(provider.menu.options[0].label, "local", "unknown lane model must not mark HEAD");
    let Some(Change::Show(models)) = choose(&provider.menu.select_id, "0")? else {
        panic!("a provider choice should not admit a model change");
    };
    pickers.navigated(&models, &Ok(()))?;
    assert_eq!(models.menu.options[0].label, "local/model", "HEAD is not the lane's current model");
    let Some(Change::Select(frozen)) = choose(&models.menu.select_id, "0")? else {
        panic!("a current model choice with a selected target must be ready for admission");
    };
    assert_eq!(frozen.event["input"]["pickerSelection"]["target"], "lane");
    let target = &models.menu.target_select.as_ref().ok_or_else(ledger_error)?.control;
    assert!(choose(target, "head")?.is_none());
    let Some(Change::Select(replay)) = choose(&models.menu.select_id, "0")? else {
        panic!("the exact selection can reconcile after an unconfirmed write");
    };
    assert_eq!(replay.event, frozen.event);
    Ok(())
}

fn button<'a>(menu: &'a super::Menu, label: &str) -> &'a str {
    &menu
        .buttons
        .iter()
        .find(|item| item.label == label)
        .unwrap_or_else(|| panic!("missing {label} button"))
        .control
}

#[test]
fn confirm_pickers_reconcile_only_the_frozen_confirmation_after_expiry() -> Result<(), EffectError> {
    for (kind, options) in [
        ("usage-reset", &["Account 4", "Account 7"][..]),
        ("fast", &["off", "on", "ultra"][..]),
    ] {
        let pickers = Pickers::default();
        let spec: Picker = serde_json::from_value(json!({
            "kind": kind, "expiresAt": time()? + 60_000,
            "groups": [{"label": "Choose an option", "options": options}]
        }))
        .map_err(|_| ledger_error())?;
        let opening = pickers
            .open("output", json!("fixture-route"), "Status", &spec)?
            .ok_or_else(ledger_error)?;
        let choice = opening.menu.options[1].control.clone();
        pickers.posted(opening, "card".to_owned())?;
        let choose = |control: &str| {
            pickers.choose(control, None, |route, id| route == "fixture-route" && id == "card")
        };
        let Some(Change::Show(review)) = choose(&choice)? else {
            panic!("{kind}: choosing an option must only start a card edit");
        };
        pickers.navigated(&review, &Ok(()))?;
        let confirm = button(&review.menu, "Confirm");
        let Some(Change::Select(frozen)) = choose(confirm)? else {
            panic!("{kind}: confirmation must be ready for durable admission");
        };
        assert_eq!(frozen.event["input"]["pickerSelection"], json!({
            "outputId":"output","cardId":"card","group":0,"option":1,"confirmed":true
        }));
        pickers.cards.lock().unwrap().get_mut(&frozen.token).unwrap().entry.picker.expires_at = time()? - 1;
        assert!(choose(button(&review.menu, "Cancel"))?.is_none());
        assert!(choose(button(&review.menu, "Back"))?.is_none());
        let Some(Change::Select(replay)) = choose(confirm)? else {
            panic!("{kind}: only the exact frozen confirmation can reconcile on retry");
        };
        assert_eq!(replay.event, frozen.event);
        pickers.admitted(&replay)?;
        assert!(choose(confirm)?.is_none());
    }
    Ok(())
}
