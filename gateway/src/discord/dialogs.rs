use serde_json::Value;

use crate::native_dialog::{Dialog, distinct};

use super::model::utf16;
use super::rest::FILE_LIMIT;

pub(super) const PAGE: usize = 25;
pub(super) const MENU_TEXT: usize = 100;

pub(super) fn parse(request: &Value) -> Result<Dialog, &'static str> {
    if request["secret"] == true {
        return Err(
            "Secret input cannot safely be collected through a messenger; use the local OMP interface.",
        );
    }
    if request.to_string().len() > FILE_LIMIT - 64 * 1024 {
        return Err(
            "Dialog content exceeds the safe Discord attachment limit; use the local OMP interface.",
        );
    }
    let dialog = serde_json::from_value(request.clone())
        .map_err(|_| "Malformed or unsupported native dialog; use the local OMP interface.")?;
    match &dialog {
        Dialog::Input(input) | Dialog::Editor(input)
            if input.title.is_empty()
                || utf16(&input.title) > 45
                || input
                    .placeholder
                    .as_ref()
                    .is_some_and(|text| utf16(text) > 100)
                || input
                    .prefill
                    .as_ref()
                    .is_some_and(|text| utf16(text) > 4_000) =>
        {
            return Err("Input content cannot fit a Discord modal; use the local OMP interface.");
        }
        Dialog::Select(select) if !select.valid() => {
            return Err(
                "Invalid native select options or marker state; use the local OMP interface.",
            );
        }
        Dialog::Ask { questions } => {
            if questions.is_empty() || !distinct(questions.iter().map(|question| &question.id)) {
                return Err("Invalid native ask question identity; use the local OMP interface.");
            }
            if questions.iter().any(|question| {
                question.options.len() > PAGE
                    || !question.valid_choices()
                    || question.options.iter().any(|option| {
                        utf16(&option.label) > MENU_TEXT
                            || option
                                .description
                                .as_ref()
                                .is_some_and(|text| utf16(text) > MENU_TEXT)
                    })
            }) {
                return Err(
                    "Ask choices cannot fit a Discord select menu; use the local OMP interface.",
                );
            }
        }
        Dialog::Confirm { .. } | Dialog::Input(_) | Dialog::Editor(_) | Dialog::Select(_) => (),
    }
    Ok(dialog)
}
