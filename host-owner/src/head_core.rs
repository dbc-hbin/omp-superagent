//! In-process HEAD queries. No filesystem access, SQLite connection or retained session state.
use std::slice;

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
