//! Reduce ignored stock stream payloads before JS parses and settles the run.
use crate::topic_journal::quoted;

fn delta_len(row: &[u8]) -> Option<usize> {
    let rest =
        row.strip_prefix(br#"{"type":"message_update","assistantMessageEvent":{"type":""#)?;
    let rest = rest
        .strip_prefix(b"text_delta\",\"contentIndex\":")
        .or_else(|| rest.strip_prefix(b"thinking_delta\",\"contentIndex\":"))
        .or_else(|| rest.strip_prefix(b"toolcall_delta\",\"contentIndex\":"))?;
    let digits = rest.iter().take_while(|b| b.is_ascii_digit()).count();
    if digits == 0 || (digits > 1 && rest[0] == b'0') {
        return None;
    }
    let text = rest[digits..].strip_prefix(b",\"delta\":\"")?;
    let (end, _) = quoted(text, 0)?;
    text.get(end + 1..end + 4).filter(|s| *s == b"}}\n")?;
    Some(row.len() - text.len() + end + 4)
}

/// Keep the outer record (including later duplicate keys) and all JSON syntax.
/// The group consumer never reads the top-level messages array, even when a
/// later type field changes the event kind. Elide only long, valid string
/// contents within that array; malformed input must still fail JS parsing.
fn copy_history(bytes: &mut [u8], begin: usize, end: usize, mut written: usize) -> usize {
    const PREFIX: &[u8] = br#"{"type":"agent_end","messages":["#;
    let mut keep = begin;
    if end - begin >= 1024 && bytes[begin..end].starts_with(PREFIX) {
        let mut at = begin + PREFIX.len();
        let mut arrays = 1;
        while at < end && arrays != 0 {
            match bytes[at] {
                b'[' => arrays += 1,
                b']' => arrays -= 1,
                b'"' => {
                    let Some((close, _)) = quoted(&bytes[..end], at + 1) else {
                        break;
                    };
                    if close - at > 256 {
                        let len = at + 1 - keep;
                        if written != keep {
                            bytes.copy_within(keep..at + 1, written);
                        }
                        written += len;
                        keep = close;
                    }
                    at = close;
                }
                _ => (),
            }
            at += 1;
        }
    }
    if written != keep {
        bytes.copy_within(keep..end, written);
    }
    written + end - keep
}

fn compact(bytes: &mut [u8]) -> usize {
    // The original fatal UTF-8 decode examines the entire stream, even after
    // a refused event. Never erase evidence of an invalid sequence.
    if simdutf8::basic::from_utf8(bytes).is_err() {
        return bytes.len();
    }
    let (mut read, mut written) = (0, 0);
    while read < bytes.len() {
        if let Some(len) = delta_len(&bytes[read..]) {
            read += len;
            // Do not move a later BOM to the start of the TextDecoder input.
            if written == 0 {
                bytes[0] = b'\n';
                written = 1;
            }
        } else {
            let len = bytes[read..]
                .iter()
                .position(|&b| b == b'\n')
                .map_or(bytes.len() - read, |i| i + 1);
            written = copy_history(bytes, read, read + len, written);
            read += len;
        }
    }
    written
}

/// # Safety
/// The caller supplies an exclusively writable buffer of exactly `len` bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn omp_group_compact_deltas_v1(ptr: *mut u8, len: u32) -> u32 {
    if ptr.is_null() || len > 8 * 1024 * 1024 {
        return len;
    }
    // SAFETY: the JS caller owns the completed stdout buffer throughout this call.
    compact(unsafe { std::slice::from_raw_parts_mut(ptr, len as usize) }) as u32
}

#[cfg(test)]
mod tests {
    use super::compact;

    #[test]
    fn history_projection_never_changes_json_structure_or_outer_fields() {
        let long = "long ] } and quote \" and newline \n 한글 ".repeat(48);
        let make = |tail: &str| {
            format!(
                "{{\"type\":\"agent_end\",\"messages\":[{{\"a\":[{}]}}]{}\n",
                serde_json::to_string(&long).unwrap(),
                tail
            )
        };
        for tail in [
            ",\"isTerminal\":false}",
            ",\"type\":\"tool_execution_start\",\"toolName\":\"forbidden\"}",
            ",\"messages\":null}",
        ] {
            let input = make(tail);
            let mut buf = input.as_bytes().to_vec();
            let n = compact(&mut buf);
            assert!(n < input.len() / 2);
            assert_eq!(
                std::str::from_utf8(&buf[..n]).unwrap(),
                input.replace(&serde_json::to_string(&long).unwrap(), "\"\"")
            );
        }
        for bad in [
            make(",}"),
            make("}").replace("}]}", "}}]}"),
            make("}").replace("한글", "\\q"),
        ] {
            assert!(serde_json::from_str::<serde_json::Value>(&bad).is_err());
            let mut bytes = bad.into_bytes();
            let n = compact(&mut bytes);
            assert!(serde_json::from_slice::<serde_json::Value>(&bytes[..n]).is_err());
        }
    }

    #[test]
    fn group_delta_preserves_every_other_record_and_invalid_input() {
        let delta = br#"{"type":"message_update","assistantMessageEvent":{"type":"text_delta","contentIndex":0,"delta":"\uD800\n\""}}"#;
        let line = [delta.as_slice(), b"\n"].concat();
        let check = |mut data: Vec<u8>, want: &[u8]| {
            let n = compact(&mut data);
            assert_eq!(&data[..n], want);
        };
        for tail in [b"{}\n".as_slice(), b"\xef\xbb\xbf{}", b"[]", b"bad", b""] {
            check(
                [&line[..], &line, tail].concat(),
                &[b"\n".as_slice(), tail].concat(),
            );
        }
        for changed in [
            String::from_utf8_lossy(delta).replace(":0,", ":01,"),
            String::from_utf8_lossy(delta).replace("\\uD800", "\\x00"),
            String::from_utf8_lossy(delta).replace("}}", "},\"type\":\"tool_execution_start\"}"),
        ] {
            let raw = [changed.as_bytes(), b"\n"].concat();
            check(raw.clone(), &raw);
        }
        let malformed = [&line[..], b"\xff"].concat();
        check(malformed.clone(), &malformed);
        check(delta.to_vec(), delta);
    }
}
