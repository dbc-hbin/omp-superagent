import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Inbound, Lane, Route } from "../src/contracts";
import { Store } from "../src/storage/store";

const stores: Store[] = [];
const directories: string[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});
function open(path: string): Store {
  const store = new Store(path);
  stores.push(store);
  return store;
}
function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "omp-superagent-store-"));
  directories.push(directory);
  const path = join(directory, "coordination.sqlite");
  return { store: open(path), path };
}
const route: Route = {
  platform: "discord", accountId: "account", authorityId: "owner",
  guildId: "guild", channelId: "channel", threadId: "thread",
};
const inbound = (id: string): Inbound => ({
  id, route, messageId: "message-" + id, text: "request " + id, receivedAt: 100, attachments: [],
});
function savedLane(store: Store, remote?: Lane["remote"]) {
  store.receive(inbound("seed"), null);
  return store.createLane({
    id: "lane", route, title: "Work", cwd: "/workspace", repoRoot: null, brief: "Task", acceptance: [],
    model: { provider: "openai", id: "model" }, modelReason: null, modelPreset: null, modelPresetSnapshot: null,
    workState: "open", runtimeState: "running", sessionFile: "/workspace/lane.jsonl", sessionId: "session",
    socketPath: "/workspace/lane.sock", generation: 0, pid: null, createdAt: 100, lastActivityAt: 100, result: null,
    ...(remote ? { remote } : {}),
  }, "seed");
}

test("original admission, authority and ordering survive duplicate intake and reopen", async () => {
  const { store, path } = fixture();
  const input = { ...inbound("one"), reply: { messageId: "prior", authorId: "owner", text: "Original context" } };
  const accepted = await Promise.all([0, 1].map(() => Promise.resolve().then(() => store.receive(input, null))));
  expect(accepted.filter(Boolean)).toHaveLength(1);
  expect(store.receive(inbound("two"), "main")).toBe(true);
  expect(() => store.receive({ ...input, text: "Changed task" }, null)).toThrow("identity conflict");
  expect(() => store.receive({ ...input, route: { ...route, authorityId: "another" } }, null)).toThrow("identity conflict");
  store.close();
  const reopened = open(path);
  expect(reopened.receive(input, "main")).toBe(false);
  expect(reopened.inputs().map(input => input.id)).toEqual(["one", "two"]);
  expect(reopened.input("one")).toMatchObject({ target: null, route, text: input.text, reply: input.reply });
});

