use std::borrow::Cow;

use serde_json::{Value, json};

use crate::discord::embeds::card_fences;

use super::super::{MESSAGE_BLOCKS, TEXT_LIMIT, plain};
use super::js_len;

#[path = "output_cards.rs"]
mod cards;

const INLINE_PARTS: usize = 5;
const INLINE_LIMIT: usize = TEXT_LIMIT * INLINE_PARTS;

pub(super) enum Part {
    Text(String),
    Blocks(Vec<Value>),
}

/// Extract only complete renderable cards. Unaccepted fences are never
/// rewritten, and the file fallback can keep the entire unmodified input.
pub(super) fn inline(text: &str) -> Option<Vec<Part>> {
    let mut content = Cow::Borrowed(text);
    let mut blocks = Vec::new();
    let mut from = 0;
    let mut table_room = cards::TABLE_UNITS;
    if text.contains("card") {
        let mut prose = String::new();
        for (range, source) in card_fences(text) {
            // Reserve one section for the last text part.
            let room = MESSAGE_BLOCKS - 1 - blocks.len();
            if room == 0 {
                break;
            }
            let Some(card) = cards::render(source, room, table_room) else {
                continue;
            };
            prose.push_str(&text[from..range.start]);
            from = range.end;
            table_room -= card.table_units;
            blocks.extend(card.blocks);
        }
        if !blocks.is_empty() {
            prose.push_str(&text[from..]);
            content = Cow::Owned(prose);
        }
    }
    if !blocks.is_empty() && content.trim().is_empty() {
        return Some(vec![Part::Blocks(blocks)]);
    }
    let mut parts: Vec<Part> = split(&content)?.into_iter()
        .map(|text| Part::Text(text.to_owned()))
        .collect();
    if !blocks.is_empty() && let Some(last) = parts.last_mut() {
        if let Part::Text(text) = last {
            blocks.insert(0, json!({"type":"section","text":plain(text)}));
        }
        *last = Part::Blocks(blocks);
    }
    Some(parts)
}

/// Prefer paragraph, line, then word boundaries without silently dropping
/// whitespace or spending too many parts. Hard cuts use Unicode scalar
/// boundaries and the conservative UTF-16 budget used elsewhere in Slack.
fn split(text: &str) -> Option<Vec<&str>> {
    let mut units = js_len(text);
    if units > INLINE_LIMIT {
        return None;
    }
    // Greedily fit suffixes from the end. These are the earliest viable
    // cuts when that many slots are left, including two-unit scalars.
    let mut suffix_starts = [0; INLINE_PARTS];
    let mut slot = 0;
    let mut used = 0;
    for (start, ch) in text.char_indices().rev() {
        if used + ch.len_utf16() > TEXT_LIMIT {
            slot += 1;
            used = 0;
        }
        *suffix_starts.get_mut(slot)? = start;
        used += ch.len_utf16();
    }

    let mut offset = 0;
    let mut parts = Vec::with_capacity(INLINE_PARTS);
    for &earliest in suffix_starts[..INLINE_PARTS - 1].iter().rev() {
        if units <= TEXT_LIMIT {
            break;
        }
        let rest = &text[offset..];
        let mut hard = (0, 0);
        let mut paragraph = None;
        let mut line = None;
        let mut space = None;
        for (start, ch) in rest.char_indices() {
            let end_units = hard.1 + ch.len_utf16();
            if end_units > TEXT_LIMIT {
                break;
            }
            hard = (start + ch.len_utf8(), end_units);
            if end_units < TEXT_LIMIT / 2 || offset + hard.0 < earliest {
                continue;
            }
            if ch == '\n' {
                line = Some(hard);
                if rest[..hard.0].ends_with("\n\n") || rest[..hard.0].ends_with("\r\n\r\n") {
                    paragraph = Some(hard);
                }
            } else if ch.is_whitespace() && ch != '\r' {
                space = Some(hard);
            }
        }
        let (end, consumed) = paragraph.or(line).or(space).unwrap_or(hard);
        parts.push(&rest[..end]);
        offset += end;
        units -= consumed;
    }
    parts.push(&text[offset..]);
    Some(parts)
}

#[cfg(test)]
mod tests {
    use super::{INLINE_LIMIT, TEXT_LIMIT, js_len, split};

    #[test]
    fn plain_split_prefers_paragraph_then_line_then_space_without_dropping_bytes() {
        let prose = "文".repeat(1_700);
        for (boundary, after) in [
            ("\n\n", "e\nlater "),
            ("\n", "e and later "),
            (" ", "e"),
        ] {
            let first = format!("{prose}{boundary}");
            let text = format!("{first}{after}{}", "y".repeat(1_400));
            let parts = split(&text).expect("text fits inline");
            assert_eq!(parts.len(), 2);
            assert_eq!(parts[0], first);
            assert_eq!(parts.concat(), text);
        }
    }

    #[test]
    fn plain_split_preserves_unicode_at_hard_edges_and_reserves_slots_near_budget() {
        let edge = format!("{}🦀끝", "x".repeat(TEXT_LIMIT - 1));
        let parts = split(&edge).expect("Unicode scalar at the edge fits onward");
        assert_eq!(parts, vec![&edge[..TEXT_LIMIT - 1], "🦀끝"]);

        let just_fits = format!("{}\n\n{}🦀", "a".repeat(1_700), "가".repeat(INLINE_LIMIT - 1_704));
        let parts = split(&just_fits).expect("soft split must not spill an otherwise fitting output");
        assert_eq!(parts.len(), 5);
        assert!(parts.iter().all(|part| js_len(part) == TEXT_LIMIT));
        assert_eq!(parts.concat(), just_fits);
        assert!(split(&format!("{just_fits}a")).is_none());
    }
}
