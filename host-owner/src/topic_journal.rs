use std::slice;

const MIN_TOKEN: usize = 1024;
const SNIFF_BYTES: usize = 256 * 1024;
const MAX_JOURNAL: usize = 16 * 1024 * 1024;
const SPAN_WORDS: usize = 5;

fn horizontal(byte: u8) -> bool {
    matches!(byte, b' ' | b'\t' | b'\r')
}

/// The artifact smoke test uses this to verify that release builds include Zig.
#[unsafe(no_mangle)]
pub extern "C" fn omp_head_topic_fast_ascii_v1() -> u32 {
    u32::from(cfg!(feature = "zig-scan"))
}

#[cfg(any(not(feature = "zig-scan"), test))]
fn first_special(word: u64) -> usize {
    const LOW: u64 = 0x0101_0101_0101_0101;
    const HIGH: u64 = LOW * 128;
    // A borrow can flag a later byte, but never precedes the first hit. Use
    // little-endian words so that trailing_zeros locates that exact byte.
    let quote = word ^ (LOW * u64::from(b'"'));
    let slash = word ^ (LOW * u64::from(b'\\'));
    let control = word.wrapping_sub(LOW * 32) & !word;
    let found = (quote.wrapping_sub(LOW) & !quote | slash.wrapping_sub(LOW) & !slash | control) & HIGH;
    found.trailing_zeros() as usize / 8
}

#[cfg(feature = "zig-scan")]
pub(super) fn quoted(bytes: &[u8], at: usize) -> Option<(usize, bool)> {
    unsafe extern "C" {
        fn omp_topic_string(bytes: *const u8, len: u32) -> u32;
    }
    let tail = &bytes[at..];
    // SAFETY: the journal limit fits in u32; Zig only reads this borrowed slice.
    let result = unsafe { omp_topic_string(tail.as_ptr(), tail.len() as u32) };
    (result != 0).then(|| (at + (result & 0x7fff_ffff) as usize - 1, result >> 31 == 0))
}

#[cfg(not(feature = "zig-scan"))]
pub(super) use portable_quoted as quoted;

#[cfg(any(not(feature = "zig-scan"), test))]
pub(super) fn portable_quoted(bytes: &[u8], mut at: usize) -> Option<(usize, bool)> {
    let mut elidable = true;
    loop {
        if let Some(block) = bytes.get(at..at + 8).and_then(|b| b.try_into().ok()) {
            let skip = first_special(u64::from_le_bytes(block));
            at += skip;
            if skip == 8 {
                continue;
            }
        }
        match *bytes.get(at)? {
            b'"' => return Some((at, elidable)),
            b'\\' => {
                at += 1;
                match *bytes.get(at)? {
                    b'"' | b'\\' | b'/' | b'b' | b'f' | b'n' | b'r' | b't' => {}
                    b'u' => {
                        if !bytes.get(at + 1..at + 5)?.iter().all(u8::is_ascii_hexdigit) {
                            return None;
                        }
                        // Keep escaped UTF-16 code units for the SDK, including lone surrogates.
                        elidable = false;
                        at += 4;
                    }
                    _ => return None,
                }
            }
            b if b < b' ' => return None,
            _ => {}
        }
        at += 1;
    }
}

// Recognize complete stock text blocks, not arbitrary nested JSON. A sequence
// of small blocks can account for most of a row without a single long string.
fn text_blocks_end(bytes: &[u8], start: usize) -> Option<usize> {
    const BLOCK: &[u8] = br#"{"type":"text","text":""#;
    let mut at = start;
    loop {
        if !bytes.get(at..)?.starts_with(BLOCK) {
            return None;
        }
        let text = at + BLOCK.len();
        // Long individual strings already have their own span.
        let limit = bytes.len().min(text + MIN_TOKEN);
        let (end, elidable) = quoted(&bytes[..limit], text)?;
        if !elidable || bytes.get(end + 1) != Some(&b'}') {
            return None;
        }
        at = end + 2;
        match bytes.get(at)? {
            b',' => at += 1,
            b']' if at - start >= MIN_TOKEN => return Some(at),
            _ => return None,
        }
    }
}

