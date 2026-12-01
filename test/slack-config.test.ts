import { expect, test } from "bun:test";
import { join } from "node:path";
import { parseConfig } from "../src/config/config";

test("Slack mention-gated owner intake defaults off and requires a boolean opt-in", () => {
  const slack = {
    botTokenEnv: "SLACK_BOT_TOKEN", appTokenEnv: "SLACK_APP_TOKEN",
    ownerId: "UOWNER", teamId: "TLOCAL", allowedChannelIds: ["CLOCAL"],
  };
  const config = {
    stateDir: "state", headCwd: ".", command: [process.execPath],
    maxHosts: 2, maxSubagents: 2, idleMs: 1000,
  };
  const path = join(import.meta.dir, "fixture-config.json");
  expect(parseConfig({ ...config, slack }, path).slack?.requireAddressing).toBe(false);
  expect(parseConfig({ ...config, slack: { ...slack, requireAddressing: true } }, path).slack?.requireAddressing).toBe(true);
  expect(() => parseConfig({ ...config, slack: { ...slack, requireAddressing: "true" } }, path))
    .toThrow("slack.requireAddressing must be a boolean");
});
