use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::adapter::EffectError;
use crate::native_dialog::{Answer, Question, Request, distinct};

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

impl Question<true> {
    pub(super) fn validate_answer(&self, answer: &Answer) -> Result<(), EffectError> {
        let text = answer
            .custom_input
            .as_deref()
            .is_some_and(|text| !text.trim().is_empty());
        if answer.id != self.id
            || !distinct(answer.selected_options.iter())
            || answer
                .selected_options
                .iter()
                .any(|label| !self.options.iter().any(|option| &option.label == label))
            || (!self.multi
                && !matches!(
                    (answer.selected_options.len(), text),
                    (0, true) | (1, false)
                ))
        {
            return Err(EffectError::rejected(
                "Decision response does not match its original question and choices",
            ));
        }
        Ok(())
    }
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

pub(super) fn selection(
    value: &Value,
    options: Vec<&str>,
    multi: bool,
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
        if (numeric.len() > 1 && numeric.starts_with('0'))
            || !numeric.bytes().all(|byte| byte.is_ascii_digit())
        {
            return Err(invalid());
        }
        let index = numeric.parse::<usize>().map_err(|_| invalid())?;
        let label = options.get(index).ok_or_else(invalid)?;
        if labels.iter().any(|chosen| chosen.as_str() == *label) {
            return Err(EffectError::rejected("Duplicate Slack selected options"));
        }
        labels.push((*label).to_owned());
    }
    Ok(labels)
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use super::Dialog;

    #[test]
    fn slack_approval_parser_accepts_null_metadata_but_rejects_null_select_lists() {
        let select = json!({
            "method": "select", "title": "Choose", "options": ["a"],
            "initialIndex": null, "selectionMarker": null,
            "optionDetails": [{"description": null}],
        });
        for request in [
            select.clone(),
            json!({"method": "editor", "title": "Edit", "placeholder": null, "prefill": null}),
            json!({"method": "ask", "questions": [{
                "id": "one", "question": "Choose", "header": null, "recommended": null,
                "options": [{"label": "a", "description": null, "preview": null}],
            }]}),
        ] {
            Dialog::parse(&request).expect("Slack supports explicit null metadata");
        }
        for field in ["optionDetails", "checkedIndices"] {
            let mut invalid = select.clone();
            invalid[field] = Value::Null;
            let error = Dialog::parse(&invalid).err().expect(field);
            assert_eq!(error.certainty, "rejected");
        }
    }

    #[test]
    fn slack_approval_parser_limits_only_descriptions_with_an_original_option() {
        let mut request = json!({
            "method": "select", "title": "Choose", "options": ["a"],
            "optionDetails": [
                {"description": format!("{}a", "😀".repeat(37))},
                {"description": "😀".repeat(38)},
            ],
        });
        Dialog::parse(&request).expect("75 UTF-16 units fit; surplus detail is unused");
        request["optionDetails"][0] = request["optionDetails"][1].clone();
        assert!(Dialog::parse(&request).is_err());
    }
}
