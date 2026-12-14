use super::*;

fn split(text: &str, limit: usize, parts: usize) -> Option<Vec<String>> {
    super::split(&Rendered::plain(text), limit, parts, 0)
}

fn units(chunks: &[String]) -> Vec<usize> {
    chunks.iter().map(|chunk| utf16(chunk)).collect()
}

#[test]
fn split_measures_utf16_units_and_never_cuts_a_surrogate_pair() {
    // Each emoji is two UTF-16 units; 21 of them cannot fit in 41 units.
    let text = "\u{1F600}".repeat(21);
    let chunks = split(&text, 41, 5).unwrap();
    assert_eq!(units(&chunks), [40, 2]);
    assert_eq!(chunks.concat(), text);
    let text = "\u{1F600}".repeat(20);
    let chunks = super::split(&Rendered::plain(&text), 41, 5, 5).unwrap();
    assert_eq!(units(&chunks), [36, 4]);
    assert_eq!(chunks.concat(), text);
}

#[test]
fn split_closes_and_reopens_a_code_fence_with_its_language() {
    let code = (0..12)
        .map(|line| format!("let value_{line} = {line};"))
        .collect::<Vec<_>>();
    let text = format!(
        "Intro paragraph.\n\n```rust\n{}\n```\nAfter.",
        code.join("\n")
    );
    let footer = "\n\n-# head) agy:gemini-4-neon-high ▪︎ lane) omp:openai-codex/gpt-6.3-astra-high";
    let chunks = super::split(&Rendered::plain(&text), 120, 5, utf16(footer)).unwrap();
    assert!(chunks.len() > 2, "fixture must cross several boundaries");
    assert!(units(&chunks).iter().all(|units| *units <= 120));
    for (index, chunk) in chunks.iter().enumerate() {
        // Every part is balanced Markdown on its own.
        assert_eq!(
            chunk.matches("```").count() % 2,
            0,
            "part {index}: {chunk:?}"
        );
        if index > 0 && chunk.contains("let value_") {
            assert!(chunk.starts_with("```rust\n"), "part {index}: {chunk:?}");
        }
    }
    assert_eq!(chunks[0], "Intro paragraph.");
    assert!(chunks[1].starts_with("```rust\nlet value_0 = 0;\n"));
    assert!(chunks[2].starts_with("```rust\nlet value_"), "{chunks:#?}");
    assert_eq!(chunks.last().unwrap(), "After.");
    assert!(utf16(chunks.last().unwrap()) + utf16(footer) <= 120);
    // No code line is lost, duplicated or reordered across the parts.
    let lines = chunks
        .iter()
        .flat_map(|chunk| chunk.lines())
        .filter(|line| line.starts_with("let value_"))
        .collect::<Vec<_>>();
    assert_eq!(lines, code);
}
