use std::collections::HashSet;

use reqwest::Url;
use serde_json::{Map, Value, json};

use crate::slack::api::secure_url;

use super::super::super::{TEXT_LIMIT, plain};
use super::js_len;

// Slack Block Kit limits. Count UTF-16 conservatively for Slack's documented
// character limits, including the aggregate table budget for one message.
// https://docs.slack.dev/reference/block-kit/blocks/
const HEADER_UNITS: usize = 150;
const FIELD_UNITS: usize = 2_000;
const INLINE_FIELDS: usize = 10;
const TABLE_ROWS: usize = 100;
const TABLE_COLUMNS: usize = 20;
pub(super) const TABLE_UNITS: usize = 10_000;
const IMAGE_URL_UNITS: usize = 3_000;
const IMAGE_ALT_UNITS: usize = 2_000;
const CARD_DEPTH: usize = 16;
const CARD_SOURCE_BYTES: usize = 64 * 1024;

pub(super) struct Card {
    pub(super) blocks: Vec<Value>,
    pub(super) table_units: usize,
}

pub(super) fn render(source: &str, block_room: usize, table_room: usize) -> Option<Card> {
    if source.len() > CARD_SOURCE_BYTES {
        return None;
    }
    let spec: Value = serde_json::from_str(source).ok()?;
    let spec = spec.as_object().filter(|spec| only_keys(spec, &["root", "elements"]))?;
    let elements = spec.get("elements")?.as_object()?;
    let mut walk = Walk {
        elements,
        seen: HashSet::new(),
        card: Card { blocks: Vec::new(), table_units: 0 },
        inline: Vec::new(),
        block_room,
        table_room,
    };
    walk.visit(spec.get("root")?, 0, "")?;
    walk.flush_inline()?;
    (!walk.card.blocks.is_empty()).then_some(walk.card)
}

struct Walk<'a> {
    elements: &'a Map<String, Value>,
    seen: HashSet<&'a str>,
    card: Card,
    inline: Vec<Value>,
    block_room: usize,
    table_room: usize,
}

impl<'a> Walk<'a> {
    fn visit(&mut self, element: &'a Value, depth: usize, parent: &str) -> Option<()> {
        let id = element.as_str()?;
        if depth > CARD_DEPTH || !self.seen.insert(id) {
            return None;
        }
        let node = self.elements.get(id)?.as_object()?;
        if !only_keys(node, &["type", "props", "children"]) {
            return None;
        }
        let kind = node.get("type")?.as_str()?;
        if (depth == 0 && kind != "Card") || (parent == "Fields" && kind != "Field") {
            return None;
        }
        let empty = Map::new();
        let props = match node.get("props") {
            None => &empty,
            Some(value) => value.as_object()?,
        };
        let children = match node.get("children") {
            None => &[][..],
            Some(value) => value.as_array()?.as_slice(),
        };
        let container = matches!(kind, "Card" | "Section" | "Fields");
        if !container && !children.is_empty() {
            return None;
        }
        if kind != "Field" {
            self.flush_inline()?;
        }
        match kind {
            "Card" if only_keys(props, &["title", "description", "color"]) => {
                // Slack has no accent on these blocks. Validate the existing
                // color property but do not convert it into an attachment.
                if props.get("color").is_some_and(|color| !valid_color(color)) {
                    return None;
                }
                if let Some(title) = optional_text(props, "title", HEADER_UNITS)? {
                    self.push(json!({"type":"header","text":plain(title)}))?;
                }
                if let Some(description) = optional_text(props, "description", TEXT_LIMIT)? {
                    self.push(section(description))?;
                }
            }
            "Section" if only_keys(props, &["title"]) => {
                if let Some(title) = optional_text(props, "title", HEADER_UNITS)? {
                    self.push(json!({"type":"header","text":plain(title)}))?;
                }
            }
            "Text" if only_keys(props, &["text"]) => {
                self.push(section(optional_text(props, "text", TEXT_LIMIT)??))?;
            }
            "Fields" if props.is_empty() => {}
            "Field" if only_keys(props, &["label", "value", "inline"]) => self.field(props)?,
            "Table" if only_keys(props, &["columns", "rows"]) => self.table(props)?,
            "Divider" if props.is_empty() => self.push(json!({"type":"divider"}))?,
            "Image" if only_keys(props, &["url", "alt"]) => {
                let raw = optional_text(props, "url", IMAGE_URL_UNITS)??;
                let alt = optional_text(props, "alt", IMAGE_ALT_UNITS)?.unwrap_or("Image");
                let authority = raw.strip_prefix("https://")?;
                let url = Url::parse(raw).ok()?;
                if authority.starts_with('/')
                    || raw.chars().any(|ch| ch.is_whitespace() || ch.is_control() || ch == '\\')
                    || !secure_url(&url, "https")
                    || !url.domain().is_some_and(|host| {
                        let host = host.trim_end_matches('.');
                        host.contains('.') && !host.ends_with(".localhost")
                    })
                {
                    return None;
                }
                self.push(json!({"type":"image","image_url":raw,"alt_text":alt}))?;
            }
            _ => return None,
        }
        for child in children {
            self.visit(child, depth + 1, kind)?;
        }
        if container {
            self.flush_inline()?;
        }
        Some(())
    }

