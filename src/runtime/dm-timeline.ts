import { createHash } from "node:crypto";
import { types } from "node:util";
import { physicalRoute, physicalRouteKey, type Inbound, type Route, type StorePort } from "../contracts";
import { optionalHeadQuery } from "../omp/head-core";
import { compareMessageIds } from "../routing/message-order";

interface DmBoundary {
  eventId: string;
  messageId: string;
  receivedAt: number;
  topicId: string | null;
}
interface DmCommandBoundary {
  eventId: string;
  invocationId: string;
  anchorMessageId: string | null;
  insertionOrder: number;
  topicId: string | null;
}

const core = optionalHeadQuery({
  omp_head_dm_boundary_v1: { args: ["ptr", "u32", "ptr", "u32", "u32", "ptr"], returns: "u32" },
});
const metadataCore = optionalHeadQuery({
  omp_head_dm_metadata_v1: { args: ["ptr", "u32", "ptr", "u32", "u32", "ptr"], returns: "u32" },
});

interface BoundaryPick {
  topicId: string | null;
  anchor: string | null;
  edit: string | undefined;
}

interface MetadataBoundary {
  topicId: string | null;
  anchor: string | null;
}
type MetadataPlan = { cut: number; latest: MetadataBoundary | null; lastInsertion: number };
type ExistingCommand = Pick<DmCommandBoundary, "eventId" | "topicId">;

// Planning may inspect a field earlier than the legacy path (a duplicate
// doesn't need receivedAt at all). Never invoke an accessor or proxy trap.
function ownData(target: unknown, key: string): unknown {
  if (target === null || typeof target !== "object" || types.isProxy(target)) return undefined;
  return Object.getOwnPropertyDescriptor(target, key)?.value;
}

function nativeMetadata(raw: string | null, mode: 2, invocation: string): MetadataPlan | ExistingCommand | undefined;
function nativeMetadata(raw: string | null, mode: 0 | 1 | 2, row?: string): MetadataPlan | undefined;
function nativeMetadata(raw: string | null, mode: 0 | 1 | 2, row?: string): MetadataPlan | ExistingCommand | undefined {
  raw ??= "[]";
  if (raw.length > 0x3fffffff || (row !== undefined && row.length > 0x3fffffff)) return undefined;
  const select = metadataCore()?.omp_head_dm_metadata_v1;
  if (!select) return undefined;
  const bytes = Buffer.from(raw);
  const query = row === undefined ? bytes : Buffer.from(row);
  const out = new Uint32Array(7);
  const result = select(bytes, bytes.length, query, row === undefined ? 0 : query.length, mode, out);
  if (!result) return undefined;
  // The recognizer only accepts ASCII snapshot bytes, so their offsets are
  // also JS string offsets. Preserve the existing JSON without re-encoding it.
  const anchor = out[1] ? raw.slice(out[1], out[1] + out[2]!) : null;
  const topicId = out[3] ? raw.slice(out[3], out[3] + out[4]!) : null;
  if (result === 3) return { eventId: anchor!, topicId };
  return { cut: out[0]!, latest: result === 2 ? { anchor, topicId } : null,
    lastInsertion: out[5] ? Number(raw.slice(out[5], out[5] + out[6]!)) : 0 };
}

function spliceMetadata(raw: string, cut: number, row: string): string {
  if (!cut) return raw;
  if (raw === "[]") return `[${row}]`;
  return cut === raw.length - 1 ? `${raw.slice(0, cut)},${row}]` : `${raw.slice(0, cut)}${row},${raw.slice(cut)}`;
}

// A later row wins an equal clock (commands are placed after messages).
function slackLatest(left: MetadataBoundary | null, right: MetadataBoundary | null): MetadataBoundary | null {
  if (!right || (left?.anchor != null && (right.anchor === null || compareMessageIds("slack", left.anchor, right.anchor) === 1))) return left;
  return right;
}

