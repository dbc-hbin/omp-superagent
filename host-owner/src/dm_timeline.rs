use std::{cmp::Ordering, slice};

#[derive(Clone, Copy, PartialEq, Eq)]
enum Timeline {
    Numeric,
    SlackMessages,
    SlackCommands,
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct Clock<'a> {
    seconds: &'a [u8],
    fraction: &'a [u8],
}

impl<'a> Clock<'a> {
    fn parse(id: &'a [u8], slack: bool) -> Option<Self> {
        let (seconds, fraction) = if slack {
            let (seconds, fraction) = id.split_at(id.iter().position(|&byte| byte == b'.')?);
            let fraction = &fraction[1..];
            if fraction.is_empty() || !fraction.iter().all(u8::is_ascii_digit) {
                return None;
            }
            let end = fraction
                .iter()
                .rposition(|&byte| byte != b'0')
                .map_or(0, |end| end + 1);
            (seconds, &fraction[..end])
        } else {
            (id, &[][..])
        };
        // Let exceptional clock lengths use the stock BigInt comparator.
        if seconds.is_empty() || seconds.len() > 128 || !seconds.iter().all(u8::is_ascii_digit) {
            return None;
        }
        let start = seconds
            .iter()
            .position(|&byte| byte != b'0')
            .unwrap_or(seconds.len());
        Some(Self {
            seconds: &seconds[start..],
            fraction,
        })
    }

    fn order(self, other: Self) -> Ordering {
        self.seconds
            .len()
            .cmp(&other.seconds.len())
            .then_with(|| self.seconds.cmp(other.seconds))
            .then_with(|| self.fraction.cmp(other.fraction))
    }
}

// The fast recognizer only consumes the compact, ordered fields written by
// topicMetadata. Anything outside that subset is interpreted by JSON.parse and
// the original JS logic, not diagnosed or normalized at this boundary.
struct Snapshot<'a>(&'a [u8]);

#[derive(Clone, Copy)]
struct Boundary<'a> {
    event: &'a [u8],
    invocation: Option<&'a [u8]>,
    anchor: Option<&'a [u8]>,
    number: &'a [u8],
    topic: Option<&'a [u8]>,
}

impl<'a> Snapshot<'a> {
    fn take(&mut self, token: &[u8]) -> Option<()> {
        self.0 = self.0.strip_prefix(token)?;
        Some(())
    }

    fn string(&mut self) -> Option<&'a [u8]> {
        self.take(b"\"")?;
        let end = self
            .0
            .iter()
            .position(|&byte| !(b' '..=b'~').contains(&byte) || matches!(byte, b'"' | b'\\'))?;
        let (value, rest) = self.0.split_at(end);
        self.0 = rest.strip_prefix(b"\"")?;
        Some(value)
    }

    fn nullable_string(&mut self) -> Option<Option<&'a [u8]>> {
        if self.take(b"null").is_some() {
            Some(None)
        } else {
            self.string().map(Some)
        }
    }

    fn integer(&mut self) -> Option<&'a [u8]> {
        let end = self.0.iter().position(|byte| !byte.is_ascii_digit())?;
        let (value, rest) = self.0.split_at(end);
        if value.is_empty() || (value.len() > 1 && value[0] == b'0') {
            return None;
        }
        self.0 = rest;
        Some(value)
    }

    fn row(&mut self, commands: bool) -> Option<Boundary<'a>> {
        self.take(b"{\"eventId\":")?;
        let event = self.string()?;
        let (invocation, anchor, number) = if commands {
            self.take(b",\"invocationId\":")?;
            let invocation = self.string()?;
            self.take(b",\"anchorMessageId\":")?;
            let anchor = self.nullable_string()?;
            self.take(b",\"insertionOrder\":")?;
            let insertion = self.integer()?;
            // Large JSON integers need JS rounding before comparison.
            if insertion.len() > 15 {
                return None;
            }
            (Some(invocation), anchor, insertion)
        } else {
            self.take(b",\"messageId\":")?;
            let anchor = self.string()?;
            self.take(b",\"receivedAt\":")?;
            (None, Some(anchor), self.integer()?)
        };
        self.take(b",\"topicId\":")?;
        let topic = self.nullable_string()?;
        self.take(b"}")?;
        Some(Boundary { event, invocation, anchor, number, topic })
    }
}

