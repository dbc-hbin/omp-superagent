import { expect, test } from "bun:test";
import { nativeTests } from "./fixtures/native-example";

// Run the production Store regressions; no second SQLite writer is needed for these cases.
test.each([
  ["quarantine prioritizes barriers then exact whitespace recovery controls",
    "quarantine_prioritizes_barriers_then_exact_whitespace_recovery_controls"],
  ["quarantine selects legacy controls without changing their persisted event bytes",
    "legacy_quarantine_uses_an_ordered_recovery_index_without_rewriting_events"],
])("%s", async (_title, name) => {
  const filter = `store::tests::recovery::${name}`;
  expect(await nativeTests(filter, true)).toBe(1);
}, 120_000);