test("settlement and one source-bound answer commit atomically and remain durable", () => {
  const { store, path } = fixture();
  const answerModel = "omp:openai-codex/gpt-6.3-astra-high";
  const lane = savedLane(store);
  const laneModel = "omp:openai-codex/gpt-6.3-astra-minimal";
  store.updateLane(lane.id, lane.generation, { modelLabel: laneModel });
  const input = inbound("request");
  store.receive(input, "main", { "user-source:request": "true" });
  store.submit(input.id, "native-request", 0);
  store.queueOutput({ id: "occupied", sourceId: "another", route, text: "Another output" });
  expect(() => store.settle(input.id, "done", { id: "occupied", text: "Answer" })).toThrow("identity conflict");
  expect(store.input(input.id)?.state).toBe("submitted");
  expect(store.settle(input.id, "done", { id: "request:answer", text: "Answer", answerModel })).toBe(true);
  expect(store.settle(input.id, "done", { id: "extra", text: "Duplicate" })).toBe(false);
  store.close();
  const reopened = open(path);
  expect(reopened.input(input.id)).toMatchObject({ state: "done", requestId: "native-request" });
  expect(reopened.outputs().filter(output => output.sourceId === input.id)).toHaveLength(1);
  expect(reopened.output("request:answer")).toMatchObject({
    state: "pending", sourceId: input.id, route, text: "Answer", answerModel, laneModel, replyTo: { route, messageId: input.messageId },
  });
  reopened.updateLane(lane.id, lane.generation, { modelLabel: "omp:openai-codex/gpt-6.3-astra-high" });
  expect(reopened.queueOutput({ id: "request:answer", sourceId: input.id, route, text: "Answer", answerModel })).toBe(false);
  expect(reopened.output("request:answer")?.laneModel).toBe(laneModel);
  expect(() => reopened.queueOutput({ id: "request:answer", sourceId: input.id, route, text: "Answer", answerModel,
    laneModel: "omp:openai-codex/gpt-6.3-astra-high" })).toThrow("identity conflict");
  for (const [id, destination] of [["channel", { ...route, threadId: null }],
    ["unbound-thread", { ...route, threadId: "another" }]] as const) {
    reopened.receive({ ...inbound(id), route: destination }, "main");
    reopened.settle(id, "done", { id: id + ":answer", text: "HEAD only", answerModel });
    expect(reopened.output(id + ":answer")?.laneModel).toBeUndefined();
  }
  expect(() => reopened.queueOutput({ id: "request:answer", sourceId: input.id, route, text: "Answer",
    answerModel: "agy:gemini-4-neon-high" })).toThrow("identity conflict");
  expect(() => reopened.queueOutput({ id: "request:answer", sourceId: input.id, route, text: "Replacement" })).toThrow();
  expect(reopened.nextGeneration(lane.id).modelLabel).toBeNull();
  expect(reopened.getMeta("agy:memory:revision")).toBeNull();
  const agy = inbound("agy-record");
  reopened.receive(agy, "main", { [`user-source:${agy.id}`]: "true" });
  reopened.submit(agy.id, "acp-request", 2);
  const admission = { sessionId: "agy-native", requestId: "acp-request", generation: 2, cwd: "/source/workspace",
    model: { provider: "agy", id: "native-model" } };
  reopened.setMeta(`agy:request:${agy.id}`, JSON.stringify(admission));
  expect(reopened.pendingAgyMemory()).toEqual([]);
  reopened.settle(agy.id, "done", { id: `${agy.id}:answer`, text: "AGY observed result" });
  expect(reopened.getMeta("agy:memory:revision")).toBe("1");
  expect(reopened.settle(agy.id, "done")).toBe(false);
  expect(reopened.getMeta("agy:memory:revision")).toBe("1");
  reopened.setMeta(`agy:request:${agy.id}:terminal`, JSON.stringify({ sessionId: "other-session", stopReason: "end_turn" }));
  expect(reopened.pendingAgyMemory()[0]?.nativeStopReason).toBeNull();
  reopened.setMeta(`agy:request:${agy.id}:terminal`, JSON.stringify({ sessionId: admission.sessionId, stopReason: "end_turn", turnId: "turn", at: 200 }));
  const record = reopened.pendingAgyMemory()[0]!;
  expect(record).toMatchObject({ input: { id: agy.id, state: "done" }, source: { id: agy.id, state: "done" },
    sessionId: admission.sessionId, cwd: admission.cwd, model: admission.model,
    result: "AGY observed result", resultState: "pending", nativeStopReason: "end_turn", nativeTurnId: "turn", nativeCompletedAt: 200 });
  reopened.setMeta(record.key, JSON.stringify({ state: "attempted" }));
  reopened.close();
  const restored = open(path);
  expect(restored.pendingAgyMemory()).toEqual([]);
  expect(restored.agyMemoryReceipts()).toEqual({ stored: 0, uncertain: 1 });
  restored.setMeta(record.key, JSON.stringify({ state: "stored", memoryId: "native-memory" }));
  expect(restored.agyMemoryReceipts()).toEqual({ stored: 1, uncertain: 0 });
  const held = inbound("agy-held");
  restored.receive(held, "main", { [`user-source:${held.id}`]: "true" });
  restored.submit(held.id, "acp-held", 3);
  restored.setMeta(`agy:request:${held.id}`, JSON.stringify({ sessionId: "agy-native", requestId: "wrong-request", generation: 3 }));
  restored.settle(held.id, "uncertain");
  expect(restored.pendingAgyMemory()).toEqual([]);
  restored.setMeta(`agy:request:${held.id}`, JSON.stringify({ sessionId: "agy-native", requestId: "acp-held", generation: 3 }));
  const uncertain = restored.pendingAgyMemory()[0]!;
  expect(uncertain).toMatchObject({ input: { state: "uncertain" }, nativeStopReason: null, result: null, cwd: null });
  restored.setMeta(uncertain.key, JSON.stringify({ state: "uncertain" }));
  restored.settle(held.id, "cancelled");
  const resolved = restored.pendingAgyMemory()[0]!;
  expect(resolved.input.state).toBe("cancelled");
  expect(resolved.key).not.toBe(uncertain.key);
  expect(restored.getMeta("agy:memory:revision")).toBe("3");
  expect(restored.agyMemoryReceipts()).toEqual({ stored: 1, uncertain: 1 });
});

