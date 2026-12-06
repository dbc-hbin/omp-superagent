//! Batch lexical prefilter for already validated POSIX mount points. No mount
//! ownership, filesystem identity, or overlap verdict is decided here.
use std::slice;

fn contains(root: &[u8], path: &[u8]) -> bool {
    root == b"/" || root == path || (path.get(root.len()) == Some(&b'/') && path.starts_with(root))
}

fn candidates(points: &[u8], ends: &[u32], query: &[u8], out: &mut [u32]) -> Option<usize> {
    let (mut begin, mut count) = (0, 0);
    for (index, &end) in ends.iter().enumerate() {
        let point = points.get(begin..end as usize)?;
        if contains(point, query) || contains(query, point) {
            out[count] = index as u32;
            count += 1;
        }
        begin = end as usize;
    }
    (begin == points.len()).then_some(count)
}

/// Return count + 1, or zero to use the unfiltered table. Indices remain in
/// original mountinfo order, including duplicate or covered mount points.
///
/// # Safety
/// JS supplies live buffers of the declared lengths for this synchronous call.
/// The two u32 buffers have `count` aligned entries, and output is exclusive.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn omp_worker_mount_candidates_v1(
    points: *const u8,
    len: u32,
    ends: *const u32,
    count: u32,
    query: *const u8,
    query_len: u32,
    output: *mut u32,
) -> u32 {
    if points.is_null() || ends.is_null() || query.is_null() || output.is_null() || count > 4096 {
        return 0;
    }
    // SAFETY: buffers do not alias output and are retained by the caller.
    let (points, ends, query, out) = unsafe {
        (
            slice::from_raw_parts(points, len as usize),
            slice::from_raw_parts(ends, count as usize),
            slice::from_raw_parts(query, query_len as usize),
            slice::from_raw_parts_mut(output, count as usize),
        )
    };
    candidates(points, ends, query, out).map_or(0, |n| n as u32 + 1)
}

#[cfg(test)]
mod tests {
    use super::candidates;
    #[test]
    fn preserves_component_boundaries_order_and_duplicates() {
        let points = ["/", "/대상/child", "/대상-other", "/대상", "/대상", "/etc"];
        let mut end = 0;
        let ends = points.map(|s| {
            end += s.len() as u32;
            end
        });
        let text = points.concat();
        let mut out = [0; 6];
        assert_eq!(
            candidates(text.as_bytes(), &ends, "/대상".as_bytes(), &mut out),
            Some(4)
        );
        assert_eq!(&out[..4], &[0, 1, 3, 4]);
        assert_eq!(candidates(b"/", &[2], b"/", &mut out), None);
        assert_eq!(candidates(b"/a", &[1], b"/a", &mut out), None);
    }
}
