//! In-process HEAD queries. No filesystem access, SQLite connection or retained session state.
use std::{borrow::Cow, collections::BTreeSet, slice};

use serde::Deserialize;
use serde_json::Value;

mod dm_timeline;
mod git_index;
mod mount_candidates;
mod group_deltas;
#[path = "../../native-journal/object-end.rs"]
mod object_end;
mod pr_ci;
mod pr_patch;
mod topic_journal;

/// Frame one object, without validating JSON. Zero means no closing brace.
///
/// # Safety
/// `input` must point to `len` readable bytes for the duration of this call.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn omp_head_object_end_v1(input: *const u8, len: u32) -> u32 {
    if input.is_null() || len == 0 {
        return 0;
    }
    // SAFETY: the caller keeps its Buffer alive throughout this synchronous scan.
    let bytes = unsafe { slice::from_raw_parts(input, len as usize) };
    // The offset cannot exceed the u32 input length.
    object_end::ObjectEnd::default().scan(bytes).unwrap_or(0) as u32
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EntryKind<'a> {
    #[serde(rename = "type", borrow)]
    kind: Cow<'a, str>,
    #[serde(borrow)]
    custom_type: Option<Cow<'a, str>>,
}

// JSON.parse represents numbers as doubles. Only emit keys when their JS
// number-to-string spelling is unambiguous; other inputs stay with stock.
fn safe_integer(value: &Value) -> Option<i64> {
    let n = value.as_f64()?;
    (n.fract() == 0.0 && n.abs() <= 9_007_199_254_740_991.0).then_some(n as i64)
}

fn completion_index(input: &[u8]) -> Option<Vec<u8>> {
    let text = std::str::from_utf8(input).ok()?;
    let mut keys: [BTreeSet<String>; 3] = Default::default();
    let mut generation_blocked = false;
    for line in text.split('\n') {
        if line.bytes().all(|b| matches!(b, b' ' | b'\t' | b'\r')) {
            continue;
        }
        // A multi-line value or malformed line needs the SDK's recovery grammar.
        let entry: EntryKind = serde_json::from_str(line).ok()?;
        if entry.kind != "custom_message"
            || entry.custom_type.as_deref() != Some("launch-completion")
        {
            continue;
        }
        let entry: Value = serde_json::from_str(line).ok()?;
        let Some(rows) = entry["details"]["daemons"].as_array() else {
            continue;
        };
        for row in rows {
            if row.is_null() {
                generation_blocked = true;
                continue;
            }
            let group = match row["state"].as_str() {
                Some("exited") => 1,
                Some("failed") => 2,
                _ => continue,
            };
            let owner = row["owner"].as_str()?;
            let id = row["id"].as_str()?;
            let generation = match row.get("generation") {
                None => None,
                Some(Value::String(g)) if !g.is_empty() => Some(g.as_str()),
                Some(_) => continue,
            };
            let started = safe_integer(&row["startedAt"])?;
            let restarts = safe_integer(&row["restartCount"])?;
            let exited = safe_integer(&row["exitedAt"])?;
            keys[group].insert(
                serde_json::to_string(&(
                    owner,
                    id,
                    generation,
                    started.to_string(),
                    restarts.to_string(),
                    exited.to_string(),
                ))
                .ok()?,
            );
            if !generation_blocked {
                keys[0].insert(
                    serde_json::to_string(&(owner, id, generation, started, restarts)).ok()?,
                );
            }
        }
    }
    serde_json::to_vec(&keys).ok()
}

/// Return the required output size, writing only if it fits. Zero means defer
/// to stock with the same input; never return a partly verified index.
///
/// # Safety
/// The caller must keep `len` input bytes and `capacity` writable output bytes
/// valid and non-overlapping for this synchronous call. Neither pointer is retained.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn omp_head_completion_index_v1(
    input: *const u8,
    len: u32,
    output: *mut u8,
    capacity: u32,
) -> i32 {
    if (input.is_null() && len != 0) || (output.is_null() && capacity != 0) {
        return 0;
    }
    // SAFETY: the binding pins the source Buffer for the entire call.
    let input = if len == 0 {
        &[]
    } else {
        unsafe { slice::from_raw_parts(input, len as usize) }
    };
    let Some(index) = completion_index(input) else {
        return 0;
    };
    let Ok(size) = i32::try_from(index.len()) else {
        return 0;
    };
    if index.len() <= capacity as usize {
        // SAFETY: capacity was checked; the output Buffer does not alias input.
        unsafe { std::ptr::copy_nonoverlapping(index.as_ptr(), output, index.len()) };
    }
    size
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn short_output_does_not_publish_a_partial_index() {
        let text = br#"{"type":"session","id":"one"}"#;
        let mut output = [0xFF; 32];
        let call = |buf: &mut [u8]| {
            // SAFETY: both slices live through the call and do not overlap.
            unsafe {
                omp_head_completion_index_v1(
                    text.as_ptr(),
                    text.len() as u32,
                    buf.as_mut_ptr(),
                    buf.len() as u32,
                )
            }
        };
        let needed = call(&mut output[..4]);
        assert_eq!(needed, 10);
        assert_eq!(output, [0xFF; 32]);
        assert_eq!(call(&mut output), needed);
        assert_eq!(&output[..10], b"[[],[],[]]");
        assert_eq!(&output[10..], &[0xFF; 22]);
    }

    #[test]
    fn ambiguous_records_invalidate_preceding_evidence() {
        let valid = br#"{"type":"custom_message","customType":"launch-completion","details":{"daemons":[{"owner":"a","id":"b","state":"failed","startedAt":0,"restartCount":1,"exitedAt":5}]}}"#;
        let mut data = valid.to_vec();
        assert!(completion_index(&data).is_some());
        data.extend_from_slice(b"\n{\"type\":\"message\",\"text\":\"");
        assert!(completion_index(&data).is_none());
        data.extend_from_slice(b"\xff\"}");
        assert!(completion_index(&data).is_none());
    }
}