test("HEAD continuity reuses bounded visible owner exchanges without crossing routes or reviving work", () => {
  const { store, path } = fixture();
  const answer = (id: string, options: { route?: Route; original?: boolean; sent?: boolean;
    state?: "done" | "uncertain"; control?: boolean; long?: boolean; agy?: boolean } = {}) => {
    const input = { ...inbound(id), route: options.route ?? route, text: options.long ? "O".repeat(1500) : `owner ${id}` };
    store.receive(input, "main", options.original === false ? { [`activity-source:${id}`]: "omp" } : { [`user-source:${id}`]: "true" });
    store.submit(id, `native-${id}`, 0);
    if (options.agy) store.setMeta(`agy:request:${id}`, JSON.stringify({ sessionId: "agy-session", generation: 0, requestId: `native-${id}` }));
    const outputId = `${id}:${options.control ? "head-control" : "answer"}`;
    store.settle(id, options.state ?? "done", { id: outputId, text: options.long ? "H".repeat(1500) : `head ${id}` });
    if (options.sent !== false) { store.claimOutput(outputId); store.finishOutput(outputId, "sent", `remote-${id}`); }
  };
  answer("omp");
  answer("agy", { agy: true });
  answer("internal", { original: false });
  answer("control", { control: true });
  answer("unsent", { sent: false });
  answer("uncertain", { state: "uncertain" });
  answer("other-owner", { route: { ...route, authorityId: "someone-else" } });
  answer("other-thread", { route: { ...route, threadId: "another-thread" } });
  answer("other-topic", { route: { ...route, topicId: "another-topic" } });
  store.receive(inbound("current"), "main", { "user-source:current": "true" });
  answer("later");
  const expected: ReturnType<Store["recentHeadConversation"]> = [
    { sourceId: "omp", engine: "omp", owner: "owner omp", head: "head omp" },
    { sourceId: "agy", engine: "agy", owner: "owner agy", head: "head agy" },
  ];
  expect(store.recentHeadConversation("current")).toEqual(expected);
  expect(store.recentHeadConversation("internal")).toEqual([]);
  expect(store.recentHeadConversation("missing")).toEqual([]);
  expect(store.input("current")?.state).toBe("pending");
  expect(store.input("uncertain")?.state).toBe("uncertain");
  for (let i = 0; i < 8; i++) answer(`long-${i}`, { long: true, agy: i === 7 });
  store.receive(inbound("next"), "main", { "user-source:next": "true" });
  store.close();
  const reopened = open(path);
  expect(reopened.recentHeadConversation("current")).toEqual(expected);
  const bounded = reopened.recentHeadConversation("next");
  expect(bounded.map(item => item.sourceId)).toEqual(["long-2", "long-3", "long-4", "long-5", "long-6", "long-7"]);
  expect(bounded.every(item => item.owner.length === 1000 && item.head.length === 1000)).toBe(true);
  expect(bounded.at(-1)?.engine).toBe("agy");
});