function nativeBoundary(raw: string | null, id: unknown, mode: 0 | 1 | 2): BoundaryPick | null | undefined;
function nativeBoundary(raw: string | null, id: unknown, mode: 3 | 4): string | null | undefined;
function nativeBoundary(raw: string | null, id: unknown, mode: 0 | 1 | 2 | 3 | 4): BoundaryPick | string | null | undefined {
  if (raw === null || raw === "[]") return null;
  if (raw.length > 0x3fffffff || typeof id !== "string" || !id.length || id.length > 0x3fffffff) return undefined;
  const select = core()?.omp_head_dm_boundary_v1;
  if (!select) return undefined;
  const bytes = Buffer.from(raw);
  const receipt = Buffer.from(id);
  const spans = new Uint32Array(4);
  const result = select(bytes, bytes.length, receipt, receipt.length, mode, spans);
  if (result === 1) return null;
  if (mode === 3 || mode === 4) return result === 4 ? raw.slice(spans[0], spans[0]! + spans[1]!) : undefined;
  if (result !== 2 && result !== 3) return undefined;
  // Recognized rows are ASCII; these byte offsets index the original string.
  const topic = spans[0]! ? raw.slice(spans[0], spans[0]! + spans[1]!) : null;
  const key = spans[2]! ? raw.slice(spans[2], spans[2]! + spans[3]!) : null;
  return { topicId: topic, anchor: result === 2 ? key : null, edit: result === 3 ? key! : undefined };
}

function parseSnapshot<T>(raw: string | null): T[] {
  return JSON.parse(raw ?? "[]") as T[];
}

// Only for the explicit-topic find: a proven native match needs just its own
// original row. Older cores and other snapshot formats return the full array.
function topicCandidates<T>(raw: string | null, route: Route, mode: 3 | 4): T[] {
  const row = nativeBoundary(raw, ownData(route, "topicId"), mode);
  if (row === undefined) return parseSnapshot(raw);
  return row === null ? [] : [JSON.parse(row) as T];
}

export function newLogicalTopicId(sourceId: string): string {
  return `topic-${createHash("sha256").update(sourceId).digest("hex").slice(0, 24)}`;
}

export function eventOrderId(input: Inbound): string | null {
  if (typeof input.messageId === "string" && input.messageId.length) {
    if (input.route.platform === "slack" && compareMessageIds("slack", input.messageId, input.messageId) === null) throw new Error("Cannot order a Slack input without an actual timestamp");
    return input.messageId;
  }
  if (input.messageId === null && input.route.platform === "discord" && typeof input.interactionId === "string" && /^[1-9]\d{0,19}$/.test(input.interactionId)) {
    return input.interactionId;
  }
  if (input.messageId === null && input.route.platform === "slack" && input.route.threadId === null
    && typeof input.invocationId === "string" && /^[a-f0-9]{64}$/.test(input.invocationId)) return null;
  throw new Error("Inbound event requires a real message ID, Discord interaction snowflake, or scoped Slack invocation");
}

export class DmTimeline {
  constructor(private readonly store: Pick<StorePort, "getMeta" | "admittedMessageIds" | "input">) {}

  admit(input: Inbound, eventId: string | null, commandBlocked: boolean): { input: Inbound; metadata: Record<string, string> } {
    if (input.route.platform === "slack") return this.slackDmAdmission(input, commandBlocked);
    let metadata: Record<string, string> = {};
    if (eventId === null) throw new Error("Cannot order this DM input");
    const physical = physicalRoute(input.route);
    const command = commandBlocked ? "" : input.text.trim();
    const raw = this.store.getMeta(`dm:boundaries:${physicalRouteKey(physical)}`);
    const native = physical.platform === "discord" || physical.platform === "telegram" || physical.platform === "kakao"
      ? nativeBoundary(raw, eventId, 0) : undefined;
    // Keep the stock find/filter expressions for incompatible rows. Bun's
    // TypeError for a malformed shape contains the original source expression.
    const boundaries = native === undefined ? parseSnapshot<DmBoundary>(raw) : [];
    const originalBoundary = native === undefined ? boundaries.find(boundary => {
      const order = compareMessageIds(physical.platform, boundary.messageId, eventId);
      if (order === null) throw new Error("Cannot order this message against the DM topic timeline");
      return order === 0;
    }) : native?.edit === undefined ? undefined : { eventId: native.edit, topicId: native.topicId };
    let topicId: string | null;
    if (originalBoundary) {
      // Edit events are new inputs, not permission to rewrite the original
      // command boundary or switch today's topic selection back in time.
      topicId = originalBoundary.topicId;
      const original = this.store.input(originalBoundary.eventId)?.text.trim();
      if (original !== undefined && (/^\/new(?:\s|$)/.test(original) || original === "/main")) {
        metadata = { [`dm:control-edit:${input.id}`]: "true" };
      }
    } else if (/^\/new(?:\s|$)/.test(command)) {
      topicId = newLogicalTopicId(input.id);
      metadata = this.topicMetadata(input, topicId);
    } else if (command === "/main") {
      topicId = null;
      metadata = this.topicMetadata(input, null);
    } else if (native !== undefined) {
      topicId = raw === null || raw === "[]" ? this.store.getMeta(`dm:active:${physicalRouteKey(physical)}`) : native?.topicId ?? null;
    } else {
      const eligible = boundaries.filter(boundary => {
        const order = compareMessageIds(physical.platform, boundary.messageId, eventId);
        if (order === null) throw new Error("Cannot order this message against the DM topic timeline");
        return order <= 0;
      });
      topicId = eligible.length ? eligible[eligible.length - 1]!.topicId
        : boundaries.length ? null : this.store.getMeta(`dm:active:${physicalRouteKey(physical)}`);
    }
    return { input: { ...input, route: topicId ? { ...physical, topicId } : physical }, metadata };
  }

