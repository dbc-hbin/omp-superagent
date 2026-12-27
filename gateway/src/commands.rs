use std::borrow::Cow;

pub(crate) struct Command {
    pub name: &'static str,
    pub description: &'static str,
    pub text: Option<&'static str>,
}

pub(crate) static TELEGRAM: &[Command] = include!(concat!(env!("OUT_DIR"), "/messenger_commands.rs"));
pub(crate) static DISCORD: &[Command] = include!(concat!(env!("OUT_DIR"), "/discord_commands.rs"));
pub(crate) static SLACK: &[Command] = include!(concat!(env!("OUT_DIR"), "/slack_commands.rs"));

/// Returns the optional-text flag, or `None` for an unsupported name.
pub(crate) fn accepts_text(catalog: &[Command], name: &str) -> Option<bool> {
    catalog.iter().find(|command| command.name == name).map(|command| command.text.is_some())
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
