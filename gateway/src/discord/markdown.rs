use std::borrow::Cow;
use std::ops::Range;

use pulldown_cmark::{CodeBlockKind, Event, Options, Parser, Tag, TagEnd};

use super::model::utf16;

fn unindent(line: &str) -> Option<&str> {
    let trimmed = line.trim_start_matches(' ');
    (line.len() - trimmed.len() <= 3 && !trimmed.starts_with('\t')).then_some(trimmed)
}

fn fence(line: &str) -> Option<(u8, usize, &str)> {
    let line = unindent(line)?;
    let ch = *line.as_bytes().first()?;
    if !matches!(ch, b'`' | b'~') {
        return None;
    }
    let count = line.bytes().take_while(|b| *b == ch).count();
    (count >= 3).then(|| (ch, count, &line[count..]))
}

pub(super) fn opens(line: &str) -> Option<(u8, usize, &str)> {
    // A backtick fence's info string cannot contain backticks. In particular,
    // a line that starts and ends with the same backtick run is inline code.
    fence(line).filter(|(ch, _, rest)| *ch != b'`' || !rest.contains('`'))
}

pub(super) fn closes(line: &str, ch: u8, length: usize) -> bool {
    fence(line).is_some_and(|(kind, count, rest)| {
        kind == ch && count >= length && rest.trim_matches([' ', '\t', '\r']).is_empty()
    })
}

fn table(
    header: &[Cow<'_, str>],
    rows: &[Vec<Cow<'_, str>>],
    (before, after): (bool, bool),
    indent: &str,
    before_indented_code: bool,
    budget: usize,
) -> Option<String> {
    let mut out = String::new();
    if before {
        out.push('\n');
    }
    // Header-only tables still show their column labels.
    let rows = rows
        .iter()
        .map(Vec::as_slice)
        .chain(rows.is_empty().then_some(&[][..]));
    for (index, row) in rows.enumerate() {
        if index > 0 {
            out.push_str("\n\n");
        }
        for column in 0..header.len().max(row.len()) {
            let prefix = if column == 0 { "- " } else { "  - " };
            if column > 0 {
                out.push('\n');
            }
            let label = match header.get(column).filter(|label| !label.is_empty()) {
                Some(label) => Cow::Borrowed(label.as_ref()),
                None => Cow::Owned(format!("Column {}", column + 1)),
            };
            let value = row.get(column).map_or("", Cow::as_ref);
            let space = if value.is_empty() { "" } else { " " };
            if out.len() + indent.len() + prefix.len() + label.len() + 1 + space.len() + value.len()
                > budget
            {
                return None;
            }
            out.push_str(indent);
            out.push_str(prefix);
            out.push_str(&label);
            out.push(':');
            out.push_str(space);
            out.push_str(value);
        }
    }
    if before_indented_code {
        // Otherwise the next verbatim code block can become a continuation of
        // the generated list. A thematic break closes it without editing code.
        out.push_str("\n\n");
        out.push_str(indent);
        out.push_str("---");
    }
    if after {
        out.push('\n');
    }
    (out.len() <= budget).then_some(out)
}

pub(super) struct Rendered<'a> {
    pub text: Cow<'a, str>,
    tables: Vec<Range<usize>>,
}

impl<'a> Rendered<'a> {
    fn plain(text: &'a str) -> Self {
        Self {
            text: Cow::Borrowed(text),
            tables: Vec::new(),
        }
    }
}

fn cell<'a>(
    text: &'a str,
    range: Range<usize>,
    events: &mut impl Iterator<Item = (Event<'a>, Range<usize>)>,
) -> Cow<'a, str> {
    let mut value = String::new();
    let mut copied = range.start;
    for (event, span) in events {
        let replacement = match event {
            Event::End(TagEnd::TableCell) => break,
            Event::Code(_) => Some(text[span.clone()].replace("\\|", "|")),
            Event::Text(_) if text[span.clone()].contains('`') => {
                let mut escaped = text[..span.start].bytes().rev().take_while(|&byte| byte == b'\\').count() % 2 != 0;
                let mut literal = String::new();
                for ch in text[span.clone()].chars() {
                    if ch == '`' && !escaped { literal.push('\\'); }
                    literal.push(ch);
                    escaped = ch == '\\' && !escaped;
                }
                Some(literal)
            }
            _ => None,
        };
        if let Some(replacement) = replacement {
            value.push_str(&text[copied..span.start]);
            value.push_str(&replacement);
            copied = span.end;
        }
    }
    value.push_str(&text[copied..range.end]);
    Cow::Owned(value.trim().to_owned())
}

