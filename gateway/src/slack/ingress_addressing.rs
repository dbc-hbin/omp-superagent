use std::borrow::Cow;

use serde_json::Value;

use super::commands::bare_workspace_path;

pub(super) fn mentions_bot(source: &Value, text: &str, bot: &str) -> bool {
    let mut rich = rich_text_blocks(source).peekable();
    if rich.peek().is_some() {
        return rich.any(|block| elements(block).any(|block| match block["type"].as_str() {
            Some("rich_text_section") => section_mentions_bot(block, bot),
            Some("rich_text_list") => {
                elements(block).any(|section| section_mentions_bot(section, bot))
            }
            // A quote or preformatted block is evidence, not an address.
            _ => false,
        }));
    }
    has_no_blocks(source) && mrkdwn_mentions_bot(text, bot)
}

fn has_no_blocks(source: &Value) -> bool {
    source["blocks"].is_null() || source["blocks"].as_array().is_some_and(Vec::is_empty)
}

pub(super) struct RoutingText<'a> {
    pub(super) text: Cow<'a, str>,
    pub(super) verified_body: bool,
}

/// Project a verified leading address away, without supplying written command authority.
/// Workspace views stay encoded; their header proof alone does not attest the task body.
pub(super) fn routing_text<'a>(source: &Value, text: &'a str, bot: &str) -> Option<RoutingText<'a>> {
    let suffix = text.strip_prefix("<@")?.strip_prefix(bot)?.strip_prefix('>')?;
    let view = suffix.trim_start_matches([' ', '\t', '\r', '\n']);
    let separator_len = suffix.len() - view.len();
    if separator_len == 0 || view.is_empty() {
        return None;
    }
    let workspace = starts_workspace_header(view);
    let rich = if has_no_blocks(source) {
        None
    } else {
        Some(leading_rich_section(source, bot)?)
    };
    if workspace {
        let mut verified_body = view.split_once('\n').is_none_or(|(_, body)| {
            body.trim_matches(routing_whitespace).is_empty() || plain_start(body)
        });
        if let Some((runs, only_section)) = rich {
            let decoded = unescape_mrkdwn(suffix);
            let header = decoded[separator_len..].split_inclusive('\n').next()?;
            let expected = &decoded[..separator_len + header.len()];
            let allow_body = header.ends_with('\n');
            if (!allow_body && !only_section) || !matches_plain_runs(runs.iter(), expected, allow_body) {
                return None;
            }
            verified_body = verified_body && only_section && matches_inline_runs(runs, &decoded);
        }
        return Some(RoutingText { text: Cow::Borrowed(view), verified_body });
    }

    if !plain_start(suffix) {
        return None;
    }
    // Slack raw mrkdwn escapes these characters; rich runs hold the literal bytes.
    let decoded = unescape_mrkdwn(suffix);
    if rich.is_some_and(|(runs, only_section)| !only_section || !matches_inline_runs(runs, &decoded)) {
        return None;
    }
    let text = match decoded {
        Cow::Borrowed(_) => Cow::Borrowed(view),
        Cow::Owned(mut prose) => {
            // Entity decoding never changes the leading ASCII separator.
            prose.replace_range(..separator_len, "");
            Cow::Owned(prose)
        }
    };
    Some(RoutingText { text, verified_body: true })
}

/// Attest the entire unaddressed original, not a text fallback from a rich block.
pub(super) fn verifies_unaddressed_body(source: &Value, text: &str, written_choice: bool) -> bool {
    let Some(leading) = unprotected_start(text) else { return false };
    let plain_only = if written_choice || bare_workspace_path(leading) {
        true
    } else if let Some(header) = workspace_placement(leading) {
        // A header-only reply supplies path data. A header followed by a task
        // must not conceal an indented example, quote, or command in that task.
        match header.split_once('\n') {
            None => true,
            Some((_, body)) if body.trim_matches(routing_whitespace).is_empty() => true,
            Some((_, body)) if unprotected_start(body).is_some_and(|body| {
                plain_prefix(body) || body.starts_with('/')
                    && body.as_bytes().get(1).is_some_and(u8::is_ascii_alphabetic)
            }) => false,
            Some(_) => return false,
        }
    } else {
        if !plain_prefix(leading) {
            return false;
        }
        false
    };
    has_no_blocks(source) || first_rich_section(source).is_some_and(|(runs, only_section)| {
        if !only_section {
            return false;
        }
        let decoded = unescape_mrkdwn(text);
        if plain_only {
            matches_plain_runs(runs.iter(), &decoded, false)
        } else {
            matches_inline_runs(runs, &decoded)
        }
    })
}

/// Count only the leading UTF-16 units corroborated by ordinary unstyled text runs.
/// Rich links, quotes and shared content cannot substitute for the written body.
pub(super) fn written_prefix(source: &Value, text: &str) -> Option<usize> {
    written_prefix_evidence(source, text).map(|(prefix, _)| prefix)
}

