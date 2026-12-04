use serde::Deserialize;
use serde_json::Value;

use crate::native_dialog::{Answer, Dialog, Question, distinct};
use crate::store::js_trim;

pub(super) fn matches_answer(question: &Question, answer: &Answer) -> bool {
    let has_custom = answer
        .custom_input
        .as_deref()
        .is_some_and(|value| !js_trim(value).is_empty());
    question.id == answer.id
        && distinct(answer.selected_options.iter().map(String::as_str))
        && answer
            .selected_options
            .iter()
            .all(|label| question.options.iter().any(|choice| &choice.label == label))
        && (question.multi
            || matches!(
                (answer.selected_options.len(), has_custom),
                (1, false) | (0, true)
            ))
}

pub(super) fn parse(request: &Value) -> Option<Dialog> {
    if request.get("secret").and_then(Value::as_bool) == Some(true) {
        return None;
    }
    let dialog = Dialog::deserialize(request).ok()?;
    let supported = match &dialog {
        Dialog::Select(select) => select.valid(),
        Dialog::Ask { questions } => {
            !questions.is_empty()
                && distinct(questions.iter().map(|question| question.id.as_str()))
                && questions.iter().all(Question::valid_choices)
        }
        Dialog::Confirm { .. } | Dialog::Input(_) | Dialog::Editor(_) => true,
    };
    supported.then_some(dialog)
}
