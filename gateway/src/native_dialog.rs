use std::{collections::HashSet, hash::Hash};

use serde::{Deserialize, Deserializer, Serialize};

pub(crate) fn present<'de, D: Deserializer<'de>, T: Deserialize<'de>>(
    deserializer: D,
) -> Result<Option<T>, D::Error> {
    T::deserialize(deserializer).map(Some)
}

// Slack accepts explicit null on optional metadata that Discord and Telegram
// require to be typed when present.
fn optional_field<'de, D: Deserializer<'de>, T: Deserialize<'de>, const SLACK: bool>(
    deserializer: D,
) -> Result<Option<T>, D::Error> {
    if SLACK {
        Option::deserialize(deserializer)
    } else {
        present(deserializer)
    }
}

// checkedIndices has the opposite null policy: Slack requires an array when present.
fn checked_indices_field<'de, D: Deserializer<'de>, const SLACK: bool>(
    deserializer: D,
) -> Result<Option<Vec<usize>>, D::Error> {
    if SLACK {
        present(deserializer)
    } else {
        Option::deserialize(deserializer)
    }
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Marker {
    Radio,
    Checkbox,
}

pub(crate) type Dialog = Request<false>;

#[derive(Clone, Deserialize)]
#[serde(tag = "method", rename_all = "lowercase")]
pub(crate) enum Request<const SLACK: bool> {
    Confirm { title: String, message: String },
    Input(TextQuestion<SLACK>),
    Editor(TextQuestion<SLACK>),
    Select(Select<SLACK>),
    Ask { questions: Vec<Question<SLACK>> },
}

#[derive(Clone, Deserialize)]
pub(crate) struct TextQuestion<const SLACK: bool> {
    pub(crate) title: String,
    #[serde(default, deserialize_with = "optional_field::<_, _, SLACK>")]
    pub(crate) placeholder: Option<String>,
    #[serde(default, deserialize_with = "optional_field::<_, _, SLACK>")]
    pub(crate) prefill: Option<String>,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Select<const SLACK: bool = false> {
    pub(crate) title: String,
    pub(crate) options: Vec<String>,
    #[serde(default)]
    option_details: Vec<Detail<SLACK>>,
    #[serde(default, deserialize_with = "optional_field::<_, _, SLACK>")]
    pub(crate) selection_marker: Option<Marker>,
    #[serde(default, deserialize_with = "checked_indices_field::<_, SLACK>")]
    pub(crate) checked_indices: Option<Vec<usize>>,
    markable_count: Option<usize>,
    #[serde(default, deserialize_with = "optional_field::<_, _, SLACK>")]
    pub(crate) initial_index: Option<usize>,
}

#[derive(Clone, Deserialize)]
struct Detail<const SLACK: bool> {
    #[serde(default, deserialize_with = "optional_field::<_, _, SLACK>")]
    description: Option<String>,
}

impl<const SLACK: bool> Select<SLACK> {
    pub(crate) const fn markable_count(&self) -> usize {
        match self.markable_count {
            Some(count) => count,
            None if self.selection_marker.is_some() => self.options.len(),
            None => 0,
        }
    }

    pub(crate) fn checked_indices(&self) -> &[usize] {
        self.checked_indices.as_deref().unwrap_or_default()
    }

    pub(crate) fn detail(&self, index: usize) -> Option<&str> {
        self.option_details.get(index)?.description.as_deref()
    }

    pub(crate) fn valid(&self) -> bool {
        let markable = self.markable_count();
        let checked = self.checked_indices();
        !self.options.is_empty()
            && valid_labels(self.options.iter().map(String::as_str))
            && markable <= self.options.len()
            && checked.iter().all(|&index| index < markable)
            && distinct(checked.iter())
            && self.initial_index.is_none_or(|index| index < self.options.len())
    }
}

#[derive(Clone, Deserialize)]
pub(crate) struct Question<const SLACK: bool = false> {
    pub(crate) id: String,
    pub(crate) question: String,
    #[serde(default, deserialize_with = "optional_field::<_, _, SLACK>")]
    pub(crate) header: Option<String>,
    pub(crate) options: Vec<Choice<SLACK>>,
    #[serde(default)]
    pub(crate) multi: bool,
    #[serde(default, deserialize_with = "optional_field::<_, _, SLACK>")]
    pub(crate) recommended: Option<usize>,
}

#[derive(Clone, Deserialize)]
pub(crate) struct Choice<const SLACK: bool> {
    pub(crate) label: String,
    #[serde(default, deserialize_with = "optional_field::<_, _, SLACK>")]
    pub(crate) description: Option<String>,
    #[serde(default, deserialize_with = "optional_field::<_, _, SLACK>")]
    pub(crate) preview: Option<String>,
}

impl<const SLACK: bool> Question<SLACK> {
    pub(crate) fn valid_choices(&self) -> bool {
        self.recommended.is_none_or(|index| index < self.options.len())
            && valid_labels(self.options.iter().map(|option| option.label.as_str()))
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Answer {
    pub(crate) id: String,
    pub(crate) selected_options: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) custom_input: Option<String>,
}

pub(crate) fn distinct<T: Eq + Hash>(mut values: impl Iterator<Item = T>) -> bool {
    let mut seen = HashSet::new();
    values.all(|value| seen.insert(value))
}

fn valid_labels<'a>(mut labels: impl Iterator<Item = &'a str>) -> bool {
    let mut seen = HashSet::new();
    labels.all(|label| !label.is_empty() && seen.insert(label))
}

#[cfg(test)]
mod tests {
    use serde_json::{from_value, json};

    use super::{Dialog, Marker};

    #[test]
    fn strict_select_preserves_details_and_rejects_null_optional_fields() {
        let wire = json!({
            "method": "select", "title": "Select an approach", "options": ["a", "b"],
            "selectionMarker": "checkbox", "checkedIndices": [0],
            "optionDetails": [{"description": "First option"}, {}]
        });
        let Dialog::Select(select) = from_value(wire.clone()).expect("valid native selection")
        else {
            panic!("native select decoded as a different dialog");
        };
        assert!(select.valid());
        assert!(matches!(select.selection_marker, Some(Marker::Checkbox)));
        assert_eq!(select.markable_count(), 2);
        assert_eq!(select.detail(0), Some("First option"));
        assert_eq!(select.detail(1), None);
        for field in ["optionDetails", "selectionMarker", "initialIndex"] {
            let mut invalid = wire.clone();
            invalid[field] = serde_json::Value::Null;
            assert!(
                from_value::<Dialog>(invalid).is_err(),
                "{field} accepts null"
            );
        }
    }

    #[test]
    fn strict_ask_omits_multi_for_single_choice_but_rejects_null() {
        let mut wire = json!({
            "method": "ask", "questions": [{"id": "one", "question": "Choose", "options": [{"label": "a"}]}]
        });
        let Dialog::Ask { questions } = from_value(wire.clone()).expect("valid native question")
        else {
            panic!("native ask decoded as a different dialog");
        };
        assert!(!questions[0].multi);
        wire["questions"][0]["multi"] = serde_json::Value::Null;
        assert!(from_value::<Dialog>(wire).is_err());
    }
}
