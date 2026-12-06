import { expect, test } from "bun:test";
import { physicalRouteKey, type Inbound, type Platform, type Route, type StorePort } from "../src/contracts";
import { DmTimeline, newLogicalTopicId } from "../src/runtime/dm-timeline";

const route = (platform: Platform): Route => ({ platform, accountId: "bot", authorityId: "owner", guildId: null, channelId: "dm", threadId: null });
const incoming = (route: Route, messageId: string | null, text = "note"): Inbound => ({
  route, id: "in", messageId, text, receivedAt: 123, attachments: [],
  ...(messageId === null ? { invocationId: "a".repeat(64) } : {}),
});
const message = (messageId: string, topicId: string | null, eventId = `event:${messageId}`) => ({ eventId, messageId, receivedAt: 42, topicId });
const command = (anchorMessageId: string | null, insertionOrder: number, topicId: string | null) => ({
  eventId: `cmd:${topicId}`, invocationId: `inv:${topicId}`, anchorMessageId, insertionOrder, topicId,
});

function fixture(route: Route, ...snapshots: (string | null | Error | (() => string | null))[]) {
  const calls: string[] = [];
  const identity = physicalRouteKey(route);
  const messages = `dm:boundaries:${identity}`;
  const commands = `dm:command-boundaries:${identity}`;
  const active = `dm:active:${identity}`;
  const invocation = "dm:invocation-anchor:in";
  const store: Pick<StorePort, "getMeta" | "input" | "admittedMessageIds"> = {
    getMeta(key) {
      calls.push(key);
      const result = snapshots.shift();
      if (result instanceof Error) throw result;
      if (result === undefined) throw new Error(`Unexpected metadata read: ${key}`);
      return typeof result === "function" ? result() : result;
    },
    input(id) {
      calls.push(`input:${id}`);
      return { ...incoming(route, "7", "/new older request"), id, workflow: null, target: null, state: "done", requestId: null, generation: null };
    },
    *admittedMessageIds() {
      calls.push("admitted");
      yield "9007199254740993.000100";
      yield "9007199254740993.000099";
    },
  };
  return { timeline: new DmTimeline(store), calls, messages, commands, active, invocation };
}

test("numeric admission uses the last eligible persisted row and first equal original event", () => {
  const dm = route("discord");
  const future = Array.from({ length: 24 }, (_, index) => message(`9007199254741${index}`, "future"));
  const first = message("9007199254740993", "the-first", "original-control");
  const second = message("09007199254740993", "the-second");
  const raw = JSON.stringify([first, ...future, second, message("5", "last-persisted-eligible")]);
  const older = fixture(dm, raw);
  const input = incoming(dm, "9007199254740994", "/new blocked");
  expect(older.timeline.admit(input, input.messageId, true)).toEqual({
    input: { ...input, route: { ...dm, topicId: "last-persisted-eligible" } }, metadata: {},
  });
  expect(older.calls).toEqual([older.messages]);

  for (const snapshot of [raw, JSON.stringify([first, ...future, message("bad clock", "unreachable")])]) {
    const edit = fixture(dm, snapshot);
    const revision = incoming(dm, first.messageId, "/main");
    expect(edit.timeline.admit(revision, revision.messageId, false)).toEqual({
      input: { ...revision, route: { ...dm, topicId: "the-first" } }, metadata: { "dm:control-edit:in": "true" },
    });
    expect(edit.calls).toEqual([edit.messages, "input:original-control"]);
  }
});

test("numeric control metadata is authored from the later independent snapshot", () => {
  const dm = route("telegram");
  const first = JSON.stringify(Array.from({ length: 24 }, (_, index) => message(`${10 + index}`, "first-read-only")));
  const prior = message("100", "retained", "noncanonical-\ud800");
  const expected = fixture(dm, first, JSON.stringify([prior], null, 2));
  const input = incoming(dm, "50", "/new");
  const topic = newLogicalTopicId(input.id);
  const actual = expected.timeline.admit(input, input.messageId, false);
  expect(actual.input.route.topicId).toBe(topic);
  expect(Object.entries(actual.metadata)).toEqual([
    [expected.messages, JSON.stringify([{ ...message("50", topic, input.id), receivedAt: input.receivedAt }, prior])],
    [expected.active, "retained"],
  ]);
  expect(expected.calls).toEqual([expected.messages, expected.messages]);
});