pub(super) fn verifies_written_body(source: &Value, text: &str) -> bool {
    written_prefix_evidence(source, text).is_some_and(|(_, complete)| complete)
}

fn written_prefix_evidence(source: &Value, text: &str) -> Option<(usize, bool)> {
    unprotected_start(text)?;
    // An unescaped angle token is mrkdwn (for example a link or mention), not
    // a literal path character. Entity-escaped angle characters remain data.
    let literal = text.split(['<', '`']).next()?;
    let decoded = unescape_mrkdwn(literal);
    let untruncated = literal.len() == text.len();
    if has_no_blocks(source) {
        return Some((decoded.encode_utf16().count(), untruncated));
    }
    let (sections, only_block) = first_rich_block(source)?;
    let mut remaining = decoded.as_ref();
    let mut exact = only_block && untruncated;
    // A section boundary supplies no bytes: even a newline must match a run.
    'sections: for section in sections {
        let Some(runs) = section["elements"].as_array()
            .filter(|_| section["type"] == "rich_text_section" && unstyled(section))
        else {
            exact = false;
            break;
        };
        for run in runs {
            let plain = run["text"].as_str().filter(|_| run["type"] == "text" && unstyled(run));
            if let Some(rest) = plain.and_then(|plain| remaining.strip_prefix(plain)) {
                remaining = rest;
                continue;
            }
            if !untruncated && plain.is_some_and(|plain| plain.starts_with(remaining)) {
                remaining = "";
            }
            exact = false;
            break 'sections;
        }
    }
    if exact && remaining.is_empty() {
        return Some((decoded.encode_utf16().count(), true));
    }
    // A raw fallback cannot turn a partial line into an entire directive.
    let matched = decoded.get(..decoded.len() - remaining.len())?;
    Some((matched.rsplit_once('\n').map_or(0, |(prefix, _)| prefix.encode_utf16().count() + 1), false))
}

fn starts_workspace_header(text: &str) -> bool {
    text.get(..4).is_some_and(|head| head.eq_ignore_ascii_case("cwd:"))
}

pub(super) fn workspace_placement(text: &str) -> Option<&str> {
    let header = text.strip_prefix("!new")
        .and_then(|rest| rest.starts_with(routing_whitespace).then(|| rest.trim_start_matches(routing_whitespace)))
        .unwrap_or(text);
    starts_workspace_header(header).then_some(header)
}

fn plain_start(text: &str) -> bool {
    unprotected_start(text).is_some_and(plain_prefix)
}

/// A leading selector must not hide a quoted task or turn a command into prose.
pub(super) fn plain_prose(text: &str) -> bool {
    text.split(['\r', '\n', '\u{2028}', '\u{2029}'])
        .all(|line| line.trim_matches(routing_whitespace).is_empty() || plain_start(line))
}

fn plain_prefix(leading: &str) -> bool {
    !leading.starts_with(['/', '!', '<', '`', '"', '\'', '“', '‘', '*', '_', '~'])
}

fn routing_whitespace(ch: char) -> bool {
    ch.is_whitespace() || ch == '\u{feff}'
}

fn unprotected_start(text: &str) -> Option<&str> {
    let leading = text.trim_start_matches(routing_whitespace);
    let whitespace = &text[..text.len() - leading.len()];
    let indent = whitespace.rsplit(['\r', '\n', '\u{2028}', '\u{2029}']).next().unwrap_or_default();
    // Removing the address or header must not reveal a command, quote, or code example.
    (!leading.is_empty()
        && !indent.contains("    ")
        && !indent.contains('\t')
        && strip_quote(leading).is_none()).then_some(leading)
}

fn leading_rich_section<'a>(source: &'a Value, bot: &str) -> Option<(&'a [Value], bool)> {
    let (runs, only_section) = first_rich_section(source)?;
    let (address, runs) = runs.split_first()?;
    (bot_mention(address, bot) && unstyled(address)).then_some((runs, only_section))
}

fn first_rich_block(source: &Value) -> Option<(&[Value], bool)> {
    let (block, other_blocks) = source["blocks"].as_array()?.split_first()?;
    if block["type"] != "rich_text" {
        return None;
    }
    Some((block["elements"].as_array()?, other_blocks.is_empty()))
}

fn first_rich_section(source: &Value) -> Option<(&[Value], bool)> {
    let (sections, only_block) = first_rich_block(source)?;
    let (section, other_sections) = sections.split_first()?;
    if section["type"] != "rich_text_section" {
        return None;
    }
    let runs = section["elements"].as_array()?;
    Some((runs, only_block && other_sections.is_empty()))
}

