import { deepStrictEqual } from "node:assert";
import { physicalRouteKey, type Inbound, type Route } from "../../src/contracts";
import { DmTimeline } from "../../src/runtime/dm-timeline";
import { Store } from "../../src/storage/store";

// Supply isolated snapshots of the original/current module, in that order.
const baselines = (process.env.DM_METADATA_BASELINES ?? "").split(":").filter(Boolean);
const versions = [...await Promise.all(baselines.map(async (path, i) => ({
  name: ["original", "current"][i]!, Timeline: (await import(path)).DmTimeline as typeof DmTimeline,
}))), { name: "candidate", Timeline: DmTimeline }];

for (const kind of ["numeric", "slack-message", "slack-command"] as const) {
  for (const size of [0, 4, 32, 128, 512]) {
    const route: Route = { platform: kind === "numeric" ? "discord" : "slack", accountId: "account", authorityId: "owner",
      guildId: null, channelId: `${kind}-${size}`, threadId: null };
    const key = physicalRouteKey(route);
    const messages = `dm:boundaries:${key}`, commands = `dm:command-boundaries:${key}`, active = `dm:active:${key}`;
    const invocation = (i: number) => i.toString(16).padStart(64, "0");
    const stamp = (i: number) => kind === "numeric" ? String(9007199254740993n + BigInt(i)) : `1750000000.${String(i).padStart(6, "0")}`;
    const topic = (i: number) => `topic-${i.toString(16).padStart(24, "0")}`;
    const messageRows = Array.from({ length: size }, (_, i) => ({ eventId: `message-${i}`, messageId: stamp(2 * i),
      receivedAt: 1750000000000 + i, topicId: topic(i) }));
    const commandRows = Array.from({ length: kind === "numeric" ? 0 : size }, (_, i) => ({ eventId: `command-${i}`,
      invocationId: invocation(i), anchorMessageId: i === 0 ? null : stamp(2 * i), insertionOrder: i + 1, topicId: topic(i) }));
    const input = (index: number, duplicate: boolean): Inbound => ({ route, text: "/new", receivedAt: 1750000010000,
      attachments: [], id: `${kind === "slack-command" ? "command" : "message"}-${index}`,
      ...(kind === "slack-command" ? { messageId: null, invocationId: invocation(index) }
        : { messageId: stamp(2 * index + Number(!duplicate)) }),
    });
    const store = new Store(":memory:");
    try {
      const seed = (target: Store) => {
        target.setMeta(messages, JSON.stringify(messageRows));
        target.setMeta(commands, JSON.stringify(commandRows));
        target.setMeta(active, "sentinel");
      };
      seed(store);
      for (const op of ["append", "duplicate", "conflict"] as const) {
        if (!size && op !== "append") continue;
        const index = op === "append" ? size : Math.floor(size / 2);
        const control = input(index, op !== "append"), selected = topic(index + (op === "conflict" ? 1 : 0));
        const anchor = kind === "slack-command" ? stamp(2 * size - (size ? 1 : 0)) : undefined;
        const execute = (Timeline: typeof DmTimeline, overrides: [string, string][] = [], useStoredAnchor = false) => {
          const target = new Store(":memory:");
          try {
            seed(target);
            for (const [name, value] of overrides) target.setMeta(name, value);
            const trace: unknown[] = [];
            const timeline = new Timeline({
              getMeta(name) { trace.push(["getMeta", name]); return target.getMeta(name); },
              admittedMessageIds(route) { trace.push(["admittedMessageIds", route]); return target.admittedMessageIds(route); },
              input(id) { trace.push(["input", id]); return target.input(id); },
            });
            let result;
            let metadata: Record<string, string> | undefined;
            try {
              metadata = timeline.topicMetadata(control, selected, useStoredAnchor ? undefined : anchor);
            } catch (error) {
              if (!(error instanceof Error)) throw error;
              result = { name: error.name, message: error.message };
            }
            if (metadata) {
              if (!target.receive(control, null, metadata)) throw new Error("Fixture did not persist its fresh input");
              result = { entries: Object.entries(metadata) };
            }
            return { result, trace, persisted: [messages, commands, active].map(name => target.getMeta(name)) };
          } finally {
            target.close();
          }
        };
        const expected = execute(versions[0]!.Timeline);
        for (const { name, Timeline } of versions.slice(1)) deepStrictEqual(execute(Timeline), expected, `${kind}/${size}/${op}/${name}`);
        if (size === 32 && op === "append") {
          const primary = kind === "slack-command" ? commands : messages;
          const secondary = kind === "slack-command" ? messages : commands;
          const raw = JSON.stringify(kind === "slack-command" ? commandRows : messageRows);
          const cases: [string, [string, string][], boolean?][] = [
            ["reverse", [[primary, JSON.stringify(JSON.parse(raw).reverse())]]],
            ["spaced", [[primary, JSON.stringify(JSON.parse(raw), null, 1)]]],
            ["trailing-comma", [[primary, raw.slice(0, -1) + ",]"]]],
            ["primary-syntax", [[primary, raw.slice(0, -1)], [secondary, "[null]"]]],
            ["primary-shape", [[primary, `[null,${raw.slice(1)}`], [secondary, "["]]],
            ["secondary-syntax", [[secondary, "["]]],
            ["secondary-shape", [[secondary, "null"]]],
          ];
          if (kind === "slack-command") {
            cases.push(["durable-anchor", [[secondary, " null "]], true]);
            cases.push(["stored-anchor-conflict", [[`dm:invocation-anchor:${control.id}`, '{"invocationId":"bad"}'], [secondary, "["]], true]);
          } else {
            cases.push(["legacy-bytes", [[primary, raw.replace('"receivedAt":1750000000000', '"receivedAt":100000000000000001')
              .replace('"eventId":"message-0"', '"eventId":"\\ud800🐈"')]]]);
          }
          for (const [scenario, overrides, useStoredAnchor] of cases) {
            const expected = execute(versions[0]!.Timeline, overrides, useStoredAnchor);
            for (const { name, Timeline } of versions.slice(1)) {
              deepStrictEqual(execute(Timeline, overrides, useStoredAnchor), expected, `${kind}/${scenario}/${name}`);
            }
          }
        }
        if (op === "conflict" || process.env.DM_METADATA_DIFF_ONLY) continue;

        const paths = versions.map(({ Timeline }) => new Timeline(store));
        const count = Math.max(180, Math.floor(19000 / (size + 8)));
        let checksum = 0;
        const time = (timeline: DmTimeline) => {
          const start = performance.now();
          for (let i = 0; i < count; i++) {
            const metadata = timeline.topicMetadata(control, selected, anchor);
            checksum += (metadata[messages] ?? metadata[commands] ?? "").length + (metadata[active]?.length ?? 0);
          }
          return 1000 * (performance.now() - start) / count;
        };
        for (const timeline of paths) time(timeline);
        const times = versions.map(() => [] as number[]);
        for (let round = 0; round < 7; round++) {
          for (let i = 0; i < versions.length; i++) {
            const index = (round + i) % versions.length;
            times[index]!.push(time(paths[index]!));
          }
        }
        const medians = versions.map(({ name }, index) => `${name}=${times[index]!.sort((a, b) => a - b)[3]!.toFixed(2)}`);
        console.log(kind, size, op, ...medians, "us", checksum);
      }
    } finally {
      store.close();
    }
  }
}
if (baselines.length) console.log("DM topicMetadata: results, exceptions, Store traces and stored bytes match");