test("delivery recovery preserves sent receipts and quarantines ambiguity without replay", () => {
  const { store, path } = fixture();
  store.receive(inbound("running"), "main");
  store.submit("running", "native-running", 0);
  for (const id of ["pending", "sent", "inflight", "uncertain"])
    store.queueOutput({ id, sourceId: "running", route, text: id });
  for (const id of ["sent", "inflight", "uncertain"]) expect(store.claimOutput(id)).toBe(true);
  store.finishOutput("sent", "sent", "confirmed-remote-id");
  store.finishOutput("uncertain", "uncertain", undefined, "Connection lost after write");
  store.close();
  const reopened = open(path);
  reopened.recoverDeliveries();
  reopened.recoverDeliveries();
  expect(reopened.input("running")).toMatchObject({ state: "submitted", requestId: "native-running", generation: 0 });
  expect(reopened.output("sent")).toMatchObject({ state: "sent", remoteId: "confirmed-remote-id" });
  expect(reopened.output("inflight")?.state).toBe("uncertain");
  expect(reopened.output("uncertain")?.state).toBe("uncertain");
  expect(reopened.outputs().map(output => output.id)).toEqual(["pending"]);
  for (const id of ["sent", "inflight", "uncertain"]) expect(reopened.claimOutput(id)).toBe(false);
  expect(reopened.claimOutput("pending")).toBe(true);
});

test("one writer owns the ledger and cancellation cannot become a late answer", () => {
  const { store, path } = fixture();
  expect(() => new Store(path)).toThrow();
  store.receive(inbound("cancelled"), "main");
  expect(store.settle("cancelled", "cancelled")).toBe(true);
  store.close();
  const reopened = open(path);
  expect(reopened.settle("cancelled", "done", { id: "late-answer", text: "Too late" })).toBe(false);
  expect(reopened.input("cancelled")?.state).toBe("cancelled");
  expect(reopened.output("late-answer")).toBeNull();
});

for (const redirected of [false, true]) test(`topic lane progress and results reach HEAD on the recorded ${redirected ? "child" : "original"} route`, () => {
  const { store } = fixture();
  const source = { ...inbound("owner"), route: redirected ? { ...route, threadId: null } : route };
  const id = "handoff:owner:lane";
  savedLane(store);
  store.receive(source, null, { "user-source:owner": "true", "topic-owner:owner": "lane" });
  store.receive({ ...source, id, route }, "lane", { [`handoff-source:${id}`]: source.id });
  if (redirected) store.setMeta("head-delivery:owner", JSON.stringify({ source: source.route, destination: route, laneId: "lane" }));
  store.settle(source.id, "done");
  store.submit(id, "native-lane", 0);
  expect(store.progress(id, 1, "session", "stale", "Old generation")).toBe(false);
  expect(store.progress(id, 0, "session", "start", "Starting the task")).toBe(true);
  expect(store.progress(id, 0, "session", "checkpoint", "Verified a milestone")).toBe(true);
  expect(store.progress(id, 0, "session", "checkpoint", "Verified a milestone")).toBe(false);
  expect(store.input(`progress:${id}:start`)?.state).toBe("cancelled");
  const progressId = `progress:${id}:checkpoint`;
  expect(store.input(progressId)).toMatchObject({ target: "main", route, state: "pending" });
  expect(store.outputs()).toEqual([]);
  store.setMeta("main:sessionId", "head-session");
  store.submit(progressId, "native-head-progress", 0);
  store.settle(progressId, "done", { id: "head-progress", text: "HEAD reviewed the milestone" });
  expect(store.claimOutput("head-progress")).toBe(true);
  store.finishOutput("head-progress", "sent", "remote-progress");

  const evidence = [{ kind: "file" as const, ref: "/workspace/result", fingerprint: "a".repeat(64) }];
  expect(store.recordLaneReport(id, 0, "session", "evidence", { status: "progress", summary: "Changed file", evidence }, 200)).toBe(true);
  expect(store.recordLaneReport(id, 0, "session", "same-evidence", { status: "progress", summary: "Unchanged file", evidence }, 201)).toBe(false);
  expect(store.lane("lane")?.observation?.lastEvidenceAt).toBe(200);
  const waiting = { kind: "tool" as const, id: "native-tool", target: "Verification" };
  expect(store.recordLaneReport(id, 0, "session", "wait", { status: "waiting", summary: "Verification running", waiting, evidence: [] }, 202)).toBe(true);
  expect(store.resolveLaneWaiting(id, 0, "session", "tool", waiting.id)).toBe(true);
  expect(store.lane("lane")?.observation?.waiting).toBeNull();
  expect(store.outputs()).toEqual([]);
  const pending = store.inputs("main", "pending");
  expect(pending).toHaveLength(1);
  store.settle(id, "done", { id: `${id}:answer`, text: "Raw lane result" });
  expect(store.input(pending[0]!.id)?.state).toBe("cancelled");
  expect(store.output(`${id}:answer`)).toBeNull();
  const reportId = `report:${id}`;
  expect(store.input(reportId)).toMatchObject({ target: "main", route, state: "pending" });
  expect(store.ownerSource(reportId)?.id).toBe(source.id);
  expect(store.input(source.id)?.route).toEqual(source.route);
  store.submit(reportId, "native-head-result", 0);
  store.settle(reportId, "done", { id: "head-result", text: "HEAD verified the result" });
  expect(store.outputs().map(output => [output.id, output.route, output.text])).toEqual([
    ["head-result", route, "HEAD verified the result"],
  ]);
  expect(store.output("head-result")?.replyTo?.messageId).toBe(redirected ? undefined : source.messageId!);
});

