// A batch from git ls-files --stage -z. Only skip records whose original
// header is certainly ordinary. Gitlinks, unknown rows and a partial tail stay
// at the caller's cursor; that caller owns the pathname checks and callbacks.
fn ordinary_prefix(mut input: &[u8]) -> usize {
    let length = input.len();
    while input.starts_with(b"100644 ")
        || input.starts_with(b"100755 ")
        || input.starts_with(b"120000 ")
    {
        let hash = &input[7..];
        let Some(space) = hash.iter().position(|b| *b == b' ') else {
            break;
        };
        if space == 0
            || !hash[..space]
                .iter()
                .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
        {
            break;
        }
        let [b' ', b'0'..=b'3', b'\t', name @ ..] = &hash[space..] else {
            break;
        };
        let Some(end) = name.iter().position(|b| *b == 0) else {
            break;
        };
        input = &name[end + 1..];
    }
    length - input.len()
}

/// # Safety
/// The caller keeps the input readable for the duration of this synchronous call.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn omp_head_git_index_prefix_v1(input: *const u8, len: u32) -> u32 {
    if input.is_null() {
        return 0;
    }
    // SAFETY: only the supplied, live byte range is read, never retained.
    ordinary_prefix(unsafe { std::slice::from_raw_parts(input, len as usize) }) as u32
}

#[cfg(test)]
mod tests {
    use super::ordinary_prefix;
    #[test]
    fn index_prefix_stops_before_gitlink_invalid_or_partial_record() {
        let ordinary = b"100644 0 1\t\xff\0";
        for row in [
            b"160000 a 0\tx\0".as_slice(),
            b"100644  0\tx\0",
            b"100644 AB 0\tx\0",
            b"100644 f 4\tx\0",
            b"100644 f 0\tx",
            b"100644 f 0\n\tx\0",
            b"",
        ] {
            assert_eq!(
                ordinary_prefix(&[ordinary.as_slice(), row].concat()),
                ordinary.len()
            );
        }
        let rows = b"100755 f00 3\t\x00120000 a9 2\tp\tq\0";
        assert_eq!(ordinary_prefix(rows), rows.len());
        for end in 0..ordinary.len() {
            assert_eq!(ordinary_prefix(&ordinary[..end]), 0);
        }
    }
}