  isExplicitTopic(route: Route): boolean {
    if (!route.topicId || route.guildId !== null || route.threadId !== null) return false;
    const boundary = this.topicBoundaries(route).find(item => item.topicId === route.topicId)
      ?? (route.platform === "slack" ? this.commandBoundaries(route).find(item => item.topicId === route.topicId) : undefined);
    return boundary !== undefined && this.store.input(boundary.eventId)?.text.trim() === "/new";
  }

  private topicBoundaries(route: Route, scope?: "all"): DmBoundary[] {
    const raw = this.store.getMeta(`dm:boundaries:${physicalRouteKey(route)}`);
    return scope === "all" ? parseSnapshot(raw) : topicCandidates(raw, route, 3);
  }

  private commandBoundaries(route: Route, scope?: "all"): DmCommandBoundary[] {
    const raw = this.store.getMeta(`dm:command-boundaries:${physicalRouteKey(route)}`);
    return scope === "all" ? parseSnapshot(raw) : topicCandidates(raw, route, 4);
  }

  private slackTimeline(route: Route, messages = this.topicBoundaries(route, "all"), commands = this.commandBoundaries(route, "all")) {
    return [
      ...messages.map(boundary => ({ anchor: boundary.messageId as string | null, command: false, order: 0, topicId: boundary.topicId })),
      ...commands.map(boundary => ({ anchor: boundary.anchorMessageId, command: true, order: boundary.insertionOrder, topicId: boundary.topicId })),
    ].sort((left, right) => {
      const order = left.anchor === null ? right.anchor === null ? 0 : -1 : right.anchor === null ? 1
        : compareMessageIds("slack", left.anchor, right.anchor);
      if (order === null) throw new Error("Cannot order the persisted Slack DM topic timeline");
      return order || Number(left.command) - Number(right.command) || left.order - right.order;
    });
  }

  private slackAnchor(input: Inbound): string | null {
    const stored = this.store.getMeta(`dm:invocation-anchor:${input.id}`);
    if (stored !== null) {
      const anchor = JSON.parse(stored) as { invocationId: string; anchorMessageId: string | null };
      if (anchor.invocationId !== input.invocationId) throw new Error("Slack invocation anchor identity conflict");
      return anchor.anchorMessageId;
    }
    let latest: string | null = null;
    for (const messageId of this.store.admittedMessageIds(input.route)) {
      const order = compareMessageIds("slack", messageId, latest ?? messageId);
      if (order === null) throw new Error("Cannot order durable Slack owner messages");
      if (latest === null || order > 0) latest = messageId;
    }
    return latest;
  }

