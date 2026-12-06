//! Compact check-run and status evidence from complete `gh api --slurp` responses.
use std::{borrow::Cow, collections::HashMap, fmt, slice};

use serde::{
    Deserialize, Deserializer, Serialize, Serializer,
    de::{MapAccess, Visitor, value::MapAccessDeserializer},
};

// Serde structs also accept positional arrays; GitHub wire rows must be objects.
struct Object<T>(T);

impl<'de, T: Deserialize<'de>> Deserialize<'de> for Object<T> {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct ObjectVisitor<T>(std::marker::PhantomData<T>);
        impl<'de, T: Deserialize<'de>> Visitor<'de> for ObjectVisitor<T> {
            type Value = Object<T>;
            fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
                formatter.write_str("a JSON object")
            }
            fn visit_map<A: MapAccess<'de>>(self, map: A) -> Result<Self::Value, A::Error> {
                T::deserialize(MapAccessDeserializer::new(map)).map(Object)
            }
        }
        deserializer.deserialize_map(ObjectVisitor(std::marker::PhantomData))
    }
}

#[derive(Deserialize, Serialize)]
struct Text<'a>(#[serde(borrow)] Cow<'a, str>);

// Unlike an optional object property, every nullable field is required on the wire.
#[derive(Deserialize, Serialize)]
struct Nullable<T>(Option<T>);

#[derive(Deserialize)]
struct Check<'a> {
    id: u64,
    #[serde(borrow)]
    head_sha: Text<'a>,
    #[serde(borrow)]
    status: Text<'a>,
    #[serde(borrow)]
    conclusion: Nullable<Text<'a>>,
    #[serde(borrow)]
    started_at: Nullable<Text<'a>>,
    #[serde(borrow)]
    completed_at: Nullable<Text<'a>>,
    #[serde(borrow)]
    name: Text<'a>,
    #[serde(borrow)]
    html_url: Nullable<Text<'a>>,
}

#[derive(Deserialize)]
struct CheckPage<'a> {
    total_count: usize,
    #[serde(borrow)]
    check_runs: Vec<Object<Check<'a>>>,
}

#[derive(Deserialize)]
struct Status<'a> {
    id: u64,
    #[serde(borrow)]
    context: Text<'a>,
    #[serde(borrow)]
    state: Text<'a>,
    #[serde(borrow)]
    target_url: Nullable<Text<'a>>,
    #[serde(rename = "created_at", borrow)]
    _created_at: Text<'a>,
}

fn safe_id(id: u64) -> bool {
    (1..=9_007_199_254_740_991).contains(&id)
}

fn checks(input: &[u8], head: &[u8]) -> Option<Vec<u8>> {
    let pages: Vec<Object<CheckPage<'_>>> = serde_json::from_slice(input).ok()?;
    let total = pages.first()?.0.total_count;
    let mut runs = Vec::new();
    for Object(page) in pages {
        if page.total_count != total {
            return None;
        }
        for Object(run) in page.check_runs {
            if !safe_id(run.id)
                || run.head_sha.0.as_bytes() != head
                || !matches!(
                    run.status.0.as_ref(),
                    "queued" | "in_progress" | "completed" | "waiting" | "requested" | "pending"
                )
                || run.conclusion.0.as_ref().is_some_and(|c| {
                    !matches!(
                        c.0.as_ref(),
                        "success"
                            | "failure"
                            | "neutral"
                            | "cancelled"
                            | "skipped"
                            | "timed_out"
                            | "action_required"
                            | "stale"
                            | "startup_failure"
                    )
                })
            {
                return None;
            }
            runs.push(run);
        }
    }
    if runs.len() != total {
        return None;
    }
    runs.sort_unstable_by_key(|run| run.id);
    if runs.windows(2).any(|pair| pair[0].id == pair[1].id) {
        return None;
    }
    let batches = runs.iter().map(|run| {
        let failure = (run.status.0 == "completed"
            && run
                .conclusion
                .0
                .as_ref()
                .is_some_and(|c| !matches!(c.0.as_ref(), "success" | "neutral" | "skipped")))
        .then_some((&run.name, &run.html_url));
        (
            run.id,
            &run.status,
            &run.started_at,
            &run.completed_at,
            &run.conclusion,
            failure,
        )
    });
    let mut output = Vec::new();
    serde_json::Serializer::new(&mut output)
        .collect_seq(batches)
        .ok()?;
    Some(output)
}

