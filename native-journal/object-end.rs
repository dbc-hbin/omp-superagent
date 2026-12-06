/// Locate an object's closing brace without interpreting any payload. The
/// caller has already established the first non-whitespace byte is `{`; the caller
/// validates the whole object once it is available.
#[derive(Default)]
pub(crate) struct ObjectEnd {
    depth: usize,
    quoted: bool,
    escaped: bool,
}

impl ObjectEnd {
    pub(crate) fn scan(&mut self, bytes: &[u8]) -> Option<usize> {
        const BLOCK: usize = 64;
        for (block, slice) in bytes.chunks(BLOCK).enumerate() {
            // A span of ordinary text has no effect on the framing state.
            // Braces are ordinary inside quotes; backslashes are ordinary outside.
            if slice.len() == BLOCK
                && !self.escaped
                && !slice.contains(&b'"')
                && if self.quoted {
                    !slice.contains(&b'\\')
                } else {
                    !slice.contains(&b'{') && !slice.contains(&b'}')
                }
            {
                continue;
            }
            for (offset, &byte) in slice.iter().enumerate() {
                if self.escaped {
                    self.escaped = false;
                    continue;
                }
                match byte {
                    b'\\' if self.quoted => self.escaped = true,
                    b'"' => self.quoted = !self.quoted,
                    b'{' if !self.quoted => self.depth += 1,
                    b'}' if !self.quoted => {
                        self.depth = self.depth.checked_sub(1)?;
                        if self.depth == 0 {
                            return Some(block * BLOCK + offset + 1);
                        }
                    }
                    _ => {}
                }
            }
        }
        None
    }
}

#[cfg(test)]
#[test]
fn bulk_framing_matches_single_byte_transitions_across_split_escapes() {
    for padding in 0..=128 {
        let mut input = br#"{"text":""#.to_vec();
        input.extend(std::iter::repeat_n(b'x', padding));
        input.extend_from_slice(br#"\""#);
        input.extend(std::iter::repeat_n(b'}', 129));
        input.extend_from_slice(br#"\\","nested":{}}"#);
        for split in [63, 64, 65, 127, 128, 129] {
            let mut scalar = ObjectEnd::default();
            let mut bulk = ObjectEnd::default();
            for chunk in input.chunks(split) {
                let expected = chunk
                    .iter()
                    .position(|b| scalar.scan(std::slice::from_ref(b)).is_some());
                assert_eq!(bulk.scan(chunk), expected.map(|i| i + 1));
                assert_eq!(
                    (bulk.depth, bulk.quoted, bulk.escaped),
                    (scalar.depth, scalar.quoted, scalar.escaped),
                );
            }
            assert_eq!((bulk.depth, bulk.quoted, bulk.escaped), (0, false, false));
        }
    }
}