  private slackMessageTopic(route: Route, input: Inbound): string | null {
    const key = physicalRouteKey(route);
    const messages = this.store.getMeta(`dm:boundaries:${key}`);
    const id = ownData(input, "messageId");
    const message = nativeBoundary(messages, id, 1);
    // A bad first JSON snapshot must throw before looking up commands. A bad
    // shape, on the other hand, fails only after both snapshots are parsed.
    const parsed = message === undefined ? parseSnapshot<DmBoundary>(messages) : undefined;
    const commands = this.store.getMeta(`dm:command-boundaries:${key}`);
    if ((messages === null || messages === "[]") && (commands === null || commands === "[]")) {
      return this.store.getMeta(`dm:active:${key}`) || null;
    }
    // The second lookup can change the clock or install an accessor. Only
    // reuse the first selection for an unchanged data property.
    if (message !== undefined && typeof id === "string" && ownData(input, "messageId") === id) {
      const command = nativeBoundary(commands, id, 2);
      if (command !== undefined) return slackLatest(message, command)?.topicId ?? null;
    }

    const timeline = this.slackTimeline(route, parsed === undefined ? parseSnapshot<DmBoundary>(messages) : parsed,
      parseSnapshot<DmCommandBoundary>(commands));
    if (!timeline.length) return this.store.getMeta(`dm:active:${key}`) || null;
    let topic: string | null = null;
    for (const boundary of timeline) {
      const order = boundary.anchor === null ? -1 : compareMessageIds("slack", boundary.anchor, input.messageId!);
      if (order === null) throw new Error("Cannot order this message against the DM topic timeline");
      if (boundary.command ? order < 0 : order <= 0) topic = boundary.topicId;
    }
    return topic;
  }

  private slackDmAdmission(input: Inbound, commandBlocked: boolean): { input: Inbound; metadata: Record<string, string> } {
    const physical = physicalRoute(input.route);
    const command = commandBlocked ? "" : input.text.trim();
    const control = /^\/new(?:\s|$)/.test(command) || command === "/main";
    const anchorMessageId = input.messageId === null ? this.slackAnchor(input) : undefined;
    let metadata: Record<string, string> = {};
    let topicId: string | null;
    if (anchorMessageId !== undefined) {
      metadata[`dm:invocation-anchor:${input.id}`] = JSON.stringify({ invocationId: input.invocationId, anchorMessageId });
    }
    if (control) {
      topicId = command === "/main" ? null : newLogicalTopicId(input.id);
      metadata = { ...metadata, ...this.topicMetadata(input, topicId, anchorMessageId) };
    } else if (input.messageId === null) {
      topicId = this.store.getMeta(`dm:active:${physicalRouteKey(physical)}`) || null;
    } else {
      topicId = this.slackMessageTopic(physical, input);
    }
    return { input: { ...input, route: topicId ? { ...physical, topicId } : physical }, metadata };
  }