    fn push(&mut self, block: Value) -> Option<()> {
        if self.card.blocks.len() >= self.block_room {
            return None;
        }
        self.card.blocks.push(block);
        Some(())
    }

    fn field(&mut self, props: &Map<String, Value>) -> Option<()> {
        let inline = match props.get("inline") {
            None => false,
            Some(value) => value.as_bool()?,
        };
        let label = optional_text(props, "label", FIELD_UNITS)??;
        let value = optional_text(props, "value", FIELD_UNITS)??;
        if js_len(label) + js_len(value) + 1 > FIELD_UNITS {
            return None;
        }
        let text = format!("{label}\n{value}");
        if inline {
            self.inline.push(plain(&text));
            if self.inline.len() == INLINE_FIELDS {
                self.flush_inline()?;
            }
        } else {
            self.flush_inline()?;
            self.push(section(&text))?;
        }
        Some(())
    }

    fn flush_inline(&mut self) -> Option<()> {
        if !self.inline.is_empty() {
            let fields = std::mem::take(&mut self.inline);
            self.push(json!({"type":"section","fields":fields}))?;
        }
        Some(())
    }

    fn table(&mut self, props: &Map<String, Value>) -> Option<()> {
        let columns = props.get("columns")?.as_array()?;
        let rows = props.get("rows")?.as_array()?;
        if !(1..=TABLE_COLUMNS).contains(&columns.len()) || rows.len() >= TABLE_ROWS {
            return None; // Count the header as a row.
        }
        let mut units = self.card.table_units;
        let mut grid = Vec::with_capacity(rows.len() + 1);
        for row in std::iter::once(Some(columns)).chain(rows.iter().map(Value::as_array)) {
            let row = row.filter(|row| row.len() == columns.len())?;
            let mut cells = Vec::with_capacity(row.len());
            for cell in row {
                let text = cell.as_str()?;
                units += js_len(text);
                if units > self.table_room {
                    return None;
                }
                cells.push(json!({"type":"raw_text","text":text}));
            }
            grid.push(cells);
        }
        self.card.table_units = units;
        self.push(json!({"type":"table","rows":grid}))
    }
}

fn section(text: &str) -> Value {
    json!({"type":"section","text":plain(text)})
}

fn only_keys(object: &Map<String, Value>, allowed: &[&str]) -> bool {
    object.keys().all(|key| allowed.contains(&key.as_str()))
}

fn optional_text<'a>(props: &'a Map<String, Value>, key: &str, limit: usize) -> Option<Option<&'a str>> {
    match props.get(key) {
        None => Some(None),
        Some(value) => {
            let text = value.as_str()?;
            (!text.trim().is_empty() && js_len(text) <= limit).then_some(Some(text))
        }
    }
}

fn valid_color(value: &Value) -> bool {
    value.as_f64().is_some_and(|number| number.fract() == 0.0 && (0.0..=16_777_215.0).contains(&number))
        || value.as_str().is_some_and(|hex| hex.len() == 7
            && hex.strip_prefix('#').is_some_and(|digits| digits.bytes().all(|byte| byte.is_ascii_hexdigit())))
}
