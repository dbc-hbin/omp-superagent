import { expect, test } from "bun:test";
import { nativeTests } from "./fixtures/native-example";

// The production adapters own transport contracts. Their real HTTP/WebSocket
// fixtures replace a second implementation of each messenger in the Bun suite.
test.each(["discord", "slack", "telegram"])("%s production Gateway contracts", async platform => {
  expect(await nativeTests(`${platform}::`)).toBeGreaterThan(0);
}, 180_000);