test("only empty timelines use the legacy active topic, and empty writes form a single row", () => {
  for (const platform of ["discord", "slack"] as const) {
    const dm = route(platform), clock = platform === "slack" ? "1.0" : "1";
    const input = incoming(dm, clock);
    for (const raw of [null, "[]", "[ ]"]) {
      const read = fixture(dm, raw, ...(platform === "slack" ? [raw] : []), "legacy-active");
      expect(read.timeline.admit(input, clock, false).input.route.topicId).toBe("legacy-active");
      expect(read.calls).toEqual([read.messages, ...(platform === "slack" ? [read.commands] : []), read.active]);

      const write = fixture(dm, raw, ...(platform === "slack" ? [raw] : []));
      expect(write.timeline.topicMetadata(input, "first")).toEqual({
        [write.messages]: JSON.stringify([{ ...message(clock, "first", input.id), receivedAt: input.receivedAt }]),
        [write.active]: "first",
      });
    }

    const future = JSON.stringify([message(platform === "slack" ? "2.0" : "2", "future")]);
    const read = fixture(dm, future, ...(platform === "slack" ? ["[]"] : []));
    expect(read.timeline.admit(input, clock, false).input.route.topicId).toBeUndefined();
    expect(read.calls).toEqual([read.messages, ...(platform === "slack" ? [read.commands] : [])]);
  }
});

test("Slack message admission preserves decimal equality, command exclusion, and stable anchor ties", () => {
  const dm = route("slack");
  const huge = "9007199254740993";
  const messages = JSON.stringify([
    message(`${huge}.1`, "equal-first"),
    ...Array.from({ length: 24 }, (_, index) => message(`${huge}.2${index}`, "future")),
    message(`0${huge}.1000`, "equal-last"),
  ]);
  const commands = JSON.stringify([
    command(null, 1, "no-anchor-low"), command(null, 2, "no-anchor-high"),
    command(`${huge}.1`, 11, "tie-first"), command(`${huge}.10000`, 9, "lower-insertion"),
    ...Array.from({ length: 24 }, (_, index) => command(`${huge}.3${index}`, index + 50, "future")),
    command(`0${huge}.10`, 11, "tie-last"),
  ]);
  for (const [clock, topicId] of [[".099", "no-anchor-high"], [".100", "equal-last"], [".10000001", "tie-last"]]) {
    const f = fixture(dm, messages, commands);
    const input = incoming(dm, `${huge}${clock}`);
    expect(f.timeline.admit(input, input.messageId, false)).toEqual({ input: { ...input, route: { ...dm, topicId } }, metadata: {} });
    expect(f.calls).toEqual([f.messages, f.commands]);
  }
});

test("Slack admission compares the message clock after reading both snapshots", () => {
  const dm = route("slack");
  const input = incoming(dm, "9.0");
  const f = fixture(dm, JSON.stringify([message("10.0", "after")]), () => {
    Object.assign(input, { messageId: "11.0" });
    return "[]";
  });
  const admitted = f.timeline.admit(input, "9.0", false).input;
  expect([admitted.messageId, admitted.route.topicId]).toEqual(["11.0", "after"]);
});

test("Slack admission reads a message clock accessor separately for each anchored boundary", () => {
  const dm = route("slack");
  const input = incoming(dm, "9.0");
  const f = fixture(dm, JSON.stringify([message("10.0", "first"), message("20.0", "second")]), () => {
    const clocks = ["11.0", "21.0", "22.0"];
    Object.defineProperty(input, "messageId", { get: () => clocks.shift() });
    return "[]";
  });
  const admitted = f.timeline.admit(input, "9.0", false).input;
  expect([admitted.messageId, admitted.route.topicId]).toEqual(["22.0", "second"]);
});