fn spans(bytes: &[u8], capacity: usize) -> Option<Vec<u32>> {
    if capacity <= SPAN_WORDS {
        return None;
    }
    let mut words = vec![0];
    let mut row = 0;
    let mut at = 0;
    let mut saved = 0;
    while at < bytes.len() {
        let line_start = at;
        let first_span = words.len();
        while bytes.get(at).is_some_and(|&b| horizontal(b)) {
            at += 1;
        }
        // One framed object per physical line. Blank/prefixed/multi-line input
        // stays with stock JSONL recovery, as does any unproved string extent.
        if *bytes.get(at)? != b'{' {
            return None;
        }
        at += 1;
        let mut depth = 1usize;
        while depth != 0 {
            let mut interval = None;
            match *bytes.get(at)? {
                b'\n' => return None,
                b'{' => depth += 1,
                b'}' => depth -= 1,
                b'[' if row >= 2 && bytes[..at].ends_with(br#""content":"#) => {
                    if let Some(end) = text_blocks_end(bytes, at + 1) {
                        interval = Some((at + 1, end));
                        at = end;
                    }
                }
                b'"' => {
                    let start = at + 1;
                    let (end, elidable) = quoted(bytes, start)?;
                    if row >= 2 && elidable && end - start >= MIN_TOKEN {
                        let mut next = end + 1;
                        while bytes.get(next).is_some_and(|&b| horizontal(b)) {
                            next += 1;
                        }
                        // A key must stay byte-identical, including unrecognized keys.
                        if bytes.get(next) != Some(&b':') {
                            interval = Some((start, end));
                        }
                    }
                    at = end;
                }
                _ => {}
            }
            if let Some((start, end)) = interval {
                if words.len() + SPAN_WORDS > capacity {
                    return None;
                }
                words.extend([start as u32, end as u32, line_start as u32, 0, row]);
                saved += end - start;
            }
            at += 1;
        }
        while bytes.get(at).is_some_and(|&b| horizontal(b)) {
            at += 1;
        }
        if *bytes.get(at)? != b'\n' {
            return None;
        }
        for span in words[first_span..].as_chunks_mut::<SPAN_WORDS>().0 {
            span[3] = at as u32;
        }
        at += 1;
        row += 1;
        // Don't scan an entire non-payload-heavy journal before declining.
        if bytes.len() > SNIFF_BYTES && at >= SNIFF_BYTES && saved < at / 2 {
            return None;
        }
    }
    if saved < bytes.len() / 2 || words.len() == 1 {
        return None;
    }
    // The JS replacement decoder must own non-UTF-8 journals, including bytes
    // inside proposed elisions. Avoid validating twice on a declined scan.
    simdutf8::basic::from_utf8(bytes).ok()?;
    words[0] = row;
    Some(words)
}