fn clock_order(left: Option<Clock<'_>>, right: Option<Clock<'_>>) -> Ordering {
    match (left, right) {
        (Some(left), Some(right)) => left.order(right),
        _ => left.is_some().cmp(&right.is_some()),
    }
}

fn decimal_order(left: &[u8], right: &[u8]) -> Ordering {
    left.len().cmp(&right.len()).then_with(|| left.cmp(right))
}

enum Selection<'a> {
    None,
    Topic {
        topic: Option<&'a [u8]>,
        anchor: Option<&'a [u8]>,
    },
    Edit {
        event: &'a [u8],
        topic: Option<&'a [u8]>,
    },
}

fn select<'a>(bytes: &'a [u8], id: &[u8], timeline: Timeline) -> Option<Selection<'a>> {
    let mut input = Snapshot(bytes);
    input.take(b"[")?;
    if input.0 == b"]" {
        return Some(Selection::None);
    }
    let slack = timeline != Timeline::Numeric;
    let commands = timeline == Timeline::SlackCommands;
    let receipt = Clock::parse(id, slack)?;
    let mut selected = Selection::None;
    let mut best_clock: Option<Clock<'_>> = None;
    let mut best_insertion = &[][..];
    loop {
        let Boundary { event, anchor, number, topic, .. } = input.row(commands)?;

        let clock = match anchor {
            Some(anchor) => Some(Clock::parse(anchor, slack)?),
            None => None,
        };
        let order = clock.map_or(Ordering::Less, |clock| clock.order(receipt));
        if !slack {
            // Original edits match the first equal clock; an ordinary message
            // uses the last preceding row in persisted order (not the max).
            if !matches!(selected, Selection::Edit { .. }) {
                match order {
                    Ordering::Equal => selected = Selection::Edit { event, topic },
                    Ordering::Less => selected = Selection::Topic { topic, anchor },
                    Ordering::Greater => {}
                }
            }
        } else if order == Ordering::Less || (!commands && order == Ordering::Equal) {
            let insertion = if commands { number } else { &[][..] };
            let rank = clock_order(clock, best_clock)
                .then_with(|| decimal_order(insertion, best_insertion));
            // Stable sort puts the later persisted row last on a tie.
            if rank.is_ge() {
                selected = Selection::Topic { topic, anchor };
                best_clock = clock;
                best_insertion = insertion;
            }
        }

        if input.0 == b"]" {
            return Some(selected);
        }
        input.take(b",")?;
    }
}

enum Metadata<'a> {
    Existing(Boundary<'a>),
    Splice {
        cut: usize,
        latest: Option<Boundary<'a>>,
        last_insertion: Option<&'a [u8]>,
    },
}