test("Slack JSON syntax fails at its read, but invalid shapes fail only after both snapshots are parsed", () => {
  const dm = route("slack");
  const input = incoming(dm, "10.0");
  const valid = JSON.stringify(Array.from({ length: 24 }, (_, index) => message(`${index}.0`, "topic")));
  const corrupt = valid.slice(0, -1);
  const first = fixture(dm, corrupt);
  expect(() => first.timeline.admit(input, input.messageId, false)).toThrow(SyntaxError);
  expect(first.calls).toEqual([first.messages]);

  for (const raw of [valid, `[null,${valid.slice(1)}`, `{"notAnArray":"${"x".repeat(1600)}"}`]) {
    const second = fixture(dm, raw, corrupt);
    expect(() => second.timeline.admit(input, input.messageId, false)).toThrow(SyntaxError);
    expect(second.calls).toEqual([second.messages, second.commands]);
  }

  const unusable = fixture(dm, "null", "[]");
  expect(() => unusable.timeline.admit(input, input.messageId, false)).toThrow(TypeError);
  expect(unusable.calls).toEqual([unusable.messages, unusable.commands]);
  const failedRead = new Error("read failed");
  const read = fixture(dm, valid, failedRead);
  expect(() => read.timeline.admit(input, input.messageId, false)).toThrow(failedRead);
  expect(read.calls).toEqual([read.messages, read.commands]);
});

test("Slack command metadata anchors to durable messages, without reading them before the command snapshot", () => {
  const dm = route("slack");
  const input = incoming(dm, null, "/new");
  const f = fixture(dm, "[]", null, "[]");
  expect(Object.entries(f.timeline.topicMetadata(input, "selected"))).toEqual([
    [f.commands, JSON.stringify([{ eventId: input.id, invocationId: input.invocationId,
      anchorMessageId: "9007199254740993.000100", insertionOrder: 1, topicId: "selected" }])],
    [f.active, "selected"],
  ]);
  expect(f.calls).toEqual([f.commands, f.invocation, "admitted", f.messages]);
});

test("Slack command metadata preserves route getter reads installed by the message lookup", () => {
  const dm = route("slack"), input = incoming(dm, null, "/new");
  let reads = 0;
  const f = fixture(dm, null, () => {
    Object.defineProperty(input, "route", { get: () => ++reads === 1 ? dm : { ...dm, channelId: "other" } });
    return "[]";
  });
  expect(f.timeline.topicMetadata(input, "first", null)).toEqual({
    [f.commands]: JSON.stringify([{ ...command(null, 1, "first"), eventId: input.id, invocationId: input.invocationId }]),
    [f.active]: "first",
  });
  expect([f.calls, reads]).toEqual([[f.commands, f.messages], 1]);
});

test("numeric metadata inserts after equal clocks and checks conflicts even for a duplicate event", () => {
  for (const platform of ["discord", "telegram", "kakao"] as const) {
    const dm = route(platform);
    const before = Array.from({ length: 18 }, (_, i) => message(String(i), "older"));
    const equal = [message("0018", "same", "oldest"), message("018", "same", "middle")];
    const future = message("9007199254740993", "latest");
    const raw = JSON.stringify([...before, ...equal, future]);
    const input = incoming(dm, "18", "/new");
    const appended = fixture(dm, raw);
    expect(Object.entries(appended.timeline.topicMetadata(input, "same"))).toEqual([
      [appended.messages, JSON.stringify([...before, ...equal, { ...message("18", "same", input.id), receivedAt: 123 }, future])],
      [appended.active, "latest"],
    ]);
    expect(appended.calls).toEqual([appended.messages]);

    const duplicate = fixture(dm, raw);
    expect(duplicate.timeline.topicMetadata({ ...input, id: "oldest", messageId: "24" }, null)).toEqual({
      [duplicate.messages]: raw, [duplicate.active]: "latest",
    });
    expect(duplicate.calls).toEqual([duplicate.messages]);

    const conflict = fixture(dm, JSON.stringify([...before, ...equal, message("18", "other"), { ...future, messageId: "bad" }]));
    expect(() => conflict.timeline.topicMetadata({ ...input, id: "oldest" }, "same"))
      .toThrow("A message cannot establish conflicting DM topic boundaries");
    expect(conflict.calls).toEqual([conflict.messages]);
  }
});

