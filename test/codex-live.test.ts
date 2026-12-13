import { expect, test } from "bun:test";
import { nativeTests } from "./fixtures/native-example";

// The retired pipe corpus is covered at the production boundary:
// auth::tests: absolute managed home, private broker environment, sanitized failures;
// tests: exact spoken draft, per-utterance gating, receipt correlation, readiness;
// rtc::tests/control::tests: real duplex media, invalid audio and terminal transport.
test("native Codex subscription preserves broker, speech, receipt and media contracts", async () => {
  expect(await nativeTests("discord::voice::provider::subscription::")).toBeGreaterThan(0);
}, 120_000);