fn metadata<'a>(bytes: &'a [u8], query: &[u8], timeline: Timeline) -> Option<Metadata<'a>> {
    let commands = timeline == Timeline::SlackCommands;
    let slack = timeline != Timeline::Numeric;
    let mut input = Snapshot(bytes);
    input.take(b"[")?;
    let candidate = if !commands && !query.is_empty() {
        let mut row = Snapshot(query);
        let candidate = row.row(false)?;
        if !row.0.is_empty() {
            return None;
        }
        let clock = Clock::parse(candidate.anchor?, slack)?;
        Some((candidate, clock))
    } else {
        None
    };
    let mut previous = None;
    let mut latest: Option<Boundary<'_>> = None;
    let mut best_clock = None;
    let mut cut = bytes.len() - 1;
    let mut duplicate = false;
    let mut existing = None;
    let mut last_insertion = None;

    if input.0 != b"]" {
        loop {
            let start = bytes.len() - input.0.len();
            let row = input.row(commands)?;
            if commands && !query.is_empty() && existing.is_none() && row.invocation == Some(query) {
                existing = Some(row);
            }
            let end = input.0 == b"]";
            if !end {
                input.take(b",")?;
            }
            // An existing invocation never sorts or reserializes its rows.
            // Still recognize the rest of the JSON before returning it.
            if existing.is_some() {
                if end {
                    break;
                }
                continue;
            }
            // Reusing raw bytes requires a spelling that survives JS parse and
            // stringify unchanged. Larger receivedAt integers may round.
            if row.number.len() > 15 && candidate.is_some() {
                return None;
            }
            let clock = match row.anchor {
                Some(anchor) => Some(Clock::parse(anchor, slack)?),
                None => None,
            };
            if let Some((incoming, incoming_clock)) = &candidate {
                // The canonical writer already sorted messages. Let JS sort a
                // legacy unsorted array rather than allocating a second copy.
                if clock_order(clock, previous).is_lt() {
                    return None;
                }
                previous = clock;
                match clock_order(clock, Some(*incoming_clock)) {
                    Ordering::Equal if row.topic != incoming.topic => return None,
                    Ordering::Greater if cut == bytes.len() - 1 => cut = start,
                    _ => {}
                }
                duplicate |= row.event == incoming.event;
                latest = Some(row);
            } else {
                let rank = clock_order(clock, best_clock).then_with(|| {
                    if commands {
                        decimal_order(row.number, latest.as_ref().map_or(&[], |best| best.number))
                    } else {
                        Ordering::Equal
                    }
                });
                if latest.is_none() || rank.is_ge() {
                    best_clock = clock;
                    latest = Some(row);
                }
            }
            if commands {
                last_insertion = Some(row.number);
            }
            if end {
                break;
            }
        }
    }
    if let Some(row) = existing {
        return Some(Metadata::Existing(row));
    }
    // A new command's insertion order (last + 1) wins an equal anchor. If the
    // persisted order cannot prove that, keep the legacy comparator.
    if commands && !query.is_empty()
        && latest.zip(last_insertion).is_some_and(|(best, last)| decimal_order(best.number, last).is_gt())
    {
        return None;
    }
    Some(Metadata::Splice { cut: if duplicate { 0 } else { cut }, latest, last_insertion })
}

/// Plan a canonical snapshot splice (0 = fallback, 1 = no prior winner,
/// 2 = prior winner, 3 = existing invocation). Modes match the admission ABI;
/// query is a proposed message row or command invocation, empty for rank only.
/// Output is the cut (zero for duplicate), anchor/topic/last-insertion spans.
/// An existing command returns its original event ID in the anchor span.
///
/// # Safety
/// Input and query must be readable for their lengths. Output must be aligned,
/// writable for seven words and disjoint from those buffers. Nothing is retained.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn omp_head_dm_metadata_v1(
    input: *const u8,
    len: u32,
    query: *const u8,
    query_len: u32,
    mode: u32,
    output: *mut u32,
) -> u32 {
    let timeline = match mode {
        0 => Timeline::Numeric,
        1 => Timeline::SlackMessages,
        2 => Timeline::SlackCommands,
        _ => return 0,
    };
    if input.is_null() || query.is_null() || output.is_null() {
        return 0;
    }
    // SAFETY: the synchronous caller supplies live, non-aliasing buffers.
    let (bytes, query, output) = unsafe {
        (
            slice::from_raw_parts(input, len as usize),
            slice::from_raw_parts(query, query_len as usize),
            slice::from_raw_parts_mut(output, 7),
        )
    };
    let span = |value: Option<&[u8]>| {
        value.map_or([0, 0], |value| [(value.as_ptr() as usize - input as usize) as u32, value.len() as u32])
    };
    match metadata(bytes, query, timeline) {
        None => 0,
        Some(Metadata::Existing(row)) => {
            output[1..3].copy_from_slice(&span(Some(row.event)));
            output[3..5].copy_from_slice(&span(row.topic));
            3
        }
        Some(Metadata::Splice { cut, latest, last_insertion }) => {
            output[0] = cut as u32;
            output[5..7].copy_from_slice(&span(last_insertion));
            if let Some(row) = latest {
                output[1..3].copy_from_slice(&span(row.anchor));
                output[3..5].copy_from_slice(&span(row.topic));
                2
            } else {
                1
            }
        }
    }
}