/// Report spans inside long JSON strings or complete arrays of text blocks. This only
/// frames tokens; the SDK still parses the journal and chooses its active leaf.
/// Output words: physical row count, then (start, end, row_start, row_end, row).
/// Zero means use the original journal without edits.
///
/// # Safety
/// `input` must point to `len` readable bytes and `output` to `capacity` writable
/// aligned u32s; neither can alias the other and neither pointer is retained.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn omp_head_topic_journal_spans_v1(
    input: *const u8,
    len: u32,
    output: *mut u32,
    capacity: u32,
) -> u32 {
    if input.is_null() || output.is_null() || len as usize > MAX_JOURNAL || capacity == 0 {
        return 0;
    }
    // SAFETY: the caller supplies a live Buffer for the synchronous scan.
    let input = unsafe { slice::from_raw_parts(input, len as usize) };
    let Some(words) = spans(input, capacity as usize) else {
        return 0;
    };
    // SAFETY: capacity was checked before adding each span and the buffers do not alias.
    unsafe { std::ptr::copy_nonoverlapping(words.as_ptr(), output, words.len()) };
    words.len() as u32
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dense_text_blocks_form_one_restorable_span() {
        let block = format!(r#"{{"type":"text","text":"{}"}}"#, r#"한글 \n \" []"#.repeat(12));
        let contents = vec![block.as_str(); 12].join(",");
        let row = format!("{{\"content\":[{contents}]}}\n");
        let input = ["{}\n{}\n", &row].concat();
        let words = spans(input.as_bytes(), 6).unwrap();
        assert_eq!(words.len(), 6);
        assert_eq!(&input[words[1] as usize..words[2] as usize], contents);
        assert_eq!(&input[words[3] as usize..=words[4] as usize], row);
        assert_eq!(words[5], 2);
        for bad in [input.replace("},{", "},,{"), input.replace(r#"\n"#, r#"\q"#),
            input.replace(r#"\n"#, r#"\uD800"#), input.replace("]}", ",]}")] {
            assert!(spans(bad.as_bytes(), 6).is_none());
        }
    }

    #[cfg(feature = "zig-scan")]
    #[test]
    fn zig_matches_portable_for_bytes_escapes_and_truncations() {
        for pad in 0..32 {
            let mut text = vec![0xff; pad];
            for suffix in [br#"\uD800\\""#.as_slice(), br#"\"\/\b\f\n\r\t""#, br#"\u00Az""#] {
                text.truncate(pad);
                text.extend_from_slice(suffix);
                for end in 0..=text.len() {
                    assert_eq!(quoted(&text[..end], 0), portable_quoted(&text[..end], 0));
                }
            }
            for b in 0..=255 {
                text.truncate(pad);
                text.extend_from_slice(&[b, b'"']);
                assert_eq!(quoted(&text, 0), portable_quoted(&text, 0));
            }
        }
    }

    #[test]
    fn invalid_utf8_inside_an_elided_value_defers_to_the_original_decoder() {
        let prefix = b"{}\n{}\n{\"text\":\"";
        for sample in ["한글🙂".as_bytes(), &[0xc0, 0x80], &[0xed, 0xa0, 0x80], &[0xf4, 0x90, 0x80, 0x80], &[0xf0, 0x9f]] {
            // Cross a SIMD block boundary inside a long, otherwise eligible value.
            let mut input = prefix.to_vec();
            input.resize(2047, b'x');
            input.extend_from_slice(sample);
            input.extend_from_slice(b"\"}\n");
            assert_eq!(spans(&input, 6).is_some(), std::str::from_utf8(&input).is_ok());
        }
    }

    #[test]
    fn first_special_preserves_exact_byte_order() {
        for byte in 0..=255 {
            for index in 0..8 {
                let mut bytes = [b'x'; 8];
                bytes[index] = byte;
                let expected = if byte < b' ' || matches!(byte, b'"' | b'\\') {
                    index
                } else {
                    8
                };
                assert_eq!(first_special(u64::from_le_bytes(bytes)), expected);
                // Adjacent near-matches may be flagged by a borrow, but not
                // before the actual escape, quote, or disallowed control.
                bytes[(index + 1) % 8] = b' ';
                assert_eq!(first_special(u64::from_le_bytes(bytes)), expected);
            }
        }
    }

    #[test]
    fn span_covers_only_the_string_value_and_accompanies_its_original_row() {
        let prefix = b"{\"type\":\"title\"}\n{\"type\":\"session\"}\r\n";
        let body = format!("{{\"text\":\"{}\"}}\r\n", "{} 수집🙂 \\n\\\"\\\\".repeat(1024));
        let bytes = [prefix, body.as_bytes()].concat();
        let mut output = [0xDEADBEEF; 8];
        let scan = |buffer: &mut [u32]| {
            // SAFETY: both allocations live through the call and do not alias.
            unsafe {
                omp_head_topic_journal_spans_v1(
                    bytes.as_ptr(),
                    bytes.len() as u32,
                    buffer.as_mut_ptr(),
                    buffer.len() as u32,
                )
            }
        };
        assert_eq!(scan(&mut output[..5]), 0);
        assert_eq!(output, [0xDEADBEEF; 8]);
        assert_eq!(scan(&mut output), 6);
        assert_eq!(output[0], 3);
        let [start, end, row_start, row_end, row] = output[1..6].try_into().unwrap();
        assert_eq!(&bytes[start as usize..end as usize], &body.as_bytes()[9..body.len() - 4]);
        assert_eq!(&bytes[row_start as usize..row_end as usize], &body.as_bytes()[..body.len() - 1]);
        assert_eq!(row, 2);
        assert_eq!(output[6..], [0xDEADBEEF; 2]);
    }

    #[test]
    fn refuses_ambiguous_extents_and_never_elides_a_key_or_escaped_code_unit() {
        let long = "x".repeat(8192);
        let small = b"{}\n{}\n";
        for candidate in [
            format!("{{\"{long}\":0}}\n"),
            format!("{{\"text\":\"{long}\\uD800\"}}\n"),
            format!("{{\"text\":\"{long}\\q\"}}\n"),
            format!("{{\"text\":\"{long}\n\"}}\n"),
            format!("{{\n\"text\":\"{long}\"}}\n"),
            format!("{{\"text\":\"{long}\"}}{{}}\n"),
            format!("{{\"text\":\"{long}\"}}\n\n"),
        ] {
            assert!(spans(&[small, candidate.as_bytes()].concat(), 64).is_none());
        }
    }
}
