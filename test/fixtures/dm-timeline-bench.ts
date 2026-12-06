import { physicalRouteKey, type Inbound, type Route } from "../../src/contracts";
import { DmTimeline } from "../../src/runtime/dm-timeline";
import { Store } from "../../src/storage/store";

// The comparison run can select an isolated snapshot of the same caller.
const Timeline = process.env.DM_TIMELINE_ORIGINAL
  ? (await import(process.env.DM_TIMELINE_ORIGINAL)).DmTimeline as typeof DmTimeline
  : DmTimeline;
const store = new Store(":memory:");
const timeline = new Timeline(store);

try {
  for (const [platform, kind] of [["discord", "messages"], ["slack", "commands"], ["slack", "mixed"], ["slack", "skewed"]] as const) {
    for (const size of [0, 4, 32, 128, 512]) {
      if (kind === "skewed" && (size === 0 || size === 512)) continue;
      const route: Route = { platform, accountId: "account", authorityId: "owner", guildId: null, channelId: `${kind}-${size}`, threadId: null };
      const key = physicalRouteKey(route);
      const stamp = (i: number) => platform === "slack" ? `1750000000.${String(i).padStart(6, "0")}` : String(9007199254740993n + BigInt(i));
      const topic = (i: number) => `topic-${i.toString(16).padStart(24, "0")}`;
      if (size) {
        if (kind !== "commands") {
          const messageCount = kind === "skewed" ? 2 : size;
          store.setMeta(`dm:boundaries:${key}`, JSON.stringify(Array.from({ length: messageCount }, (_, i) => ({
            eventId: `${platform}:${stamp(2 * i)}`, messageId: stamp(2 * i), receivedAt: 1750000000000 + i, topicId: topic(i),
          }))));
        }
        if (kind !== "messages") {
          store.setMeta(`dm:command-boundaries:${key}`, JSON.stringify(Array.from({ length: size }, (_, i) => ({
            eventId: `invocation-${i}`, invocationId: i.toString(16).padStart(64, "0"), anchorMessageId: i === 0 ? null : stamp(2 * i),
            insertionOrder: i + 1, topicId: topic(i),
          }))));
        }
      }
      const items: Inbound[] = Array.from({ length: 32 }, (_, i) => ({
        route, id: `ordinary-${i}`, messageId: stamp(2 * (i * 17 % Math.max(1, size)) + 1), text: "ordinary request",
        receivedAt: 1750000010000 + i, attachments: [],
      }));
      const control: Inbound = { ...items[0]!, id: "new-control", messageId: stamp(size * 2 + 1), text: "/new" };
      let checksum = 0;
      const measure = (op: "admit" | "control" | "metadata", count: number) => {
        const start = performance.now();
        for (let i = 0; i < count; i++) {
          const input = items[i & 31]!;
          if (op === "admit") checksum += timeline.admit(input, input.messageId, false).input.route.topicId?.length ?? 0;
          else if (op === "control") checksum += timeline.admit(control, control.messageId, false).metadata[`dm:active:${key}`]!.length;
          else checksum += timeline.topicMetadata(control, "topic-control")[`dm:active:${key}`]!.length;
        }
        return 1000 * (performance.now() - start) / count;
      };
      for (const op of ["admit", "control", "metadata"] as const) {
        const count = Math.max(240, Math.floor(40000 / (size + 8)));
        measure(op, count);
        const rounds = Array.from({ length: 7 }, () => measure(op, count)).sort((a, b) => a - b);
        console.log(platform, kind, size, op, `${rounds[3]!.toFixed(2)} us`, checksum);
      }
    }
  }
} finally {
  store.close();
}