test("duplicate and conflicting numeric boundaries never evaluate a new timestamp", () => {
  const dm = route("discord");
  for (const size of [1, 64]) {
    const raw = JSON.stringify(Array.from({ length: size }, (_, i) => message(String(i), "old", `e${i}`)));
    const input = { ...incoming(dm, "0"), id: "e0", get receivedAt(): number { throw new Error("unexpected timestamp read"); } };
    const repeated = fixture(dm, raw);
    expect(repeated.timeline.topicMetadata(input, "old")).toEqual({ [repeated.messages]: raw, [repeated.active]: "old" });
    expect(() => fixture(dm, raw).timeline.topicMetadata(input, "changed")).toThrow("A message cannot establish conflicting DM topic boundaries");
  }
});

test("legacy metadata storage retains JS number normalization, key order and string escaping", () => {
  const dm = route("discord");
  const pad = JSON.stringify(Array.from({ length: 18 }, (_, i) => message(String(i), "older")));
  const first = '{"eventId":"before","messageId":"020","receivedAt":100000000000000001,"topicId":"\\u0061"}';
  const second = '{"receivedAt":-0,"2":"second key","1":"first key","topicId":"\\ud800🐈","eventId":"last","messageId":"22"}';
  const raw = pad.slice(0, -1) + "," + first + ",\n" + second + "]";
  const input = { ...incoming(dm, "21", "/new"), id: 'new"\\\udc00', receivedAt: 1e21 };
  const f = fixture(dm, raw);
  const stored = JSON.parse(raw);
  stored.splice(-1, 0, { eventId: input.id, messageId: "21", receivedAt: 1e21, topicId: null });
  expect(Object.entries(f.timeline.topicMetadata(input, null))).toEqual([
    [f.messages, JSON.stringify(stored)], [f.active, "\ud800🐈"],
  ]);
  expect(f.calls).toEqual([f.messages]);
});

test("Slack message metadata uses the last stable command tie and reads a rejected second snapshot once", () => {
  const dm = route("slack"), clock = "9007199254740993.123456789";
  const messages = Array.from({ length: 24 }, (_, i) => message(`9007199254740993.0${String(i).padStart(4, "0")}`, "past"));
  const commands = Array.from({ length: 24 }, (_, i) => command(null, i, "older"));
  commands.push(command(clock, 24, "first"), command(`0${clock}0`, 24, null));
  const raw = JSON.stringify(messages), input = incoming(dm, clock, "/new");
  const f = fixture(dm, raw, JSON.stringify(commands));
  expect(Object.entries(f.timeline.topicMetadata(input, "new"))).toEqual([
    [f.messages, JSON.stringify([...messages, { ...message(clock, "new", input.id), receivedAt: 123 }])], [f.active, ""],
  ]);
  expect(f.calls).toEqual([f.messages, f.commands]);

  for (const [second, error] of [["[", SyntaxError], ["null", TypeError]] as const) {
    const invalid = fixture(dm, raw, second);
    expect(() => invalid.timeline.topicMetadata(input, "new")).toThrow(error);
    expect(invalid.calls).toEqual([invalid.messages, invalid.commands]);
  }
  const conflict = fixture(dm, JSON.stringify([...messages, message(clock, "conflict")]), "[");
  expect(() => conflict.timeline.topicMetadata(input, "new")).toThrow("A message cannot establish conflicting DM topic boundaries");
  expect(conflict.calls).toEqual([conflict.messages]);
});

test("Slack legacy command ranking keeps the message row formed before the command read", () => {
  const dm = route("slack");
  for (const size of [1, 24]) {
    const input = incoming(dm, "100.0");
    const earlier = Array.from({ length: size }, (_, i) => message(`${i}.0`, "earlier"));
    const f = fixture(dm, JSON.stringify(earlier), () => {
      input.id = "changed-during-command-read";
      input.receivedAt = 999;
      return JSON.stringify([command("99.0", 1, "command")], null, 2);
    });
    expect(f.timeline.topicMetadata(input, "new")).toEqual({
      [f.messages]: JSON.stringify([...earlier, { ...message("100.0", "new", "in"), receivedAt: 123 }]),
      [f.active]: "new",
    });
    expect(f.calls).toEqual([f.messages, f.commands]);
  }
});