for (const remote of [false, true]) test(`${remote ? "remote" : "local"} manager file returns preserve original and confirmed child boundaries`, () => {
  const { store } = fixture();
  const lane = savedLane(store, remote ? { workerId: "worker", stateDir: "/worker/state", repoId: "b".repeat(64), revision: "a".repeat(40), subdir: "" } : undefined);
  const admit = (messageId: string, destination = route, original = true) => {
    const source = { ...inbound(`discord:account:${messageId}:original`), route: destination, messageId, text: "attach: result.txt\nSend the result" };
    store.receive(source, "main", original ? { [`user-source:${source.id}`]: "true" } : {});
    const id = `handoff:${source.id}:${lane.id}`;
    store.receive({ ...source, id, route }, lane.id, { [`handoff-source:${id}`]: source.id });
    return { source, id };
  };
  const same = admit("same");
  expect(store.resultAttachmentDelivery(same.id)).toMatchObject({ source: { id: same.source.id }, route, outputSourceId: same.source.id });
  expect(store.resultAttachmentDelivery(admit("internal", route, false).id)).toBeNull();
  expect(store.resultAttachmentDelivery(admit("other-authority", { ...route, authorityId: "another" }).id)).toBeNull();
  const parent = admit("parent", { ...route, threadId: null });
  expect(store.resultAttachmentDelivery(parent.id)).toBeNull();
  store.createLane({ ...lane, model: lane.model! }, parent.id);
  const kickoff = `${parent.source.id}:kickoff`;
  store.setMeta(`kickoff-output:${parent.id}`, kickoff);
  store.queueOutput({ id: kickoff, sourceId: parent.id, route, text: "Starting work" });
  expect(store.resultAttachmentDelivery(parent.id)).toBeNull();
  store.claimOutput(kickoff);
  store.finishOutput(kickoff, "sent", "confirmed-kickoff");
  expect(store.resultAttachmentDelivery(parent.id)?.route).toEqual(parent.source.route);
  store.setMeta(`handoff-route-result:${parent.source.id}`, JSON.stringify(route));
  expect(store.resultAttachmentDelivery(parent.id)).toMatchObject({ route, outputSourceId: parent.id });
  store.settle(same.source.id, "cancelled");
  expect(store.resultAttachmentDelivery(same.id)).toBeNull();
});