// Return the first matching row but only after proving the entire JSON array.
fn first_topic<'a>(bytes: &'a [u8], topic: &[u8], commands: bool) -> Option<Option<&'a [u8]>> {
    let mut input = Snapshot(bytes);
    input.take(b"[")?;
    let mut matched = None;
    if input.0 != b"]" {
        loop {
            let start = input.0;
            let row = input.row(commands)?;
            if matched.is_none() && row.topic == Some(topic) {
                matched = Some(&start[..start.len() - input.0.len()]);
            }
            if input.0 == b"]" {
                break;
            }
            input.take(b",")?;
        }
    }
    Some(matched)
}

/// Select from one snapshot. Zero delegates to JS using the original bytes;
/// 1 is no winner, 2 is a topic, and 3 is the original event on a numeric tie.
/// The four output words are byte offset/length pairs for topic, then anchor
/// (2) or original event ID (3). Offset zero is null. Modes 3 and 4 find a
/// message or command by topic: 4 returns its whole row in the first span.
///
/// # Safety
/// `input` and `id` must be readable for their corresponding lengths, and
/// `output` must be aligned, writable for four words and not alias the input.
/// None of those buffers are retained.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn omp_head_dm_boundary_v1(
    input: *const u8,
    len: u32,
    id: *const u8,
    id_len: u32,
    mode: u32,
    output: *mut u32,
) -> u32 {
    if input.is_null() || id.is_null() || output.is_null() {
        return 0;
    }
    // SAFETY: Bun keeps the buffers valid, disjoint and aligned for this call.
    let (bytes, id, output) = unsafe {
        (
            slice::from_raw_parts(input, len as usize),
            slice::from_raw_parts(id, id_len as usize),
            slice::from_raw_parts_mut(output, 4),
        )
    };
    let span = |value: Option<&[u8]>| {
        value.map_or([0, 0], |value| {
            [
                (value.as_ptr() as usize - input as usize) as u32,
                value.len() as u32,
            ]
        })
    };
    let timeline = match mode {
        0 => Timeline::Numeric,
        1 => Timeline::SlackMessages,
        2 => Timeline::SlackCommands,
        3 | 4 => return match first_topic(bytes, id, mode == 4) {
            Some(Some(row)) => {
                output[..2].copy_from_slice(&span(Some(row)));
                4
            }
            Some(None) => 1,
            None => 0,
        },
        _ => return 0,
    };
    match select(bytes, id, timeline) {
        None => 0,
        Some(Selection::None) => 1,
        Some(Selection::Topic { topic, anchor }) => {
            output[..2].copy_from_slice(&span(topic));
            output[2..].copy_from_slice(&span(anchor));
            2
        }
        Some(Selection::Edit { event, topic }) => {
            output[..2].copy_from_slice(&span(topic));
            output[2..].copy_from_slice(&span(Some(event)));
            3
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{Boundary, Metadata, Selection, Timeline, metadata, select};

    #[test]
    fn metadata_preserves_message_splices_and_defers_noncanonical_numbers() {
        let snapshot = br#"[{"eventId":"a","messageId":"01","receivedAt":10,"topicId":"first"},{"eventId":"b","messageId":"3","receivedAt":11,"topicId":"latest"}]"#;
        let candidate = br#"{"eventId":"c","messageId":"1","receivedAt":1,"topicId":"first"}"#;
        let Some(Metadata::Splice {
            cut,
            latest: Some(Boundary { topic: Some(b"latest"), .. }),
            ..
        }) = metadata(snapshot, candidate, Timeline::Numeric) else {
            panic!("expected a splice after the equal clock");
        };
        assert!(snapshot[cut..].starts_with(br#"{"eventId":"b""#));
        let rounded = br#"[{"eventId":"a","messageId":"01","receivedAt":100000000000000001,"topicId":"first"}]"#;
        assert!(metadata(rounded, candidate, Timeline::Numeric).is_none());
        let conflicting = br#"{"eventId":"a","messageId":"1","receivedAt":1,"topicId":"different"}"#;
        assert!(metadata(snapshot, conflicting, Timeline::Numeric).is_none());
    }

    #[test]
    fn metadata_finds_the_first_invocation_and_ranks_the_last_command_tie() {
        let snapshot = br#"[{"eventId":"a","invocationId":"inv1","anchorMessageId":null,"insertionOrder":1,"topicId":"original"},{"eventId":"b","invocationId":"inv1","anchorMessageId":"1.10","insertionOrder":2,"topicId":"later"},{"eventId":"c","invocationId":"inv2","anchorMessageId":"01.1000","insertionOrder":2,"topicId":"latest"}]"#;
        assert!(matches!(metadata(snapshot, b"inv1", Timeline::SlackCommands),
            Some(Metadata::Existing(Boundary { event: b"a", topic: Some(b"original"), .. }))));
        assert!(matches!(metadata(snapshot, b"new", Timeline::SlackCommands),
            Some(Metadata::Splice { latest: Some(Boundary { event: b"c", .. }), last_insertion: Some(b"2"), .. })));
        assert!(metadata(&snapshot[..snapshot.len() - 1], b"inv1", Timeline::SlackCommands).is_none());
        let mut trailing_comma = snapshot[..snapshot.len() - 1].to_vec();
        trailing_comma.extend(b",]");
        assert!(metadata(&trailing_comma, b"inv1", Timeline::SlackCommands).is_none());
    }

    #[test]
    fn chooses_message_clock_and_original_event_without_reordering_rows() {
        let snapshot = br#"[{"eventId":"match","messageId":"005","receivedAt":9,"topicId":"first"},{"eventId":"newer","messageId":"5","receivedAt":8,"topicId":"second"},{"eventId":"older","messageId":"4","receivedAt":13,"topicId":null}]"#;
        assert!(matches!(
            select(snapshot, b"5", Timeline::Numeric),
            Some(Selection::Edit {
                event: b"match",
                topic: Some(b"first")
            })
        ));
        assert!(matches!(
            select(snapshot, b"6", Timeline::Numeric),
            Some(Selection::Topic {
                topic: None,
                anchor: Some(b"4")
            })
        ));
        assert!(select(&snapshot[..snapshot.len() - 1], b"5", Timeline::Numeric).is_none());
    }

    #[test]
    fn slack_admission_orders_fractional_ties_after_the_physical_message() {
        let snapshot = br#"[{"eventId":"null","invocationId":"inv0","anchorMessageId":null,"insertionOrder":8,"topicId":"before"},{"eventId":"a","invocationId":"inv1","anchorMessageId":"9007199254740993.1","insertionOrder":10,"topicId":"first"},{"eventId":"b","invocationId":"inv2","anchorMessageId":"09007199254740993.1000","insertionOrder":10,"topicId":"second"},{"eventId":"c","invocationId":"inv3","anchorMessageId":"9007199254740993.10","insertionOrder":9,"topicId":"third"}]"#;
        assert!(matches!(
            select(snapshot, b"9007199254740993.10", Timeline::SlackCommands),
            Some(Selection::Topic {
                topic: Some(b"before"),
                anchor: None
            })
        ));
        assert!(matches!(
            select(
                snapshot,
                b"9007199254740993.1000001",
                Timeline::SlackCommands
            ),
            Some(Selection::Topic {
                topic: Some(b"second"),
                ..
            })
        ));
    }
}