fn unescape_mrkdwn(text: &str) -> Cow<'_, str> {
    let Some((head, tail)) = text.split_once('&') else {
        return Cow::Borrowed(text);
    };
    let mut decoded = String::with_capacity(text.len());
    decoded.push_str(head);
    for part in tail.split('&') {
        let (ch, rest) = if let Some(rest) = part.strip_prefix("amp;") {
            ('&', rest)
        } else if let Some(rest) = part.strip_prefix("lt;") {
            ('<', rest)
        } else if let Some(rest) = part.strip_prefix("gt;") {
            ('>', rest)
        } else {
            ('&', part)
        };
        decoded.push(ch);
        decoded.push_str(rest);
    }
    Cow::Owned(decoded)
}

fn matches_plain_runs<'a>(
    runs: impl Iterator<Item = &'a Value>,
    mut expected: &str,
    allow_body: bool,
) -> bool {
    for run in runs {
        let Some(text) = run["text"]
            .as_str()
            .filter(|_| run["type"] == "text" && unstyled(run))
        else {
            return false;
        };
        if allow_body && text.starts_with(expected) {
            return true;
        }
        let Some(rest) = expected.strip_prefix(text) else {
            return false;
        };
        expected = rest;
    }
    expected.is_empty()
}

fn matches_inline_runs(runs: &[Value], mut expected: &str) -> bool {
    for run in runs {
        let Some(text) = run["text"].as_str().filter(|_| run["type"] == "text") else {
            return false;
        };
        let rest = if unstyled(run) {
            expected.strip_prefix(text)
        } else {
            // Never discard formatting around a protected run. In particular,
            // the bytes of a styled directive cannot stand in for its plain prefix.
            inline_delimiter(run).and_then(|delimiter| {
                if text.is_empty()
                    || text.contains(delimiter)
                    || text.contains(['\r', '\n', '\u{2028}', '\u{2029}'])
                {
                    return None;
                }
                expected.strip_prefix(delimiter)?.strip_prefix(text)?.strip_prefix(delimiter)
            })
        };
        let Some(rest) = rest else { return false };
        expected = rest;
    }
    expected.is_empty()
}

fn inline_delimiter(run: &Value) -> Option<char> {
    let mut styles = run["style"].as_object()?.iter().filter(|(_, value)| *value != false);
    let (name, value) = styles.next()?;
    if value != true || styles.next().is_some() {
        return None;
    }
    match name.as_str() {
        "code" => Some('`'),
        "bold" => Some('*'),
        "italic" => Some('_'),
        "strike" => Some('~'),
        _ => None,
    }
}

fn unstyled(element: &Value) -> bool {
    let style = &element["style"];
    style.is_null()
        || style.as_object().is_some_and(|style| style.values().all(|flag| flag == false))
}

fn rich_text_blocks(source: &Value) -> impl Iterator<Item = &Value> {
    source["blocks"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|block| block["type"] == "rich_text")
}

fn elements(block: &Value) -> impl Iterator<Item = &Value> {
    block["elements"].as_array().into_iter().flatten()
}

fn section_mentions_bot(section: &Value, bot: &str) -> bool {
    section["type"] == "rich_text_section"
        && elements(section).any(|element| bot_mention(element, bot))
}

fn bot_mention(element: &Value, bot: &str) -> bool {
    element["type"] == "user" && element["user_id"] == bot && element["style"]["code"] != true
}

fn mrkdwn_mentions_bot(text: &str, bot: &str) -> bool {
    let mut code = None;
    for line in text.lines() {
        if code.is_none() {
            let trimmed = line.trim_start();
            if let Some(quote) = strip_quote(trimmed) {
                // Slack's >>> quote continues through the rest of the message.
                if strip_quote(quote).and_then(strip_quote).is_some() {
                    break;
                }
                continue;
            }
        }
        let mut rest = line;
        while let Some(tick) = rest.find('`') {
            if code.is_none() && mrkdwn_reference(&rest[..tick], bot) {
                return true;
            }
            let ticks = rest[tick..].bytes().take_while(|byte| *byte == b'`').count();
            let delimiter = ticks.min(3);
            match code {
                None => code = Some(delimiter),
                Some(open) if open == delimiter => code = None,
                Some(_) => {}
            }
            rest = &rest[tick + ticks..];
        }
        if code.is_none() && mrkdwn_reference(rest, bot) {
            return true;
        }
    }
    false
}

fn strip_quote(text: &str) -> Option<&str> {
    text.strip_prefix('>').or_else(|| text.strip_prefix("&gt;"))
}

fn mrkdwn_reference(text: &str, bot: &str) -> bool {
    // A literal <@BOT> is an address; one nested inside another
    // angle-delimited Slack reference (e.g. a URL label) is not.
    text.split_inclusive('>').any(|part| {
        part.split_once('<').is_some_and(|(_, reference)| {
            reference.strip_prefix('@').and_then(|reference| reference.strip_suffix('>')) == Some(bot)
        })
    })
}