fn statuses(input: &[u8]) -> Option<Vec<u8>> {
    let pages: Vec<Vec<Object<Status<'_>>>> = serde_json::from_slice(input).ok()?;
    if pages.is_empty() {
        return None;
    }
    let mut positions = HashMap::<_, usize>::new();
    let mut latest: Vec<&Status<'_>> = Vec::new();
    for Object(status) in pages.iter().flatten() {
        if !safe_id(status.id)
            || !matches!(
                status.state.0.as_ref(),
                "error" | "failure" | "pending" | "success"
            )
        {
            return None;
        }
        let position = *positions
            .entry(status.context.0.as_ref())
            .or_insert(latest.len());
        if position == latest.len() {
            latest.push(status);
        } else if latest[position].id < status.id {
            latest[position] = status;
        }
    }
    let batches = latest.iter().map(|status| {
        let failure = matches!(status.state.0.as_ref(), "error" | "failure")
            .then_some((&status.context, &status.target_url));
        (status.id, &status.state, failure)
    });
    let mut output = Vec::new();
    serde_json::Serializer::new(&mut output)
        .collect_seq(batches)
        .ok()?;
    Some(output)
}

/// Compact the input in place after validation. Zero leaves it untouched and
/// defers to the original JS parser (including its validation error).
/// With a nonempty `head` this reads check runs; otherwise it reads statuses.
///
/// # Safety
/// `data` must be exclusively writable for `len` bytes, and `head`, if nonempty,
/// must be readable for `head_len` bytes and disjoint from `data` until return.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn omp_head_pr_ci_inplace_v1(
    data: *mut u8,
    len: u32,
    head: *const u8,
    head_len: u32,
) -> u32 {
    if data.is_null() || (head.is_null() && head_len != 0) {
        return 0;
    }
    // SAFETY: the caller pins its input and head buffers during this call.
    let input = unsafe { slice::from_raw_parts(data, len as usize) };
    let result = if head_len == 0 {
        statuses(input)
    } else {
        // SAFETY: `head` points to `head_len` readable bytes when nonempty.
        let head = unsafe { slice::from_raw_parts(head, head_len as usize) };
        checks(input, head)
    };
    let Some(result) = result else {
        return 0;
    };
    if result.len() > len as usize {
        return 0;
    }
    // SAFETY: no borrow of the input remains in the owned result, its
    // allocation is disjoint, and the caller's buffer has room for the prefix.
    unsafe { data.copy_from_nonoverlapping(result.as_ptr(), result.len()) };
    result.len() as u32
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn inplace_projection_writes_only_the_successful_prefix() {
        for (wire, expected) in [
            (br#"[{"total_count":0,"check_runs":[]}]"#.as_slice(), b"[]".as_slice()),
            (br#"[{"total_count":1,"check_runs":[]}]"#, b""),
        ] {
            let mut bytes = wire.to_vec();
            // SAFETY: both slices are live, disjoint, and have the given sizes.
            let n = unsafe {
                omp_head_pr_ci_inplace_v1(bytes.as_mut_ptr(), wire.len() as u32, b"h".as_ptr(), 1)
            } as usize;
            assert_eq!(&bytes[..n], expected);
            assert_eq!(&bytes[n..], &wire[n..]);
        }
    }

    #[test]
    fn empty_pages_and_nonobject_rows() {
        assert_eq!(
            checks(br#"[{"total_count":0,"check_runs":[]}]"#, b"head").as_deref(),
            Some(b"[]".as_slice())
        );
        assert!(checks(br#"[[0,[]]]"#, b"head").is_none());
        assert!(statuses(br#"[[[1,"build","success",null,""]]]"#).is_none());
        assert!(statuses(b"[]").is_none());
    }

    #[test]
    fn latest_status_retains_original_context_position_and_equal_id_winner() {
        let input =
            br#"[[{"id":3,"context":"a","state":"failure","target_url":null,"created_at":""},
            {"id":5,"context":"b","state":"pending","target_url":null,"created_at":""}],
            [{"id":4,"context":"a","state":"success","target_url":null,"created_at":""},
            {"id":4,"context":"a","state":"pending","target_url":null,"created_at":""}]]"#;
        assert_eq!(
            statuses(input).as_deref(),
            Some(br#"[[4,"success",null],[5,"pending",null]]"#.as_slice())
        );
    }

    #[test]
    fn required_nullables_and_duplicate_or_noncanonical_numbers_defer() {
        assert!(
            statuses(br#"[[{"id":1,"context":"a","state":"success","created_at":""}]]"#).is_none()
        );
        assert!(statuses(br#"[[{"id":1,"id":2,"context":"a","state":"success","target_url":null,"created_at":""}]]"#).is_none());
        assert!(statuses(br#"[[{"id":1e0,"context":"a","state":"success","target_url":null,"created_at":""}]]"#).is_none());
        assert!(statuses(br#"[[{"id":1,"context":"\ud800","state":"success","target_url":null,"created_at":""}]]"#).is_none());
    }
}