pub(super) fn render(text: &str, budget: usize) -> Rendered<'_> {
    if !text.contains('|') || text.len() > budget { return Rendered::plain(text); }
    let mut events = Parser::new_ext(text, Options::ENABLE_TABLES).into_offset_iter().peekable();
    let mut out = String::new();
    let mut tables = Vec::new();
    let mut copied = 0;
    while let Some((event, range)) = events.next() {
        if !matches!(event, Event::Start(Tag::Table(_))) { continue; }
        let line_start = text[..range.start].rfind('\n').map_or(0, |at| at + 1);
        let indent = &text[line_start..range.start];
        if !indent.chars().all(char::is_whitespace) { continue; }
        let mut header = Vec::new();
        let mut rows = Vec::new();
        let mut row = Vec::new();
        let mut cell_end = range.start;
        let mut complete = true;
        while let Some((event, span)) = events.next() {
            match event {
                Event::Start(Tag::TableCell) => {
                    cell_end = span.end;
                    row.push(cell(text, span, &mut events));
                }
                Event::End(TagEnd::TableHead) => header = std::mem::take(&mut row),
                Event::End(TagEnd::TableRow) => {
                    // GFM omits excess cells. Keep that original table verbatim
                    // so a malformed row cannot silently lose user content.
                    complete &= text[cell_end..span.end].trim_matches(['|', ' ', '\t', '\r', '\n']).is_empty();
                    rows.push(std::mem::take(&mut row));
                }
                Event::End(TagEnd::Table) => break,
                _ => {}
            }
        }
        if !complete { continue; }
        let end = range.end - usize::from(text[..range.end].ends_with('\n'));
        let before = text[..line_start].strip_suffix('\n')
            .is_some_and(|prefix| prefix.rsplit('\n').next().is_some_and(|line| !line.trim().is_empty()));
        let after = text[end..].strip_prefix('\n')
            .is_some_and(|suffix| suffix.lines().next().is_some_and(|line| !line.trim().is_empty()));
        let before_code = matches!(events.peek(), Some((Event::Start(Tag::CodeBlock(CodeBlockKind::Indented)), _)));
        out.push_str(&text[copied..line_start]);
        let offset = out.len();
        let Some(remaining) = budget.checked_sub(offset) else { return Rendered::plain(text); };
        let Some(rendered) = table(&header, &rows, (before, after), indent, before_code, remaining)
            else { return Rendered::plain(text); };
        out.push_str(&rendered);
        tables.push(offset..out.len());
        copied = end;
    }
    out.push_str(&text[copied..]);
    if tables.is_empty() || out.len() > budget { Rendered::plain(text) }
    else { Rendered { text: Cow::Owned(out), tables } }
}

/// An open code fence: marker byte, marker length and the original opening line.
type Open<'a> = Option<(u8, usize, &'a str)>;

fn open_fence<'a>(text: &'a str, mut open: Open<'a>) -> Open<'a> {
    for line in text.split('\n') {
        if let Some((ch, length, _)) = open {
            if closes(line, ch, length) {
                open = None;
            }
        } else if let Some((ch, length, _)) = opens(line) {
            let opener = unindent(line).unwrap_or(line).trim_end_matches('\r');
            open = Some((ch, length, opener));
        }
    }
    open
}

