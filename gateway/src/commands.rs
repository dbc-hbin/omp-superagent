use std::borrow::Cow;

use serde::Deserialize;
use serde_json::{Value, json};

pub(crate) struct Command {
    pub name: &'static str,
    pub description: &'static str,
    pub text: Option<&'static str>,
}

pub(crate) fn catalog() -> &'static [Command] {
    include!(concat!(env!("OUT_DIR"), "/messenger_commands.rs"))
}

pub(crate) fn discord_catalog() -> &'static [Command] {
    include!(concat!(env!("OUT_DIR"), "/discord_commands.rs"))
}

pub(crate) fn slack_catalog() -> &'static [Command] {
    include!(concat!(env!("OUT_DIR"), "/slack_commands.rs"))
}

/// Returns the optional-text flag, or `None` for an unsupported name.
pub(crate) fn accepts_text(name: &str) -> Option<bool> {
    catalog().iter().find(|command| command.name == name).map(|command| command.text.is_some())
}

pub(crate) fn discord_accepts_text(name: &str) -> Option<bool> {
    discord_catalog().iter().find(|command| command.name == name).map(|command| command.text.is_some())
}

pub(crate) fn slack_accepts_text(name: &str) -> Option<bool> {
    slack_catalog().iter().find(|command| command.name == name).map(|command| command.text.is_some())
}

/// Operator-configured Discord shortcuts. Each invocation expands to the text
/// the owner could have typed, so it receives the same admission as that text.
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DiscordChips {
    pub request_option: ChipOption,
    pub skill_option: ChipOption,
    pub commands: Vec<DiscordChip>,
}

#[derive(Clone, Deserialize)]
pub(crate) struct ChipOption {
    pub name: String,
    pub description: String,
}

#[derive(Clone, Deserialize)]
pub(crate) struct DiscordChip {
    pub name: String,
    pub description: String,
    #[serde(flatten)]
    pub action: ChipAction,
}

#[derive(Clone, Deserialize)]
#[serde(untagged)]
pub(crate) enum ChipAction {
    Prefix { prefix: String },
    Skills { skills: Vec<String> },
}

impl DiscordChips {
    pub(crate) fn find(&self, name: &str) -> Option<&DiscordChip> {
        self.commands.iter().find(|chip| chip.name == name)
    }

    /// Exact registered options: a required skill choice (skill chips only), then the required request.
    pub(crate) fn options(&self, chip: &DiscordChip) -> Value {
        let option = |spec: &ChipOption| json!({
            "type": 3, "name": spec.name, "description": spec.description, "required": true,
        });
        let request = option(&self.request_option);
        match &chip.action {
            ChipAction::Prefix { .. } => json!([request]),
            ChipAction::Skills { skills } => {
                let mut skill = option(&self.skill_option);
                skill["choices"] = skills.iter().map(|skill| json!({"name": skill, "value": skill})).collect();
                json!([skill, request])
            }
        }
    }

    /// `options` holds (name, string value) pairs from a chat-input interaction.
    pub(crate) fn invocation(&self, name: &str, options: &[(&str, &str)]) -> Option<String> {
        let chip = self.find(name)?;
        let value = |wanted: &str| {
            let mut values = options.iter().filter(|(name, _)| *name == wanted).map(|(_, value)| *value);
            values.next().filter(|_| values.next().is_none())
        };
        let request = value(&self.request_option.name).map(str::trim).filter(|text| !text.is_empty())?;
        match &chip.action {
            ChipAction::Prefix { prefix } => (options.len() == 1).then(|| format!("{prefix}{request}")),
            ChipAction::Skills { skills } => {
                let skill = value(&self.skill_option.name).filter(|skill| skills.iter().any(|known| known == skill))?;
                (options.len() == 2).then(|| format!("/{skill} {request}"))
            }
        }
    }
}

pub(crate) fn fresh_repair(sent_ms: i64) -> bool {
    crate::store::now().is_ok_and(|observed| crate::group::fresh(sent_ms, observed))
}

/// Apply only after checking transport provenance. The written verb must be
/// at offset zero; normalize one separator, never the owner-provided body.
pub(crate) fn repair_text<'a>(text: &'a str, verb: &str) -> Option<Cow<'a, str>> {
    let rest = text.strip_prefix(verb)?;
    if rest.is_empty() {
        return Some(Cow::Borrowed("/repair"));
    }
    let separator = rest.chars().next()?;
    let body = &rest[separator.len_utf8()..];
    if !crate::store::js_trim(&rest[..separator.len_utf8()]).is_empty()
        || crate::store::js_trim(body).is_empty()
    {
        return None;
    }
    Some(if verb == "/repair" && separator == ' ' {
        Cow::Borrowed(text)
    } else {
        Cow::Owned(format!("/repair {body}"))
    })
}

pub(crate) fn repair_invocation(body: &str) -> String {
    if crate::store::js_trim(body).is_empty() {
        "/repair".into()
    } else {
        format!("/repair {body}")
    }
}

/// Only these directives consume the adapters' original-body prefix evidence.
pub(crate) fn needs_written_prefix(text: &str) -> bool {
    text.contains("worker-current:")
        || text.contains("worker-path:")
        || text.as_bytes().windows(b"attach:".len()).any(|part| part.eq_ignore_ascii_case(b"attach:"))
}
