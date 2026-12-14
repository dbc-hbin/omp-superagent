import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { authorizeRoute, configuredPlatforms, credentialEnvNames, loadConfig, parseConfig } from "../src/config/config";
import type { Route } from "../src/contracts";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});
async function config(patch: Record<string, unknown> = {}) {
  const directory = mkdtempSync(join(tmpdir(), "superagent-config-"));
  directories.push(directory);
  const path = join(directory, "config.json");
  await Bun.write(path, JSON.stringify({
    stateDir: "state", headCwd: ".", command: ["omp"], maxHosts: 2, maxSubagents: 2, idleMs: 1000,
    discord: { tokenEnv: "DISCORD_BOT_TOKEN", ownerId: "123", allowedGuildIds: ["234"], allowedChannelIds: ["345"] },
    ...patch,
  }));
  return path;
}

test("the shipped example configures all messengers and supports a Discord-only installation", async () => {
  const path = await config();
  const example = await Bun.file(new URL("../config.example.json", import.meta.url)).text();
  let exampleId = 1234;
  const sample = JSON.parse(example
    .replace("/Users/REPLACE_ME/.omp-sa", "state")
    .replace("/absolute/path/to/workspace", ".")
    .replace("REPLACE_WITH_BRIDGE_PORT", "7890")
    .replace("REPLACE_WITH_SLACK_OWNER_ID", "U1234")
    .replace("REPLACE_WITH_SLACK_TEAM_ID", "T5678")
    .replace("REPLACE_WITH_SLACK_CHANNEL_ID", "C9012")
    .replace(/REPLACE_WITH_[A-Z_]+_ID/g, () => String(++exampleId)));
  const all = parseConfig(sample, path);
  expect(configuredPlatforms(all)).toEqual(["discord", "telegram", "slack", "kakao"]);
  expect(credentialEnvNames(all)).toEqual([
    "DISCORD_BOT_TOKEN", "TELEGRAM_BOT_TOKEN", "SLACK_BOT_TOKEN", "SLACK_APP_TOKEN", "KAKAO_SUPERAGENT_TOKEN",
  ]);
  const discordOnly = Object.fromEntries(Object.entries(sample).filter(([key]) =>
    key !== "telegram" && key !== "slack" && key !== "kakao"));
  const loaded = parseConfig(discordOnly, path);
  expect(configuredPlatforms(loaded)).toEqual(["discord"]);
  expect(credentialEnvNames(loaded)).toEqual(["DISCORD_BOT_TOKEN"]);
});

test("workspace and state paths resolve beside the config and execution requires an owner and host budget", async () => {
  const path = await config();
  const loaded = await loadConfig(path);
  expect(loaded.stateDir).toBe(join(dirname(path), "state"));
  expect(loaded.headCwd).toBe(realpathSync(dirname(path)));
  expect(isAbsolute(loaded.command[0]!)).toBe(true);
  expect(loaded.maxSubagents).toBeGreaterThanOrEqual(loaded.maxHosts);
  await expect(loadConfig(await config({ headCwd: "missing-workspace" }))).rejects.toThrow();
  await expect(loadConfig(await config({ maxHosts: 4, maxSubagents: 2 }))).rejects.toThrow("maxSubagents");
  await expect(loadConfig(await config({
    discord: { tokenEnv: "TOKEN", allowedGuildIds: [], allowedChannelIds: [] },
  }))).rejects.toThrow("discord.ownerId");
});

test("configured routes retain the explicit owner and destination allowlists", async () => {
  const loaded = await loadConfig(await config());
  const source: Route = {
    platform: "discord", accountId: "bot", authorityId: "123",
    guildId: "234", channelId: "345", threadId: "456",
  };
  expect(authorizeRoute(loaded, source)).toBe(true);
  expect(authorizeRoute(loaded, { ...source, authorityId: "another-owner" })).toBe(false);
  expect(authorizeRoute(loaded, { ...source, channelId: "unlisted-channel" })).toBe(false);
  expect(authorizeRoute(loaded, { ...source, guildId: null, threadId: null })).toBe(true);
});

test("worker memory synchronization requires a boolean opt-in", async () => {
  expect((await loadConfig(await config())).remoteMemorySync).not.toBe(true);
  expect((await loadConfig(await config({ remoteMemorySync: false }))).remoteMemorySync).not.toBe(true);
  expect((await loadConfig(await config({ remoteMemorySync: true }))).remoteMemorySync).toBe(true);
  await expect(loadConfig(await config({ remoteMemorySync: "false" }))).rejects.toThrow("remoteMemorySync");
});
