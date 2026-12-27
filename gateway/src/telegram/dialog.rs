use serde::Deserialize;
use serde_json::Value;

use crate::native_dialog::{Dialog, Question, distinct};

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
