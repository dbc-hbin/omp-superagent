import { createHash } from "node:crypto";
import { mkdir, open, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { serializeTitleSlot } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import type { Lane } from "../../src/contracts";
import { findPastTopic, findRoutingTopics, readPastTopic } from "../../src/routing/topic-history";

// Generate once; each measurement process starts without a retained generator
// buffer and performs the same serial, scoped file reads as the product.
const [action, root, sample, repeat] = process.argv.slice(2);
if (!root || !["ascii", "escaped", "dense", "lean"].includes(sample)) throw new Error("Expected action, disposable absolute root, and sample");
const timestamp = "2026-11-12T14:00:00.000Z";
const receivedAt = Date.parse("2026-11-18T12:00:00Z");
const cwd = join(root, "workspace");
const lanes = Array.from({ length: sample === "lean" ? 1 : 4 }, (_, i): Lane => {
  const id = `synthetic-${i}`;
  return {
    id, cwd, repoRoot: null, title: "Synthetic fixture", brief: "", acceptance: [],
    route: { platform: "discord", accountId: "bot", authorityId: "owner", guildId: null, channelId: id, threadId: null },
    model: null, modelReason: null, modelPreset: null, modelPresetSnapshot: null, workState: "open", runtimeState: "unloaded",
    sessionFile: join(root, "sessions", id, "session.jsonl"), sessionId: `session-${id}`,
    socketPath: join(root, "run", `${id}.sock`), generation: 1, pid: null, createdAt: 0, lastActivityAt: 0, result: null,
  };
});

if (action === "create") {
  const target = (sample === "lean" ? 128 : 15_872) * 1024;
  const toolText = sample === "escaped" ? '가나다🙂 tool output "line" escaped \\ tab\t and LF\n' : "Synthetic A1B2cD3eF4G5+-/_= output abcdefghijklmnopqrstuvwxyz ";
  const payload = toolText.repeat(sample === "dense" ? 4 : 1024);
  for (const lane of lanes) {
    await mkdir(dirname(lane.sessionFile), { recursive: true });
    const file = await open(lane.sessionFile, "wx");
    try {
      let size = 0;
      const append = async (entry: object) => {
        size += await file.write(`${JSON.stringify(entry)}\n`).then(result => result.bytesWritten);
      };
      size += await file.write(serializeTitleSlot({ title: lane.title, updatedAt: timestamp })).then(result => result.bytesWritten);
      await append({ type: "session", id: lane.sessionId, cwd, timestamp });
      await append({ type: "message", id: "owner-turn", parentId: null, timestamp,
        message: { role: "user", content: "Inspect the login bug for the exact synthetic callback." } });
      for (let i = 0; size < target; i++) {
        const parentId = i === 0 ? "owner-turn" : `native-${i - 1}`;
        const message = { role: i % 2 ? "assistant" : "toolResult",
          content: sample === "dense" ? Array.from({ length: 128 }, () => ({ type: "text", text: payload })) : [{ type: "text", text: payload }] };
        await append({ type: "message", id: `native-${i}`, parentId, timestamp, message });
        if (i % 8 === 0) await append({ type: "message", id: `inactive-${i}`, parentId: "owner-turn", activeLeafId: `native-${i}`, timestamp,
          message: { role: "user", content: payload } });
      }
    } finally {
      await file.close();
    }
  }
} else if (action === "measure") {
  const size = (await Promise.all(lanes.map(lane => stat(lane.sessionFile)))).reduce((total, file) => total + file.size, 0);
  const command = "Resume the login bug.";
  const samples: number[] = [];
  let hash = "";
  for (let i = 0; i < Number(repeat ?? 5); i++) {
    Bun.gc(true);
    const start = performance.now();
    const rows = await findPastTopic(command, lanes, receivedAt);
    samples.push(performance.now() - start);
    if (rows.length !== lanes.length) throw new Error("Fixture lost its active owner turn");
    const next = createHash("sha256").update(JSON.stringify(rows)).digest("hex");
    if (hash && hash !== next) throw new Error("Lookup results changed across samples");
    hash = next;
  }
  const usage = process.resourceUsage();
  const advisory = await findRoutingTopics("Inspect the login bug.", lanes, receivedAt);
  const pin = await readPastTopic(command, lanes[0], receivedAt, advisory[0].entryId,
    createHash("sha256").update(advisory[0].evidence).digest("hex"));
  if (JSON.stringify(pin) !== JSON.stringify(advisory[0]) || createHash("sha256").update(JSON.stringify(advisory)).digest("hex") !== hash) {
    throw new Error("Caller evidence diverged on the fixture");
  }
  console.log(JSON.stringify({ sample, size, samples, maxRSSKiB: usage.maxRSS, hash }));
} else {
  throw new Error("Expected create or measure");
}
