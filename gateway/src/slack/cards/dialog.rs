use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::adapter::EffectError;
use crate::native_dialog::{Answer, Request, distinct};

use super::super::wire::js_len;

pub(super) type Dialog = Request<true>;

#[derive(Serialize)]
#[serde(untagged)]
pub(super) enum Response {
    Confirmed { confirmed: bool },
    Cancelled { cancelled: bool },
    Value { value: String },
    Answers { answers: Vec<Answer> },
}

impl Response {
    pub(super) const CANCELLED: Self = Self::Cancelled { cancelled: true };
}

impl Dialog {
    pub(super) fn parse(request: &Value) -> Result<Self, EffectError> {
        let unsupported = || {
            EffectError::rejected(
                "Slack cannot represent this native dialog; use the local OMP interface",
            )
        };
        if request["secret"] == true || request.to_string().len() > 100 * 1024 {
            return Err(unsupported());
        }
        let dialog = Self::deserialize(request).map_err(|_| unsupported())?;
        let valid = match &dialog {
            Self::Confirm { .. } => true,
            Self::Select(select) => {
                select.options.len() <= 100
                    && select.options.iter().enumerate().all(|(index, label)| {
                        js_len(label) <= 75 && native_label(select.detail(index))
                    })
                    && select.valid()
            }
            Self::Input(editor) | Self::Editor(editor) => {
                editor
                    .placeholder
                    .as_ref()
                    .is_none_or(|text| js_len(text) <= 150)
                    && editor
                        .prefill
                        .as_ref()
                        .is_none_or(|text| js_len(text) <= 3_000)
            }
            Self::Ask { questions } => {
                !questions.is_empty()
                    && distinct(questions.iter().map(|q| &q.id))
                    && questions.iter().all(|question| {
                        question.options.len() <= 100
                            && question.options.iter().all(|choice| {
                                js_len(&choice.label) <= 75
                                    && native_label(choice.description.as_deref())
                            })
                            && question.valid_choices()
                    })
            }
        };
        if valid {
            Ok(dialog)
        } else {
            Err(unsupported())
        }
    }
}

fn native_label(value: Option<&str>) -> bool {
    value.is_none_or(|label| js_len(label) <= 75)
}

pub(super) fn modal_input(view: &Value) -> Result<String, EffectError> {
    let input = &view["state"]["values"]["response"]["value"];
    if input["type"] == "plain_text_input" {
        match input.get("value") {
            Some(Value::Null) => return Ok(String::new()),
            Some(Value::String(value)) if js_len(value) <= 3_000 => return Ok(value.clone()),
            _ => {}
        }
    }
    Err(EffectError::rejected("Malformed Slack modal input"))
}

pub(super) fn selection<'a>(
    value: &Value,
    multi: bool,
    option_label: impl Fn(usize) -> Option<&'a String>,
) -> Result<Vec<String>, EffectError> {
    let invalid = || EffectError::rejected("Invalid Slack selection");
    let selected = if multi {
        value["selected_options"]
            .as_array()
            .ok_or_else(invalid)?
            .as_slice()
    } else {
        match value.get("selected_option") {
            Some(Value::Null) => &[],
            Some(value) => std::slice::from_ref(value),
            None => return Err(invalid()),
        }
    };
    let mut labels = Vec::<String>::new();
    for option in selected {
        let numeric = option["value"].as_str().ok_or_else(invalid)?;
        if numeric != "0" && numeric.starts_with(['+', '0']) {
            return Err(invalid());
        }
        let index = numeric.parse::<usize>().map_err(|_| invalid())?;
        let label = option_label(index).ok_or_else(invalid)?;
        if labels.contains(label) {
            return Err(EffectError::rejected("Duplicate Slack selected options"));
        }
        labels.push(label.clone());
    }
    Ok(labels)
}
