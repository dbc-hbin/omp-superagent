//! Compare a bounded, already fetched patch to the two verified blob texts.
use std::slice;

const NO_NEWLINE: &str = "\\ No newline at end of file";

fn decimal(text: &mut &str) -> Option<usize> {
    let end = text
        .find(|c: char| !c.is_ascii_digit())
        .unwrap_or(text.len());
    if end == 0 {
        return None;
    }
    let (digits, rest) = text.split_at(end);
    *text = rest;
    // Leading zeros are legal. Anything beyond usize cannot occur in these blobs.
    let digits = digits.trim_start_matches('0');
    Some(if digits.is_empty() {
        0
    } else {
        digits.parse().unwrap_or(usize::MAX)
    })
}

fn range(text: &mut &str) -> Option<(usize, usize)> {
    let start = decimal(text)?;
    let count = match text.strip_prefix(',') {
        Some(rest) => {
            *text = rest;
            decimal(text)?
        }
        None => 1,
    };
    Some((start.checked_sub(usize::from(count != 0))?, count))
}

fn header(line: &str) -> Option<((usize, usize), (usize, usize))> {
    let mut left = line.strip_prefix("@@ -")?;
    let old = range(&mut left)?;
    let mut right = left.strip_prefix(" +")?;
    let new = range(&mut right)?;
    let suffix = right.strip_prefix(" @@")?;
    // JavaScript's non-multiline $ requires the true end; dot omits these terminators.
    if !suffix.is_empty()
        && (!suffix.starts_with(' ') || suffix.contains(['\r', '\u{2028}', '\u{2029}']))
    {
        return None;
    }
    Some((old, new))
}

fn skip_unchanged(old: &mut &str, new: &mut &str, count: usize) -> Option<()> {
    if count == 0 {
        return Some(());
    }
    // Equal whole-line spans contain the same number of lines; find one endpoint
    // and compare the other span directly. An unterminated line must reach EOF on both sides.
    let span = match old.match_indices('\n').nth(count - 1) {
        Some((end, _)) => &old[..end + 1],
        None if old.split_inclusive('\n').count() == count => {
            if *old != *new {
                return None;
            }
            *old = "";
            *new = "";
            return Some(());
        }
        _ => return None,
    };
    *new = new.strip_prefix(span)?;
    *old = &old[span.len()..];
    Some(())
}

fn consume_line(text: &mut &str, payload: &str, has_newline: bool) -> Option<()> {
    let rest = text.strip_prefix(payload)?;
    *text = if has_newline {
        rest.strip_prefix('\n')?
    } else {
        if !rest.is_empty() || payload.is_empty() {
            return None;
        }
        rest
    };
    Some(())
}

fn complete_patch(patch: &str, mut old: &str, mut new: &str) -> Option<(usize, usize)> {
    let mut lines = patch
        .strip_suffix('\n')
        .unwrap_or(patch)
        .split('\n')
        .peekable();
    let (mut old_pos, mut new_pos) = (0_usize, 0_usize);
    let (mut old_left, mut new_left) = (0_usize, 0_usize);
    let (mut added, mut removed) = (0, 0);
    let (mut has_hunk, mut previous_was_line) = (false, false);
    while let Some(line) = lines.next() {
        if line.starts_with('@') {
            let ((old_offset, old_count), (new_offset, new_count)) = header(line)?;
            if old_left != 0
                || new_left != 0
                || (old_count == 0 && new_count == 0)
                || old_offset.saturating_add(old_count) > old_pos + old.len()
                || new_offset.saturating_add(new_count) > new_pos + new.len()
            {
                return None;
            }
            let skip = old_offset.checked_sub(old_pos)?;
            if skip != new_offset.checked_sub(new_pos)? {
                return None;
            }
            skip_unchanged(&mut old, &mut new, skip)?;
            (old_pos, new_pos) = (old_offset, new_offset);
            (old_left, new_left) = (old_count, new_count);
            has_hunk = true;
            previous_was_line = false;
        } else if line == NO_NEWLINE && previous_was_line {
            previous_was_line = false;
        } else {
            let sign = *line.as_bytes().first()?;
            if !has_hunk || !matches!(sign, b' ' | b'+' | b'-') {
                return None;
            }
            let payload = &line[1..];
            let has_newline = lines.peek() != Some(&NO_NEWLINE);
            if sign != b'+' {
                old_left = old_left.checked_sub(1)?;
                consume_line(&mut old, payload, has_newline)?;
                old_pos += 1;
            }
            if sign != b'-' {
                new_left = new_left.checked_sub(1)?;
                consume_line(&mut new, payload, has_newline)?;
                new_pos += 1;
            }
            added += usize::from(sign == b'+');
            removed += usize::from(sign == b'-');
            previous_was_line = true;
        }
    }
    (old_left == 0 && new_left == 0 && added + removed > 0 && old == new)
        .then_some((added, removed))
}

/// Return one only for a complete patch with exactly the supplied counts.
///
/// # Safety
/// Each nonempty pointer/length pair must describe readable bytes for this synchronous call.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn omp_head_pr_complete_patch_v1(
    patch: *const u8,
    patch_len: u32,
    before: *const u8,
    before_len: u32,
    after: *const u8,
    after_len: u32,
    additions: f64,
    deletions: f64,
    changes: f64,
) -> u32 {
    let input = |ptr: *const u8, len: u32| {
        if len == 0 {
            Some("")
        } else if ptr.is_null() {
            None
        } else {
            // SAFETY: nonempty buffers are kept alive by the caller for this call.
            let bytes = unsafe { slice::from_raw_parts(ptr, len as usize) };
            std::str::from_utf8(bytes).ok()
        }
    };
    let (Some(patch), Some(before), Some(after)) = (
        input(patch, patch_len),
        input(before, before_len),
        input(after, after_len),
    ) else {
        return 0;
    };
    let Some((added, removed)) = complete_patch(patch, before, after) else {
        return 0;
    };
    u32::from(
        added as f64 == additions
            && removed as f64 == deletions
            && (added + removed) as f64 == changes,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn proves_shifted_offsets_and_eof_bytes() {
        let patch = "@@ -1,0 +2 @@ insert\n+new\r\n@@ -3 +4 @@\n-old\n\\ No newline at end of file\n+new\n\\ No newline at end of file";
        assert_eq!(
            complete_patch(patch, "keep\n東京\nold", "keep\nnew\r\n東京\nnew"),
            Some((2, 1))
        );
        assert_eq!(
            complete_patch(patch, "keep\n東京\nold", "keep\nnew\r\n東京\nnew\n"),
            None
        );
        assert_eq!(
            complete_patch(patch, "keep\n東京\nold", "keep\nnew\r\n大阪\nnew"),
            None
        );
    }

    #[test]
    fn requires_exact_header_and_respects_bounded_offsets() {
        let body = "\n-old\n+new";
        assert_eq!(
            complete_patch(&format!("@@ -0001 +1 @@ label{body}"), "old\n", "new\n"),
            Some((1, 1))
        );
        for header in [
            "@@ -1 +1 @@ label\u{2028}",
            "@@ -1 +1 @@\r",
            "@@ -4294967297 +1 @@",
            "@@ -1 +0 @@",
        ] {
            assert_eq!(
                complete_patch(&format!("{header}{body}"), "old\n", "new\n"),
                None
            );
        }
    }
}
