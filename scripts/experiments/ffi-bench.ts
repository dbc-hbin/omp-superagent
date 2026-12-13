import { mock } from "bun:test";
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { mkdtempDisposable, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const mode = process.argv[2];
assert(mode === "native" || mode === "js" || mode === "current");
// Native/JS modes reproduce the historical comparison; current uses the simplified implementation.
const sourceRoot = process.argv[3] ?? join(import.meta.dir, "../../../omp-superagent");
if (mode === "js") {
  mock.module(join(sourceRoot, "src/omp/head-core.ts"), () => ({
    optionalHeadQuery: () => () => undefined,
  }));
}
if (mode !== "current") {
  const { optionalHeadQuery } = await import(join(sourceRoot, "src/omp/head-core.ts"));
  assert.equal(!!optionalHeadQuery({ omp_head_dm_boundary_v1: {
    args: ["ptr", "u32", "ptr", "u32", "u32", "ptr"], returns: "u32",
  } })(), mode === "native");
}
const { DmTimeline } = await import(join(sourceRoot, "src/runtime/dm-timeline.ts"));
const { physicalRouteKey } = await import(join(sourceRoot, "src/contracts.ts"));
const { workerMountInfoOverlap } = await import(join(sourceRoot, "src/worker/worker-mount-boundary.ts"));
const { readCompletionProof } = await import(join(sourceRoot, "src/omp/head-completion-index.ts"));
type Case = { name: string; count: number; run: () => unknown | Promise<unknown> };
const cases: Case[] = [];
const route = { platform: "discord", accountId: "bot", authorityId: "owner", guildId: null, channelId: "dm", threadId: null } as const;
for (const size of [64, 1024, 8192]) {
  const raw = JSON.stringify(Array.from({ length: size }, (_, i) => ({
    eventId: "event-" + i, messageId: String(i + 1), receivedAt: 1000 + i, topicId: "topic-" + i,
  })));
  const input = { route, id: "fresh", messageId: String(size + 1), text: "/new", receivedAt: 10000, attachments: [] };
  const key = "dm:boundaries:" + physicalRouteKey(route);
  const timeline = new DmTimeline({
    getMeta: (name: string) => name === key ? raw : null,
    input: () => undefined,
    *admittedMessageIds() {},
  });
  cases.push({ name: "dm-write-" + size, count: size === 64 ? 600 : size === 1024 ? 100 : 15,
    run: () => timeline.topicMetadata(input, "next") });
  cases.push({ name: "dm-admit-" + size, count: size === 64 ? 1000 : size === 1024 ? 150 : 20,
    run: () => timeline.admit({ ...input, text: "continue" }, input.messageId, false) });
}
for (const size of [32, 512]) {
  const table = "1 9 8:1 / / rw - ext4 /dev/root rw\n" + Array.from({ length: size }, (_, i) =>
    (i + 100) + " 1 8:2 /root/" + i + " /unrelated/" + i + " rw - ext4 /dev/other rw\n").join("");
  for (const queries of [1, 64]) cases.push({
    name: "mount-" + size + "-" + queries + "-queries", count: queries === 1 ? 150 : 30,
    run: () => {
      const overlap = workerMountInfoOverlap(table);
      const results = [];
      for (let i = 0; i < queries; i++) results.push(overlap("/projects/current/" + i, "/projects/next/" + i));
      return results;
    },
  });
}
await using fixture = await mkdtempDisposable(join(tmpdir(), "omp-sa-ffi-"));
const fixtureRoot = fixture.path;
for (const size of [128, 4096]) {
  const probe = { owner: "head", id: "service", generation: "one", state: "exited", startedAt: 1, restartCount: 0, exitedAt: 2 };
  const bytes = Array.from({ length: size }, (_, i) => JSON.stringify(i % 32 === 0 ? {
    type: "custom_message", customType: "launch-completion", details: { daemons: [{ ...probe, id: "service-" + i }] },
  } : { type: "message", id: "m" + i, message: { role: "assistant", content: [{ type: "text", text: "x".repeat(1024) }] } })).join("\n") + "\n";
  const file = join(fixtureRoot, size + ".jsonl");
  await writeFile(file, bytes);
  cases.push({ name: "completion-read-" + size, count: size === 128 ? 60 : 8,
    run: async () => {
      const proof = await readCompletionProof(file);
      return [proof.hasCompletion({ ...probe, id: "service-0" }), proof.hasCompletion({ ...probe, id: "service-32" }), proof.hasCompletion(probe)];
    },
  });
}
let checksum = 0;
for (const item of cases) {
  const result = JSON.stringify(await item.run());
  const digest = createHash("sha256").update(result).digest("hex");
  for (let i = 0; i < 12; i++) await item.run();
  const start = performance.now();
  for (let i = 0; i < item.count; i++) {
    const output = await item.run();
    if (Array.isArray(output)) checksum += output.length;
    else if (output && typeof output === "object") checksum += Object.keys(output).length;
    else checksum += Number(output);
  }
  const elapsed = performance.now() - start;
  console.log(JSON.stringify({ mode, case: item.name, count: item.count, elapsedMs: elapsed, usPerCall: elapsed * 1000 / item.count, digest, checksum }));
}