test("Slack command metadata preserves the first invocation and resolves a legacy anchor only once", () => {
  const dm = route("slack"), input = incoming(dm, null, "/new");
  const older = Array.from({ length: 24 }, (_, i) => command(null, i + 1, "all-older"));
  const existing = { ...command(null, 30, "same"), invocationId: input.invocationId, eventId: input.id };
  for (const tail of [[{ ...existing, topicId: "ignore-later" }], [null]] as const) {
    const raw = JSON.stringify([...older, existing, ...tail]);
    const duplicate = fixture(dm, raw);
    expect(duplicate.timeline.topicMetadata(input, "same")).toEqual({});
    expect(duplicate.calls).toEqual([duplicate.commands]);
    const conflict = fixture(dm, raw);
    expect(() => conflict.timeline.topicMetadata(input, "changed")).toThrow("Slack command boundary identity conflict");
    expect(conflict.calls).toEqual([conflict.commands]);
  }

  const raw = JSON.stringify(older);
  const fallback = fixture(dm, raw, null, ' [ {"topicId":"late","messageId":"9007199254740993.000101"} ] ');
  expect(Object.entries(fallback.timeline.topicMetadata(input, null))).toEqual([
    [fallback.commands, JSON.stringify([...older, { eventId: input.id, invocationId: input.invocationId,
      anchorMessageId: "9007199254740993.000100", insertionOrder: 25, topicId: null }])],
    [fallback.active, "late"],
  ]);
  expect(fallback.calls).toEqual([fallback.commands, fallback.invocation, "admitted", fallback.messages]);

  const anchorConflict = fixture(dm, raw, '{"invocationId":"wrong"}', "[");
  expect(() => anchorConflict.timeline.topicMetadata(input, "new")).toThrow("Slack invocation anchor identity conflict");
  expect(anchorConflict.calls).toEqual([anchorConflict.commands, anchorConflict.invocation]);
  const malformed = fixture(dm, raw.slice(0, -1));
  expect(() => malformed.timeline.topicMetadata(input, "new")).toThrow(SyntaxError);
  expect(malformed.calls).toEqual([malformed.commands]);
});

test("explicit DM lookup uses the first topic match and still verifies the original input", () => {
  const dm = { ...route("slack"), topicId: "selected" };
  const key = physicalRouteKey(dm);
  const messages = `dm:boundaries:${key}`, commands = `dm:command-boundaries:${key}`;
  const others = Array.from({ length: 36 }, (_, i) => message(`${i}.0`, "other"));
  let raw = JSON.stringify([...others, message("40.0", dm.topicId, "first"), message("41.0", dm.topicId, "second")]);
  const commandRows = JSON.stringify([...others.map((_, i) => command(`${i}.0`, i, "other")),
    { ...command(null, 37, dm.topicId), eventId: "second" }]);
  const calls: string[] = [];
  const timeline = new DmTimeline({
    getMeta(key) { calls.push(key); return key === messages ? raw : commandRows; },
    input(id) {
      calls.push(id);
      return { ...incoming(dm, "40.0", id === "first" ? " /new " : "/new task"), id,
        workflow: null, target: null, state: "done", requestId: null, generation: null };
    },
    *admittedMessageIds() { throw new Error("unexpected admitted-message scan"); },
  });
  expect(timeline.isExplicitTopic(dm)).toBe(true);
  expect(calls.splice(0)).toEqual([messages, "first"]);
  raw = JSON.stringify(others);
  expect(timeline.isExplicitTopic(dm)).toBe(false);
  expect(calls.splice(0)).toEqual([messages, commands, "second"]);
  raw = JSON.stringify([message("1.0", "first-topic", "second"), message("2.0", "second-topic", "first")]);
  let topicReads = 0;
  const observed = new Proxy(dm, {
    get(target, field, receiver) {
      if (field === "topicId" && calls.length) return ++topicReads === 1 ? "other-topic" : "second-topic";
      return Reflect.get(target, field, receiver);
    },
    getOwnPropertyDescriptor(target, field) {
      if (calls.length) throw new Error("unexpected inspection after reading the snapshot");
      return Reflect.getOwnPropertyDescriptor(target, field);
    },
  });
  expect(timeline.isExplicitTopic(observed)).toBe(true);
  expect(calls.splice(0)).toEqual([messages, "first"]);
  expect(topicReads).toBe(2);
  raw = JSON.stringify([message("1.0", dm.topicId, "first"), ...others]).slice(0, -1);
  expect(() => timeline.isExplicitTopic(dm)).toThrow(SyntaxError);
  expect(calls).toEqual([messages]);
});