  topicMetadata(input: Inbound, topicId: string | null, anchorMessageId?: string | null): Record<string, string> {
    const eventId = eventOrderId(input);
    if (eventId === null) {
      const raw = this.store.getMeta(`dm:command-boundaries:${physicalRouteKey(input.route)}`) ?? "[]";
      const invocation = ownData(input, "invocationId");
      const native = typeof invocation === "string" && invocation.length ? nativeMetadata(raw, 2, invocation) : undefined;
      const plan = native && "cut" in native ? native : undefined;
      let boundaries: DmCommandBoundary[] | undefined;
      let existing: ExistingCommand | undefined;
      if (!native) {
        boundaries = parseSnapshot<DmCommandBoundary>(raw);
        existing = boundaries.find(boundary => boundary.invocationId === input.invocationId);
      } else if ("eventId" in native) existing = native;
      if (existing) {
        if (existing.eventId !== input.id || existing.topicId !== topicId) throw new Error("Slack command boundary identity conflict");
        return {}; // Reusing an invocation never resets the active selection.
      }
      // Slack has no slash clock. This is observed-admission order after the
      // latest durable real owner message, not cross-connection chronology.
      const boundary: DmCommandBoundary = { eventId: input.id, invocationId: input.invocationId!,
        anchorMessageId: anchorMessageId === undefined ? this.slackAnchor(input) : anchorMessageId,
        insertionOrder: (plan?.lastInsertion ?? boundaries?.[boundaries.length - 1]?.insertionOrder ?? 0) + 1, topicId };
      boundaries?.push(boundary);
      const timelineRoute = input.route;
      const messagesRaw = this.store.getMeta(`dm:boundaries:${physicalRouteKey(timelineRoute)}`);
      const anchor = boundary.anchorMessageId;
      if (plan && (anchor === null || (typeof anchor === "string" && compareMessageIds("slack", anchor, anchor) !== null))) {
        const messages = nativeMetadata(messagesRaw, 1);
        if (messages) {
          const latest = slackLatest(messages.latest, slackLatest(plan.latest, { anchor, topicId }));
          const identity = physicalRouteKey(input.route);
          return { [`dm:command-boundaries:${identity}`]: spliceMetadata(raw, plan.cut, JSON.stringify(boundary)), [`dm:active:${identity}`]: latest?.topicId ?? "" };
        }
      }
      const messages = parseSnapshot<DmBoundary>(messagesRaw);
      if (!boundaries) {
        boundaries = parseSnapshot<DmCommandBoundary>(raw);
        boundaries.push(boundary);
      }
      const timeline = this.slackTimeline(timelineRoute, messages, boundaries);
      const identity = physicalRouteKey(input.route);
      return { [`dm:command-boundaries:${identity}`]: JSON.stringify(boundaries),
        [`dm:active:${identity}`]: timeline[timeline.length - 1]!.topicId ?? "" };
    }
    if (compareMessageIds(input.route.platform, eventId, eventId) === null) {
      throw new Error("A DM topic boundary requires an authoritative platform event ID");
    }
    const raw = this.store.getMeta(`dm:boundaries:${physicalRouteKey(input.route)}`) ?? "[]";
    if (typeof eventId === "string" && (topicId === null || typeof topicId === "string")) {
      const id = ownData(input, "id"), receivedAt = ownData(input, "receivedAt");
      const platform = ownData(ownData(input, "route"), "platform");
      const row = typeof id === "string" && typeof receivedAt === "number"
        && (platform === "slack" || platform === "discord" || platform === "telegram" || platform === "kakao")
        ? JSON.stringify({ eventId: id, messageId: eventId, receivedAt, topicId }) : undefined;
      const plan = row === undefined ? undefined : nativeMetadata(raw, platform === "slack" ? 1 : 0, row);
      if (plan && row !== undefined) {
        const identity = physicalRouteKey(input.route);
        const snapshot = spliceMetadata(raw, plan.cut, row);
        const latest = plan.cut === raw.length - 1 ? { anchor: eventId, topicId } : plan.latest;
        let active = latest?.topicId;
        if (input.route.platform === "slack") {
          const route = input.route;
          const commandsRaw = this.store.getMeta(`dm:command-boundaries:${physicalRouteKey(route)}`);
          const commands = platform === "slack" ? nativeMetadata(commandsRaw, 2) : undefined;
          // Use the finished message write even if the second snapshot needs
          // JS semantics. Its store read can change the original input.
          active = commands ? slackLatest(latest, commands.latest)?.topicId
            : this.slackTimeline(route, parseSnapshot<DmBoundary>(snapshot), parseSnapshot<DmCommandBoundary>(commandsRaw)).at(-1)!.topicId;
        }
        return { [`dm:boundaries:${identity}`]: snapshot, [`dm:active:${identity}`]: active ?? "" };
      }
    }
    const boundaries = parseSnapshot<DmBoundary>(raw);
    for (const boundary of boundaries) {
      const order = compareMessageIds(input.route.platform, boundary.messageId, eventId);
      if (order === null) throw new Error("Cannot order the persisted DM topic timeline");
      if (order === 0 && boundary.topicId !== topicId) throw new Error("A message cannot establish conflicting DM topic boundaries");
    }
    if (!boundaries.some(boundary => boundary.eventId === input.id)) boundaries.push({
      eventId: input.id, messageId: eventId, receivedAt: input.receivedAt, topicId,
    });
    boundaries.sort((left, right) => {
      const order = compareMessageIds(input.route.platform, left.messageId, right.messageId);
      if (order === null) throw new Error("Cannot order the persisted DM topic timeline");
      return order;
    });
    const identity = physicalRouteKey(input.route);
    const active = input.route.platform === "slack" ? this.slackTimeline(input.route, boundaries).at(-1)!.topicId
      : boundaries[boundaries.length - 1]!.topicId;
    return {
      [`dm:boundaries:${identity}`]: JSON.stringify(boundaries),
      [`dm:active:${identity}`]: active ?? "",
    };
  }
}