/// Cuts at most `budget` UTF-16 units from `text`, preferring the last paragraph,
/// line, then space or tab boundary. One newline of a line boundary is dropped,
/// so a blank line inside a reopened code fence survives.
fn cut(text: &str, budget: usize) -> (&str, &str) {
    let mut units = 0;
    let Some(end) = text.char_indices().find_map(|(index, ch)| {
        units += ch.len_utf16();
        (units > budget).then_some(index)
    }) else {
        return (text, "");
    };
    let boundary = |at: &usize| !text[..*at].trim().is_empty();
    for separator in ["\n\n", "\n"] {
        let window = text.get(..end + separator.len()).unwrap_or(&text[..end]);
        if let Some(at) = window.rfind(separator).filter(boundary) {
            return (&text[..at], &text[at + 1..]);
        }
    }
    let window = text.get(..=end).unwrap_or(&text[..end]);
    if let Some(at) = window.rfind([' ', '\t']).filter(boundary) {
        return (&text[..at], &text[at + 1..]);
    }
    text.split_at(end)
}

/// Splits rendered Markdown into at most `parts` messages of at most `limit`
/// UTF-16 units. A code fence crossing a boundary is closed at the end of one
/// part and reopened with its original opening line (and language) in the next.
/// Reserve `footer` UTF-16 units on the final part for a separately rendered footer.
/// Returns `None` when the text needs more parts or cannot be split cleanly.
pub(super) fn split(rendered: &Rendered<'_>, limit: usize, parts: usize, footer: usize) -> Option<Vec<String>> {
    let text = rendered.text.as_ref();
    let mut chunks = Vec::new();
    let mut rest = text;
    let mut open: Open<'_> = None;
    while !rest.trim().is_empty() {
        if chunks.len() == parts {
            return None;
        }
        let offset = text.len() - rest.len();
        // A nested table field at the start of a new message would lose
        // its parent list and become an indented code block.
        if rest.starts_with("    ") && rendered.tables.iter().any(|table| table.contains(&offset))
        {
            return None;
        }
        let prefix = open.map_or(0, |(_, _, opener)| utf16(opener) + 1);
        let mut reserve = 0;
        let (body, next, state) = loop {
            let budget = limit
                .checked_sub(prefix + reserve)
                .filter(|units| *units > 0)?;
            let (body, next) = cut(rest, budget);
            if !next.is_empty() && !rest[body.len()..].starts_with('\n') {
                let line_start = body.rfind('\n').map_or(0, |at| at + 1);
                // Rows can split between labeled fields, but not inside one:
                // a space or hard cut could destroy its link or inline Markdown.
                if rendered.tables.iter().any(|table| table.contains(&(offset + line_start))) {
                    return None;
                }
                let original = rest[line_start..].split('\n').next().unwrap_or_default();
                let tail = next.split('\n').next().unwrap_or_default();
                let head = &body[line_start..];
                // A cut within a line can turn inline backticks into a fence
                // by removing their closing run or moving them to column zero.
                let changes_fence = match open_fence(&body[..line_start], open) {
                    Some((ch, length, _)) => [original, head, tail]
                        .into_iter()
                        .any(|line| closes(line, ch, length)),
                    None => [original, head, tail]
                        .into_iter()
                        .any(|line| opens(line).is_some()),
                };
                if changes_fence {
                    return None;
                }
            }
            let state = open_fence(body, open);
            let closer = state.map_or(0, |(_, length, _)| length + 1)
                + if next.trim().is_empty() { footer } else { 0 };
            if closer <= reserve {
                break (body, next, state);
            }
            reserve = closer;
        };
        if body.trim().is_empty() {
            return None;
        }
        let mut chunk = String::with_capacity(body.len() + 2 * prefix);
        if let Some((_, _, opener)) = open {
            chunk.push_str(opener);
            chunk.push('\n');
        }
        chunk.push_str(body);
        if let Some((ch, length, _)) = state {
            chunk.push('\n');
            chunk.extend(std::iter::repeat_n(char::from(ch), length));
        }
        chunks.push(chunk);
        open = state;
        // A paragraph or line boundary needs no leading blank line in the next
        // message; inside a reopened fence the lines are content.
        rest = if state.is_some() {
            next
        } else {
            next.trim_start_matches(['\n', '\r'])
        };
    }
    (!chunks.is_empty()).then_some(chunks)
}

#[cfg(test)]
#[path = "markdown_tests.rs"]
mod tests;
