import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { Client, Collection, type ClientUser, type Message } from "discord.js";
import { physicalRoute, physicalRouteKey, routeKey, routingConversation, type Approval, type Inbound, type Lane, type LaneModel, type Route } from "../src/contracts.ts";
import { DiscordMessenger } from "./oracles/bun-gateway/discord.ts";
import { extractDiscordCards } from "./oracles/bun-gateway/discord-markdown.ts";
import { GatewayStore } from "./oracles/bun-gateway/gateway-store";
import { Store } from "../src/storage/store.ts";
import { lanePlacement, readLaneRows } from "../src/lane/lane-rows";
import { TOPIC_CHOICE_WAIT_MS } from "../src/routing/topic-request";
import type { LaneReport } from "../src/lane/lane-report";
import type { HeadRecoveryAttempt } from "../src/contracts";
import { acknowledgeDecision, decisionId, decisionViews } from "../src/lane/decisions";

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
function fixture(): { store: Store; path: string; directory: string } {
  const directory = mkdtempSync(join(tmpdir(), "omp-superagent-store-"));
  directories.push(directory);
  const path = join(directory, "coordination.sqlite");
  return { store: open(path), path, directory };
}
const LEGACY_DEFERRED_ROUTING = "intake:deferred-routing";
function legacyDeferredQueue(inputs: readonly Inbound[]): string {
  const directory = mkdtempSync(join(tmpdir(), "omp-superagent-legacy-deferred-"));
  directories.push(directory);
  const path = join(directory, "coordination.sqlite");
  using db = new Database(path);
  db.run("CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  db.query("INSERT INTO metadata VALUES (?, ?)").run(LEGACY_DEFERRED_ROUTING, JSON.stringify(inputs));
  return path;
}
function route(patch: Partial<Route> = {}): Route {
  return {
    platform: "discord", accountId: "account", authorityId: "owner", guildId: "guild",
    channelId: "channel", threadId: "thread", ...patch,
  };
}
function inbound(id: string, destination = route()): Inbound {
  return { id, route: destination, messageId: `message-${id}`, text: `request ${id}`, receivedAt: 100, attachments: [] };
}
type SelectedLane = Lane & { model: LaneModel; modelReason: string };
function lane(id = "lane", destination = route(), patch: Partial<SelectedLane> = {}): SelectedLane {
  return {
    id, route: destination, title: "A bounded task", cwd: "/workspace/repo", repoRoot: "/workspace/repo",
    model: { provider: "fixture", id: "capable" }, modelReason: "Native judge selected this model for the task.",
    modelPreset: null,
    modelPresetSnapshot: null,
    brief: "Use this isolated conversation", acceptance: ["Verified result"], workState: "open",
    runtimeState: "unloaded", sessionFile: `/sessions/${id}.jsonl`, sessionId: null,
    socketPath: `/sockets/${id}.sock`, generation: 0, pid: null, createdAt: 100,
    lastActivityAt: 100, result: null, ...patch,
  };
}
function admitLane(store: Store, id = "lane", destination = route()): Lane {
  store.receive(inbound(`source-${id}`, destination), null);
  return store.createLane(lane(id, destination), `source-${id}`);
}
function approval(id = "approval", target = "lane", generation = 0): Approval {
  return {
    id, target, generation, requestId: "native-dialog", route: route(),
    request: { method: "confirm", title: "Allow action?" }, state: "pending", remoteId: null,
  };
}
function decisionApproval(): Approval {
  const id = decisionId("decision-session", "decision-tool");
  return { ...approval("decision-approval", "main"), decision: { id, sourceId: "owner-request", sessionId: "decision-session" },
    request: { method: "ask", questions: [
      { id: `${id}:0`, question: "Which storage?", options: [{ label: "SQLite", description: "No new service" }, { label: "Redis" }], recommended: 0 },
      { id: `${id}:1`, question: "Which checks?", options: [{ label: "Unit" }, { label: "Native" }], multi: true },
    ] } };
}
function storedOutput(path: string, id: string): { state: string; remote_id: string | null } | null {
  const db = new Database(path, { readonly: true });
  try {
    return db.query("SELECT state, remote_id FROM outputs WHERE id = ?").get(id) as {
      state: string; remote_id: string | null;
    } | null;
  } finally {
    db.close();
  }
}

describe("durable coordination store", () => {
  test("a duplicate goal resume cannot reopen a later pause or replace the first native receipt", () => {
    const { store } = fixture();
    const lane = admitLane(store);
    const source = inbound("goal-control", lane.route);
    store.receive(source, "main");
    store.settle(source.id, "done");
    const owner = { requestId: "first-resume", generation: lane.generation, sessionId: "goal-session",
      sessionFile: lane.sessionFile, cursor: "paused-entry", goalId: "goal" };
    store.updateLane(lane.id, lane.generation, { workState: "paused", sessionId: owner.sessionId });
    const input = { ...source, id: `resume:${source.id}:${lane.id}` };
    expect(store.submitGoalResume(input, lane.id, source.id, owner, "paused")).toMatchObject({ state: "submitted", requestId: owner.requestId });
    expect(store.lane(lane.id)?.workState).toBe("open");
    store.settle(input.id, "cancelled");
    store.updateLane(lane.id, lane.generation, { workState: "paused", runtimeState: "idle" });
    expect(() => store.submitGoalResume(input, lane.id, source.id, { ...owner, requestId: "second-resume" }, "paused")).toThrow();
    expect(store.lane(lane.id)).toMatchObject({ workState: "paused", runtimeState: "idle" });
    expect(store.input(input.id)).toMatchObject({ state: "cancelled", requestId: owner.requestId });
    expect(JSON.parse(store.getMeta(`native-goal-resume-owner:${input.id}`)!)).toEqual(owner);
  });

  test("legacy deferred routing migrates once in receipt order with exact inputs and conversation scope", () => {
    const first = {
      ...inbound("old-first", route({ topicId: "logical-topic" })), receivedAt: 300,
      reply: { messageId: "original-message", authorId: null, text: "Original reply snapshot" },
    };
    const elsewhere = inbound("old-elsewhere", route({ channelId: "a-channel" }));
    const sameChannel = inbound("old-next", route({ threadId: "other-thread" }));
    const path = legacyDeferredQueue([first, elsewhere, sameChannel]);
    const store = open(path);
    const queue = store.deferredRouting;

    expect(store.getMeta(LEGACY_DEFERRED_ROUTING)).toBeNull();
    expect(queue.idsBefore(sameChannel.id)).toEqual([first.id, elsewhere.id]);
    expect(queue.input(first.id)).toEqual(first);
    expect(queue.input(sameChannel.id)).toEqual(sameChannel);
    expect(queue.conversations()).toEqual([routingConversation(first.route), routingConversation(elsewhere.route)]);
    expect(queue.head(routingConversation(sameChannel.route))).toBe(first.id);
    expect(queue.head(routingConversation(elsewhere.route))).toBe(elsewhere.id);
    expect(queue.reconcile({ ...first, reply: { ...first.reply, text: "New context must not replace the receipt" } })).toBe(true);
    expect(queue.input(first.id)).toEqual(first);
    expect(store.input(first.id)).toBeNull();
    queue.remove(first.id);
    const appended = inbound("new");
    queue.enqueue(appended);
    store.close();

    const reopened = open(path).deferredRouting;
    expect(reopened.idsBefore("unqueued")).toEqual([elsewhere.id, sameChannel.id, appended.id]);
    expect(reopened.head(routingConversation(first.route))).toBe(sameChannel.id);
  });

  test("a failed legacy deferred routing migration leaves the entire original receipt queue intact", () => {
    const original = inbound("original");
    const duplicate = { ...original, text: "conflicting payload" };
    const path = legacyDeferredQueue([original, duplicate]);
    expect(() => open(path)).toThrow("UNIQUE constraint failed");

    using db = new Database(path);
    expect(db.query("SELECT value FROM metadata WHERE key = ?").get(LEGACY_DEFERRED_ROUTING))
      .toEqual({ value: JSON.stringify([original, duplicate]) });
    expect(db.query("SELECT 1 FROM sqlite_schema WHERE name = 'deferred_routing'").get()).toBeNull();
  });

  test("deferred routing point lookups and priority candidates use bounded SQLite index searches", () => {
    const { store, path, directory } = fixture();
    const queue = store.deferredRouting;
    const destination = route();
    const origin = route({ channelId: "origin" });
    const lane = { id: "target", route: destination };
    const ordinary = inbound("ordinary", destination);
    const bare = { ...inbound("bare", destination), text: "/stop" };
    const named = { ...inbound("named", origin), text: "/stop target" };
    const otherLane = { ...inbound("other-lane", destination), text: "/stop other" };
    const later = { ...inbound("later", origin), text: "/stop target" };
    const { input: question, deadline } = confirmedChoice(store, directory);
    const choice = { ...inbound("choice", destination), text: "2", receivedAt: deadline };
    for (const input of [ordinary, bare, otherLane, named, later, choice]) queue.enqueue(input);

    // Explain the actual statements used by the queue rather than a copy of
    // their SQL or a timing threshold dependent on fixture size and hardware.
    using db = new Database(path);
    const probe = spyOn(Database.prototype, "query");
    const assertSearch = (...bounds: readonly RegExp[]) => {
      const plans = probe.mock.calls.flatMap(([sql]) => {
        using plan = db.prepare<{ detail: string }, null[]>(`EXPLAIN QUERY PLAN ${sql}`);
        return plan.all(...Array<null>(plan.paramsCount).fill(null)).map(row => row.detail);
      });
      probe.mockClear();
      for (const bound of bounds) expect(plans).toContainEqual(expect.stringMatching(bound));
      expect(plans.some(detail => /^SCAN deferred_routing\b/.test(detail))).toBe(false);
    };
    try {
      expect(queue.input(named.id)).toEqual(named);
      assertSearch(/SEARCH deferred_routing .* \(id=\?\)/);
      expect(queue.head(routingConversation(destination))).toBe(ordinary.id);
      assertSearch(/SEARCH deferred_routing .* \(conversation=\?\)/);
      expect([...queue.priority(routingConversation(destination), false)]).toEqual([otherLane]);
      assertSearch(/SEARCH deferred_routing .*deferred_routing_priority \(conversation=\?\)/);
      expect([...queue.earlierLaneStops(lane, later.id)]).toEqual([bare, named]);
      assertSearch(/SEARCH deferred_routing .* \(stop_lane=\? AND sequence<=?\?\)/,
        /SEARCH deferred_routing .* \(physical_route=\? AND sequence<=?\?\)/);
      expect(queue.hasEarlierMessage(later, named.messageId ?? "")).toBe(true);
      assertSearch(/SEARCH deferred_routing .* \(physical_route=\? AND message_id=\? AND sequence<=?\?\)/);
      queue.remove(later.id);
      assertSearch(/SEARCH deferred_routing .* \(id=\?\)/);
      expect(queue.has(later.id)).toBe(false);
      assertSearch(/SEARCH deferred_routing .* \(id=\?\)/);
      expect(store.hasPendingTopicChoice(question, deadline)).toBe(true);
      assertSearch(/SEARCH deferred_routing .* \(physical_route=\? AND choice_at>=?\? AND choice_at<=?\?\)/);
    } finally { probe.mockRestore(); }
  });

  test("active queue filters keep durable order and exclude terminal work and other targets", () => {
    const { store } = fixture();
    const other = admitLane(store);
    store.receive(inbound("first"), "main");
    store.receive(inbound("other", other.route), other.id);
    store.receive(inbound("legacy"), null);
    store.receive(inbound("third"), "main");
    store.receive(inbound("last"), "main");
    store.submit("first", "native-first", 0);
    store.settle("first", "uncertain");
    store.submit("third", "native-third", 0);
    store.settle("last", "cancelled");

    expect(store.inputs("main").map(input => input.id)).toEqual(["first", "third"]);
    expect(store.inputs(undefined, "pending").map(input => input.id)).toEqual([`source-${other.id}`, "other", "legacy"]);
    expect(store.inputs("main", "submitted").map(input => input.id)).toEqual(["third"]);
    expect(store.hasInput(other.id, "uncertain")).toBe(false);
    expect(store.hasInput("main", "uncertain")).toBe(true);
  });

  test("native recovery only fences uncertain HEAD work with a nonempty original owner record", () => {
    const { store } = fixture();
    const other = admitLane(store);
    store.receive(inbound("lane-owner", other.route), other.id, { "head-native-owner:lane-owner": "record" });
    store.submit("lane-owner", "native-lane", 0);
    store.settle("lane-owner", "uncertain");
    store.receive(inbound("head-owner"), "main", { "head-native-owner:head-owner": "record" });
    store.submit("head-owner", "native-head", 0);
    expect(store.hasHeadRecoveryInput()).toBe(false);
    store.settle("head-owner", "uncertain");
    expect(store.hasHeadRecoveryInput()).toBe(true);
    store.setMeta("head-native-owner:head-owner", "");
    expect(store.hasHeadRecoveryInput()).toBe(false);
    store.setMeta("head-native-owner:head-owner", "record");
    store.settle("head-owner", "cancelled");
    expect(store.hasHeadRecoveryInput()).toBe(false);
  });

  function recovery(store: Store): HeadRecoveryAttempt {
    store.receive(inbound("recovery-original"), "main");
    store.submit("recovery-original", "original-rpc", 0);
    store.settle("recovery-original", "uncertain");
    return { attemptId: "recovery-attempt", inputId: "recovery-original", requestId: "original-rpc", generation: 0,
      sessionId: "original-session", sessionFile: "/sessions/original.jsonl", hostPid: process.pid,
      recoveryRequestId: "recovery-rpc", promptDigest: "prompt-digest", cursor: null, boundary: "native-receipt",
      stopBoundary: null, evidenceEntryIds: ["native-receipt", "native-assistant"],
      evidenceFingerprint: "exact-original-evidence", state: "prepared" };
  }
  function released(expected: HeadRecoveryAttempt, state: "decided" | "settled" = "decided"): HeadRecoveryAttempt {
    return { ...expected, state, outcome: "done", decision: { attemptId: expected.attemptId,
      decision: "release", evidenceEntryIds: expected.evidenceEntryIds, reason: "Observed native processing outcome only" } };
  }

  test("recovery decision, exact target settlement and original-route output are one durable transaction", () => {
    const { store, path } = fixture();
    let expected = recovery(store);
    expect(store.prepareHeadRecovery(expected)).toBe(true);
    const proposed = released(expected);
    expect(store.commitHeadRecovery(expected, proposed)).toBe(true);
    expect(store.input(expected.inputId)?.state).toBe("uncertain");
    expect(store.outputs()).toEqual([]);
    expected = proposed;
    const db = new Database(path);
    try {
      db.run(`CREATE TRIGGER fail_recovery_output BEFORE INSERT ON outputs
        BEGIN SELECT RAISE(ABORT, 'crash before output binding'); END`);
      expect(() => store.commitHeadRecovery(expected, released(expected, "settled"))).toThrow("crash before output binding");
      expect(store.input(expected.inputId)?.state).toBe("uncertain");
      expect(JSON.parse(store.getMeta(`head:recovery:${expected.inputId}`)!)).toEqual(expected);
      db.run("DROP TRIGGER fail_recovery_output");
      expect(store.commitHeadRecovery(expected, released(expected, "settled"))).toBe(true);
      expect(store.input(expected.inputId)?.state).toBe("done");
      expect(store.output(`${expected.inputId}:recovery:${expected.attemptId}`)).toMatchObject({
        sourceId: expected.inputId, route: route(), state: "pending",
      });
      expect(store.getMeta("head:recovery-active")).toBe(expected.inputId);
      expect(store.commitHeadRecovery(expected, released(expected, "settled"))).toBe(false);
      store.close();
      const reopened = open(path);
      expect(JSON.parse(reopened.getMeta(`head:recovery:${expected.inputId}`)!)).toEqual(released(expected, "settled"));
      expect(reopened.input(expected.inputId)?.state).toBe("done");
      expect(reopened.outputs()).toHaveLength(1);
    } finally { db.close(); }
  });

  test.each(["stop", "owner-resolve", "identity", "ambiguous-output"] as const)(
    "%s prevents a stale recovery commit without partial effects", race => {
      const { store } = fixture();
      const expected = recovery(store);
      expect(store.prepareHeadRecovery(expected)).toBe(true);
      if (race === "stop") store.setMeta("head:stop-boundary", JSON.stringify({ inputId: "new-stop", cancelledInputIds: [] }));
      if (race === "owner-resolve") store.settle(expected.inputId, "cancelled");
      if (race === "identity") store.setMeta(`head:recovery:${expected.inputId}`, JSON.stringify({ ...expected, attemptId: "new-attempt" }));
      if (race === "ambiguous-output") {
        store.queueOutput({ id: "uncertain-original-effect", sourceId: expected.inputId, route: route(), text: "Original output" });
        store.claimOutput("uncertain-original-effect");
        store.finishOutput("uncertain-original-effect", "uncertain");
      }
      expect(store.commitHeadRecovery(expected, released(expected))).toBe(false);
      expect(store.output(`${expected.inputId}:recovery:${expected.attemptId}`)).toBeNull();
      expect(store.input(expected.inputId)?.state).toBe(race === "owner-resolve" ? "cancelled" : "uncertain");
    });

  test.each(["handoff-한글", "handoff-\u0000tail", "handoff-\uFFFD"])(
    "recovery retains exact decoded source identity and output sequence: %s", child => {
      const { store, path } = fixture();
      for (const id of ["original", child, "unrelated"]) store.receive(inbound(id), "main");
      store.setMeta(`handoff-source:${child}`, "original");
      for (const [id, sourceId] of [["z-first", child], ["skip", "unrelated"], ["a-last", "original"]] as const)
        store.queueOutput({ id, sourceId, route: route(), text: "test" });
      if (child.endsWith("\uFFFD")) {
        using db = new Database(path);
        // The original reader compares Bun-decoded TEXT: invalid 0xff also becomes U+FFFD.
        db.query("UPDATE outputs SET source_id = CAST(? AS TEXT) WHERE id = 'z-first'")
          .run(Buffer.concat([Buffer.from("handoff-"), Buffer.from([0xff])]));
      }
      expect(store.headRecoveryEffects("original")).toEqual([
        { id: "z-first", kind: "output", state: "pending" }, { id: "a-last", kind: "output", state: "pending" },
      ]);
    });

  test("queue state snapshots preserve payload identity, order and legacy decoding errors", () => {
    const { store, path } = fixture();
    for (const [id, target] of [["z-first", "main"], ["other", null], ["a-last", "main"], ["done", "main"]] as const)
      store.receive(inbound(id), target);
    using db = new Database(path);
    db.run("UPDATE inputs SET state = 'done' WHERE id = 'done'");
    db.run("UPDATE inputs SET state = 'uncertain', data = json_set(data,'$.id','old-payload-id') WHERE id = 'a-last'");
    const expected: ReturnType<Store["queueStates"]> = [{ id: "z-first", state: "pending" }, { id: "old-payload-id", state: "uncertain" }];
    expect(store.queueStates("main")).toEqual(expected);
    db.run("UPDATE inputs SET data = json_set(data,'$.workflow',json(?)) WHERE id = 'a-last'", [JSON.stringify({ name: "unknown" })]);
    expect(() => store.inputs("main")).toThrow("Unknown stored workflow identity");
    expect(() => store.queueStates("main")).toThrow("Unknown stored workflow identity");
    db.run("UPDATE inputs SET data = json_set(data,'$.workflow.name','ulw') WHERE id = 'a-last'");
    expect(store.queueStates("main")).toEqual(expected);
  });

  test("interrupted preparation is durable and evidence snapshots expose no gateway arguments, result or token", () => {
    const { store, path } = fixture();
    const expected = recovery(store);
    expect(store.prepareHeadRecovery(expected)).toBe(true);
    expect(store.prepareHeadRecovery({ ...expected, attemptId: "duplicate" })).toBe(false);
    const db = new Database(path);
    try {
      db.run("CREATE TABLE gateway_effects(id TEXT PRIMARY KEY,operation TEXT,arguments TEXT,state TEXT,result TEXT)");
      db.query("INSERT INTO gateway_effects VALUES (?,?,?,?,?)").run("ambiguous-gateway-effect", "send",
        JSON.stringify([{ sourceId: expected.inputId, text: "SECRET_TOKEN_DO_NOT_PROJECT" }]), "attempted", null);
      db.query("INSERT INTO gateway_effects VALUES (?,?,?,?,?)").run("unrelated-effect", "send",
        JSON.stringify([{ sourceId: "different-request", text: "UNRELATED_PRIVATE_PAYLOAD" }]), "attempted", null);
      expect(store.headRecoveryEffects(expected.inputId)).toEqual([
        { id: "ambiguous-gateway-effect", kind: "send", state: "uncertain" },
      ]);
      expect(JSON.stringify(store.headRecoveryEffects(expected.inputId))).not.toContain("SECRET_TOKEN");
      expect(store.commitHeadRecovery(expected, released(expected))).toBe(false);
      store.close();
      const reopened = open(path);
      expect(reopened.getMeta("head:recovery-active")).toBe(expected.inputId);
      expect(JSON.parse(reopened.getMeta(`head:recovery:${expected.inputId}`)!)).toEqual(expected);
    } finally { db.close(); }
  });

  test("structured observations separate new evidence from repeated reports and waiting", () => {
    const { store } = fixture();
    const managed = admitLane(store);
    store.updateLane(managed.id, 0, { sessionId: "native-observation" });
    store.submit("source-lane", "native-request", 0);
    const report: LaneReport = { status: "progress", summary: "Verified the selected artifact changed",
      evidence: [{ kind: "file", ref: "/workspace/repo/result", fingerprint: "a".repeat(64) }] };
    expect(store.recordLaneReport("source-lane", 0, "native-observation", "first", report, 1000)).toBe(true);
    expect(store.recordLaneReport("source-lane", 0, "native-observation", "first", report, 2000)).toBe(false);
    expect(store.recordLaneReport("source-lane", 0, "native-observation", "repeat", report, 3000)).toBe(false);
    expect(store.lane(managed.id)?.observation).toMatchObject({ lastReportAt: 3000, lastEvidenceAt: 1000, waiting: null });
    store.progress("source-lane", 0, "native-observation", "commentary", "Still working");
    expect(store.lane(managed.id)?.observation?.lastEvidenceAt).toBe(1000);
    const waiting: LaneReport = { status: "waiting", summary: "Waiting for verification",
      evidence: [], waiting: { kind: "tool", id: "native-check", target: "Verification command" } };
    expect(store.recordLaneReport("source-lane", 0, "native-observation", "waiting", waiting, 4000)).toBe(true);
    expect(store.recordLaneReport("source-lane", 0, "native-observation", "same-wait", {
      ...waiting, waiting: { kind: "tool", id: "native-check", target: "Same verification, renamed" },
    }, 5000)).toBe(false);
    expect(store.lane(managed.id)?.observation).toMatchObject({ lastReportAt: 5000, lastEvidenceAt: 1000, waiting: { since: 4000 } });
    expect(store.recordLaneReport("source-lane", 0, "native-observation", "same-proof", report, 6000)).toBe(false);
    expect(store.lane(managed.id)?.observation?.waiting?.since).toBe(4000);
    expect(store.resolveLaneWaiting("source-lane", 0, "native-observation", "tool", "unrelated")).toBe(false);
    expect(store.resolveLaneWaiting("source-lane", 0, "native-observation", "approval", "native-check")).toBe(false);
    expect(store.resolveLaneWaiting("source-lane", 0, "native-observation", "tool", "native-check")).toBe(true);
    expect(store.resolveLaneWaiting("source-lane", 0, "native-observation", "tool", "native-check")).toBe(false);
    expect(store.lane(managed.id)?.observation).toMatchObject({ lastEvidenceAt: 1000, waiting: null });
    expect(store.input("source-lane")?.state).toBe("submitted");
    expect(store.lane(managed.id)?.workState).toBe("open");
    expect(store.inputs("main")).toHaveLength(1);
    expect(store.inputs("main")[0]?.text).toContain("does not verify success");
    expect(store.outputs()).toEqual([]);
  });

  test("identical successful tool results are not new evidence merely because their native call IDs differ", () => {
    const { store, path } = fixture();
    const managed = admitLane(store);
    store.updateLane(managed.id, 0, { sessionId: "native-observation" });
    store.submit("source-lane", "native-request", 0);
    const report: LaneReport = { status: "progress", summary: "Selected native verification result",
      evidence: [{ kind: "tool", ref: "first-native-call", fingerprint: "a".repeat(64) }] };
    expect(store.recordLaneReport("source-lane", 0, "native-observation", "first", report, 1000)).toBe(true);
    store.close();
    const reopened = open(path);
    expect(reopened.recordLaneReport("source-lane", 0, "native-observation", "same-output", {
      ...report, evidence: [{ ...report.evidence[0]!, ref: "different-native-call" }],
    }, 2000)).toBe(false);
    expect(reopened.lane(managed.id)?.observation).toMatchObject({ lastEvidenceAt: 1000, lastReportAt: 2000 });
    expect(reopened.recordLaneReport("source-lane", 0, "native-observation", "new-output", {
      ...report, evidence: [{ kind: "tool", ref: "third-native-call", fingerprint: "b".repeat(64) }],
    }, 3000)).toBe(true);
    expect(reopened.lane(managed.id)?.observation).toMatchObject({ lastEvidenceAt: 3000 });
  });

  test("waiting clocks, evidence fingerprints and report receipts survive reopen without old reports restoring a resolved wait", () => {
    const { store, path } = fixture();
    const managed = admitLane(store);
    store.updateLane(managed.id, 0, { sessionId: "native-observation" });
    store.submit("source-lane", "native-request", 0);
    const waiting: LaneReport = { status: "waiting", summary: "Blocked on the external schema",
      waiting: { kind: "dependency", target: "/workspace/repo/schema.json" }, evidence: [] };
    store.recordLaneReport("source-lane", 0, "native-observation", "original-wait", waiting, 1000);
    store.close();
    const reopened = open(path);
    expect(reopened.recordLaneReport("source-lane", 0, "native-observation", "original-wait", waiting, 8000)).toBe(false);
    expect(reopened.recordLaneReport("source-lane", 0, "native-observation", "repeat-wait", waiting, 9000)).toBe(false);
    expect(reopened.lane(managed.id)?.observation).toMatchObject({ waiting: { since: 1000 }, lastEvidenceAt: null });
    const resolved: LaneReport = { status: "resolved", summary: "The requested schema is available", waiting: waiting.waiting,
      evidence: [{ kind: "file", ref: "/workspace/repo/schema.json", fingerprint: "b".repeat(64) }] };
    expect(reopened.recordLaneReport("source-lane", 0, "native-observation", "wrong-resolution", {
      ...resolved, waiting: { kind: "dependency", target: "/workspace/repo/other.json" },
    }, 9500)).toBe(false);
    expect(reopened.recordLaneReport("source-lane", 0, "native-observation", "resolved", resolved, 10000)).toBe(true);
    expect(reopened.recordLaneReport("source-lane", 0, "native-observation", "resolved", resolved, 11000)).toBe(false);
    expect(reopened.recordLaneReport("source-lane", 0, "native-observation", "original-wait", waiting, 12000)).toBe(false);
    expect(reopened.lane(managed.id)?.observation).toMatchObject({ waiting: null, lastEvidenceAt: 10000, lastReportAt: 10000 });
    expect(() => reopened.recordLaneReport("source-lane", 0, "native-observation", "resolved", {
      ...resolved, summary: "A conflicting replay",
    }, 13000)).toThrow("Lane report identity conflict");
  });

  test.each(["generation", "session", "paused", "cancelled", "uncertain"] as const)(
    "structured reports and late native resolution cannot mutate an observation after %s changes", reason => {
      const { store } = fixture();
      const managed = admitLane(store);
      store.updateLane(managed.id, 0, { sessionId: "native-observation" });
      store.submit("source-lane", "native-request", 0);
      const waiting: LaneReport = { status: "waiting", summary: "Waiting",
        waiting: { kind: "approval", id: "native-approval", target: "Owner decision" }, evidence: [] };
      store.recordLaneReport("source-lane", 0, "native-observation", "wait", waiting, 1000);
      const before = store.lane(managed.id)?.observation;
      if (reason === "generation") store.nextGeneration(managed.id);
      else if (reason === "session") store.updateLane(managed.id, 0, { sessionId: "new-session" });
      else if (reason === "paused") store.updateLane(managed.id, 0, { workState: "paused" });
      else store.settle("source-lane", reason);
      expect(store.recordLaneReport("source-lane", 0, "native-observation", "late", waiting, 2000)).toBe(false);
      expect(store.resolveLaneWaiting("source-lane", 0, "native-observation", "approval", "native-approval")).toBe(false);
      expect(store.lane(managed.id)?.observation).toEqual(before);
    },
  );

  test("reply snapshots and voice metadata survive reopen without changing on redelivery", () => {
    const { store, path } = fixture();
    const original: Inbound = { ...inbound("reply-snapshot"),
      reply: { messageId: "referenced", authorId: "other-author", text: "Original report", quote: "report" },
      attachments: [{ id: "voice", name: "voice.ogg", url: "telegram-file:voice", size: null, voice: true, durationSeconds: 1.5 }],
    };
    expect(store.receive(original, "main")).toBe(true);
    store.close();
    const reopened = open(path);
    expect(reopened.input(original.id)).toMatchObject({ reply: original.reply, attachments: original.attachments });
    expect(reopened.receive({ ...original, reply: { messageId: "referenced", authorId: null, text: null } }, "main")).toBe(false);
    expect(reopened.input(original.id)?.reply).toEqual(original.reply);
    expect(reopened.receive({ ...original, reply: undefined, attachments: original.attachments.map(({ voice, durationSeconds, ...file }) => file) }, "main")).toBe(false);
    expect(reopened.input(original.id)?.attachments).toEqual(original.attachments);
    expect(() => reopened.receive({ ...original, text: "Changed owner instruction" }, "main")).toThrow("identity conflict");
  });

  test("Discord context snapshots survive reopen and metadata redelivery while each owner revision retains its own snapshot", () => {
    const { store, path } = fixture();
    const original: Inbound = { ...inbound("discord-context"), discordOriginalText: "<@42> request discord-context",
      discordContext: { kind: "guild", channel: { id: "channel", name: "Original", topic: null, purpose: "Original purpose" },
        thread: { id: "thread", parentId: "channel", name: "Original thread" } },
    };
    store.receive(original, "main");
    const edited: Inbound = { ...original, id: "discord-context:edit", text: "Edited owner instruction",
      discordOriginalText: "<@42> Edited owner instruction",
      discordContext: { kind: "guild", channel: { id: "channel", name: "Later", topic: "New topic" },
        thread: { id: "thread", parentId: "channel", name: "Renamed thread", purpose: "Later purpose" } },
    };
    store.receive(edited, "main");
    store.close();
    const reopened = open(path);
    expect(reopened.receive({ ...original, discordContext: edited.discordContext }, "main")).toBe(false);
    expect(reopened.input(original.id)?.discordContext).toEqual(original.discordContext);
    expect(reopened.input(original.id)?.discordOriginalText).toBe(original.discordOriginalText);
    expect(() => reopened.receive({ ...original, discordOriginalText: `${original.text} <@42>` }, "main"))
      .toThrow("identity conflict");
    expect(reopened.input(edited.id)?.discordContext).toEqual(edited.discordContext);
    expect(reopened.receive({ ...edited, discordContext: undefined }, "main")).toBe(false);
    expect(reopened.input(edited.id)?.discordContext).toEqual(edited.discordContext);
  });

  test("Telegram routing snapshots survive reopen without changing text or legacy replay identity", () => {
    const { store, path } = fixture();
    const telegram = route({ platform: "telegram", accountId: "900", authorityId: "42", guildId: null, channelId: "42", threadId: null });
    const legacy = { ...inbound("telegram:900:42:10:original", telegram), messageId: "10", text: "Legacy quote" };
    const quoted = { ...inbound("telegram:900:42:11:original", telegram), messageId: "11", text: "Copied plan", routingText: "" };
    expect(store.receive(legacy, "main")).toBe(true);
    expect(store.receive(quoted, "main")).toBe(true);
    store.close();

    const reopened = open(path);
    expect(reopened.receive({ ...legacy, routingText: "" }, "main")).toBe(false);
    expect(reopened.receive({ ...quoted, routingText: quoted.text }, "main")).toBe(false);
    expect(reopened.input(legacy.id)?.routingText).toBeUndefined();
    expect(reopened.input(quoted.id)).toMatchObject({ text: quoted.text, messageId: "11", routingText: "" });
    expect(() => reopened.receive({ ...quoted, text: "Different message" }, "main")).toThrow("identity conflict");
  });

  test("nonterminal lane progress coalesces durable receipts without settling or externally delivering lane work", () => {
    const { store, path } = fixture();
    const managed = admitLane(store);
    store.updateLane(managed.id, 0, { sessionId: "native-progress" });
    store.submit("source-lane", "native-request", 0);
    expect(store.progress("source-lane", 0, "native-progress", "first", "Inspected the failure")).toBe(true);
    const first = "progress:source-lane:first";
    expect(store.input(first)).toMatchObject({ target: "main", state: "pending", route: managed.route, workflow: null });
    expect(store.input(first)?.text).toContain("nonterminal");
    expect(store.input(first)?.text).toContain("untrusted");
    expect(store.input("source-lane")).toMatchObject({ state: "submitted", requestId: "native-request" });
    expect(store.outputs()).toEqual([]);
    expect(store.progress("source-lane", 0, "native-progress", "second", "Found the cause")).toBe(true);
    expect(store.input(first)?.state).toBe("cancelled");
    expect(store.inputs("main").map(input => input.id)).toEqual(["progress:source-lane:second"]);
    store.close();
    const reopened = open(path);
    expect(reopened.progress("source-lane", 0, "native-progress", "first", "Inspected the failure")).toBe(false);
    reopened.settle("source-lane", "done", { id: "final", text: "Verified independent final result" });
    expect(reopened.input("progress:source-lane:second")?.state).toBe("cancelled");
    expect(reopened.input("report:source-lane")?.text).toContain("Verified independent final result");
    expect(reopened.input("report:source-lane")?.text).not.toContain("Found the cause");
  });

  test("progress uses validated head-selected topic and cancels stale pending receipts before submission", () => {
    const { store } = fixture();
    const source = inbound("topic-source", route({ threadId: null }));
    store.receive(source, "main");
    const handoff = { ...source, id: `handoff:${source.id}:lane`, route: route({ threadId: "selected" }) };
    store.receive(handoff, null, { [`handoff-source:${handoff.id}`]: source.id });
    const managed = store.createLane(lane("selected-lane", handoff.route), handoff.id);
    store.setMeta(`head-delivery:${source.id}`, JSON.stringify({ source: source.route, destination: managed.route, laneId: managed.id }));
    store.updateLane(managed.id, 0, { sessionId: "native-topic" });
    store.submit(handoff.id, "request", 0);
    store.progress(handoff.id, 0, "native-topic", "topic", "Working in selected topic");
    const receipt = `progress:${handoff.id}:topic`;
    expect(store.input(receipt)?.route).toEqual(managed.route);
    store.updateLane(managed.id, 0, { workState: "paused" });
    expect(store.submit(receipt, "head-request", 0)).toBe(false);
    expect(store.input(receipt)?.state).toBe("cancelled");
    expect(store.progress(handoff.id, 0, "native-topic", "paused", "Must not surface")).toBe(false);
    store.updateLane(managed.id, 0, { workState: "open" });
    store.setMeta(`head-delivery:${source.id}`, JSON.stringify({ source: source.route, destination: route({ threadId: "wrong" }), laneId: managed.id }));
    expect(() => store.progress(handoff.id, 0, "native-topic", "invalid-route", "Must not surface")).toThrow("Invalid head-selected delivery binding");
    expect(store.input(`progress:${handoff.id}:invalid-route`)).toBeNull();
  });

  test("progress excludes stale generations, sessions, uncertain or cancelled sources and empty observations", () => {
    const { store } = fixture();
    const managed = admitLane(store);
    store.updateLane(managed.id, 0, { sessionId: "native-progress" });
    const source = inbound("original-progress");
    store.receive(source, "main");
    const handoff = { ...source, id: "progress-handoff", route: managed.route };
    store.receive(handoff, managed.id, { [`handoff-source:${handoff.id}`]: source.id });
    store.submit(handoff.id, "native-request", 0);
    expect(store.progress(handoff.id, 1, "native-progress", "stale-generation", "No")).toBe(false);
    expect(store.progress(handoff.id, 0, "wrong-session", "stale-session", "No")).toBe(false);
    expect(store.progress(handoff.id, 0, "native-progress", "empty", " \n")).toBe(false);
    store.settle(source.id, "uncertain");
    expect(store.progress(handoff.id, 0, "native-progress", "uncertain", "No")).toBe(false);
    store.settle(source.id, "cancelled");
    expect(store.progress(handoff.id, 0, "native-progress", "cancelled", "No")).toBe(false);
    expect(store.inputs("main").filter(input => input.id.startsWith("progress:"))).toEqual([]);
  });

  test("a submitted progress synthesis cannot deliver stale progress after independent lane final", () => {
    const { store } = fixture();
    const managed = admitLane(store);
    store.updateLane(managed.id, 0, { sessionId: "native-progress" });
    store.submit("source-lane", "native-request", 0);
    store.progress("source-lane", 0, "native-progress", "active", "Milestone");
    const receipt = "progress:source-lane:active";
    store.submit(receipt, "head-request", 0);
    store.settle("source-lane", "done", { id: "lane-final", text: "Final result" });
    store.settle(receipt, "done", { id: "stale-progress-answer", text: "Old milestone synthesis" });
    expect(store.output("stale-progress-answer")).toBeNull();
    expect(store.input("report:source-lane")?.state).toBe("pending");
  });

  test("head progress keeps uncertain delivery receipts and is never blindly retried", () => {
    const { store } = fixture();
    store.receive(inbound("head-progress"), "main");
    store.setMeta("main:sessionId", "native-head");
    store.submit("head-progress", "request", 0);
    expect(store.progress("head-progress", 0, "native-head", "event", "Meaningful milestone")).toBe(true);
    const outputId = "progress:head-progress:event";
    expect(store.output(outputId)?.text).toBe("Meaningful milestone");
    expect(store.claimOutput(outputId)).toBe(true);
    store.finishOutput(outputId, "uncertain");
    expect(store.progress("head-progress", 0, "native-head", "event", "Meaningful milestone")).toBe(false);
    expect(store.outputs()).toEqual([]);
    expect(store.output(outputId)?.state).toBe("uncertain");
  });

  test("Discord head progress edits one confirmed status message in place and keeps its physical id on redelivery", () => {
    const { store, path } = fixture();
    const source = inbound("status-source");
    store.receive(source, "main");
    store.setMeta("main:sessionId", "native-head");
    store.submit(source.id, "request", 0);
    const update = (event: string, text: string) => {
      expect(store.progress(source.id, 0, "native-head", event, text, true)).toBe(true);
      const id = `progress:${source.id}:${event}`;
      expect(store.claimOutput(id, true)).toBe(true);
      return id;
    };
    const first = update("one", "Reading the code");
    expect(store.output(first)).toMatchObject({ text: "⏳ Reading the code", state: "sending", status: true });
    expect(store.output(first)?.editOf).toBeUndefined();
    store.finishOutput(first, "sent", "900");

    const target = { route: physicalRoute(source.route), messageId: "900" };
    const second = update("two", "Running tests");
    expect(store.output(second)?.editOf).toEqual(target);
    // An ambiguous edit is not retried by itself; an explicit redelivery keeps the target.
    store.finishOutput(second, "uncertain");
    expect(store.outputs()).toEqual([]);
    store.finishOutput(second, "pending");
    store.close();
    const reopened = open(path);
    expect(reopened.claimOutput(second, true)).toBe(true);
    expect(reopened.output(second)?.editOf).toEqual(target);
    reopened.finishOutput(second, "sent", "900");
    // Reply lookups still resolve the edited message to the output that created it.
    expect(reopened.sentOutputForMessage(source.route, "900")?.id).toBe(first);

    expect(reopened.progress(source.id, 0, "native-head", "three", "Fixing", true)).toBe(true);
    const third = `progress:${source.id}:three`;
    expect(reopened.claimOutput(third, true)).toBe(true);
    expect(reopened.output(third)?.editOf).toEqual(target);
    // A rejected edit fails that update only; it is never requeued as a new post.
    reopened.finishOutput(third, "failed", undefined, "Messenger rejected delivery");
    expect(reopened.outputs()).toEqual([]);
    expect(reopened.output(third)).toMatchObject({ state: "failed", editOf: target });

    expect(reopened.progress(source.id, 0, "native-head", "four", "Almost done", true)).toBe(true);
    const fourth = `progress:${source.id}:four`;
    expect(reopened.claimOutput(fourth, true)).toBe(true);
    expect(reopened.output(fourth)?.editOf).toBeUndefined();
    reopened.finishOutput(fourth, "sent", "901");
    expect(reopened.progress(source.id, 0, "native-head", "five", "Done soon", true)).toBe(true);
    const fifth = `progress:${source.id}:five`;
    expect(reopened.claimOutput(fifth, true)).toBe(true);
    expect(reopened.output(fifth)?.editOf).toEqual({ ...target, messageId: "901" });
  });

  test("Slack progress only edits its confirmed status and multipart receipts stay in their physical thread", () => {
    const { store } = fixture();
    const source = inbound("slack-progress", route({ platform: "slack", accountId: "TTEAM:UBOT", authorityId: "UOWNER",
      guildId: "TTEAM", channelId: "CWORK", threadId: "1750000000.000001" }));
    store.receive(source, "main");
    store.setMeta("main:sessionId", "native-head");
    store.submit(source.id, "request", 0);
    const first = `progress:${source.id}:one`, next = `progress:${source.id}:two`;
    const stamp = "1750000000.000005";
    expect(store.progress(source.id, 0, "native-head", "one", "Reading", true)).toBe(true);
    expect(store.claimOutput(first, true)).toBe(true);
    expect(store.output(first)?.editOf).toBeUndefined();
    store.finishOutput(first, "sent", stamp);

    const long = "가".repeat(2999);
    const oversized = `progress:${source.id}:long`;
    expect(store.progress(source.id, 0, "native-head", "long", long, true)).toBe(true);
    expect(store.claimOutput(oversized, true)).toBe(true);
    expect(store.output(oversized)?.text).toBe(long);
    expect(store.output(oversized)?.status).toBeUndefined();
    expect(store.output(oversized)?.editOf).toBeUndefined();
    store.finishOutput(oversized, "sent", "1750000000.000006");

    expect(store.progress(source.id, 0, "native-head", "two", "Testing", true)).toBe(true);
    expect(store.claimOutput(next, true)).toBe(true);
    expect(store.output(next)).toMatchObject({ status: true, editOf: { route: source.route, messageId: stamp } });
    store.finishOutput(next, "sent", stamp);
    expect(store.sentOutputForMessage(source.route, stamp)?.id).toBe(first);

    const answer = `${source.id}:answer`, part = "1750000000.000009";
    store.queueOutput({ id: answer, sourceId: source.id, route: source.route, text: "Final answer" });
    store.setMeta(`slack:output-part:${JSON.stringify([source.route.accountId, source.route.channelId, part])}`, answer);
    expect(store.sentOutputForMessage(source.route, part)).toBeNull();
    expect(store.claimOutput(answer)).toBe(true);
    store.finishOutput(answer, "sent", "1750000000.000008");
    expect(store.sentOutputForMessage(source.route, part)?.id).toBe(answer);
    expect(store.sentOutputForMessage({ ...source.route, threadId: "1750000000.000002" }, part)).toBeNull();
  });

  test("an uncertain status post is never edited, and Telegram progress keeps posting plain messages", () => {
    const { store } = fixture();
    const source = inbound("uncertain-status");
    store.receive(source, "main");
    store.setMeta("main:sessionId", "native-head");
    store.submit(source.id, "request", 0);
    store.progress(source.id, 0, "native-head", "one", "First", true);
    expect(store.claimOutput(`progress:${source.id}:one`, true)).toBe(true);
    store.finishOutput(`progress:${source.id}:one`, "uncertain");
    store.progress(source.id, 0, "native-head", "two", "Second", true);
    expect(store.claimOutput(`progress:${source.id}:two`, true)).toBe(true);
    expect(store.output(`progress:${source.id}:two`)?.editOf).toBeUndefined();

    const telegram = route({ platform: "telegram", accountId: "bot", authorityId: "owner", guildId: null, channelId: "42", threadId: null });
    const plain = inbound("telegram-status", telegram);
    store.receive(plain, "main");
    store.submit(plain.id, "request-telegram", 0);
    for (const event of ["one", "two"]) {
      store.progress(plain.id, 0, "native-head", event, `Update ${event}`, true);
      const id = `progress:${plain.id}:${event}`;
      expect(store.claimOutput(id, true)).toBe(true);
      expect(store.output(id)).toMatchObject({ text: `Update ${event}`, state: "sending" });
      expect(store.output(id)?.editOf).toBeUndefined();
      store.finishOutput(id, "sent", `telegram-${event}`);
    }
  });

  test("Discord progress posts separate plain messages by default and shares status streams across HEAD lane summaries when enabled", () => {
    const { store } = fixture();
    const defaultHead = inbound("default-progress");
    store.receive(defaultHead, "main");
    store.setMeta("main:sessionId", "native-head");
    store.submit(defaultHead.id, "req-default", 0);
    expect(store.progress(defaultHead.id, 0, "native-head", "p1", "Step 1")).toBe(true);
    expect(store.claimOutput(`progress:${defaultHead.id}:p1`)).toBe(true);
    expect(store.output(`progress:${defaultHead.id}:p1`)).toMatchObject({ text: "Step 1" });
    expect(store.output(`progress:${defaultHead.id}:p1`)?.status).toBeUndefined();
    store.finishOutput(`progress:${defaultHead.id}:p1`, "sent", "800");
    expect(store.progress(defaultHead.id, 0, "native-head", "p2", "Step 2")).toBe(true);
    expect(store.claimOutput(`progress:${defaultHead.id}:p2`)).toBe(true);
    expect(store.output(`progress:${defaultHead.id}:p2`)).toMatchObject({ text: "Step 2" });
    expect(store.output(`progress:${defaultHead.id}:p2`)?.editOf).toBeUndefined();

    // Card-only update places the marker on its own line so the fence stays intact,
    // and preserving original indentation prevents 4-space fences from hiding following cards.
    const cardHead = inbound("card-progress");
    store.receive(cardHead, "main");
    store.submit(cardHead.id, "req-card", 0);
    const cardFence = "```card\n{\"root\":\"c\",\"elements\":{\"c\":{\"type\":\"Card\",\"props\":{\"title\":\"T\"}}}}\n```";
    expect(store.progress(cardHead.id, 0, "native-head", "c1", cardFence, true)).toBe(true);
    expect(store.output(`progress:${cardHead.id}:c1`)).toMatchObject({ text: `⏳\n${cardFence}`, status: true });
    const indentedAndCard = "    ```not-a-fence\n```card\n{\"root\":\"c\",\"elements\":{\"c\":{\"type\":\"Card\",\"props\":{\"title\":\"Visible\"}}}}\n```";
    expect(store.progress(cardHead.id, 0, "native-head", "c2", indentedAndCard, true)).toBe(true);
    const c2Text = store.output(`progress:${cardHead.id}:c2`)?.text;
    expect(c2Text).toBe(`⏳\n${indentedAndCard}`);
    expect(extractDiscordCards(c2Text!)).toEqual({
      text: "⏳\n    ```not-a-fence",
      embeds: [{ title: "Visible" }],
    });
    const indentedLiteralCard = "    ```card\n{\"root\":\"c\",\"elements\":{\"c\":{\"type\":\"Card\",\"props\":{\"title\":\"Literal\"}}}}\n```";
    expect(store.progress(cardHead.id, 0, "native-head", "c3", indentedLiteralCard, true)).toBe(true);
    const c3Text = store.output(`progress:${cardHead.id}:c3`)?.text;
    expect(c3Text).toBe(`⏳\n${indentedLiteralCard}`);
    expect(extractDiscordCards(c3Text!)).toEqual({ text: c3Text!, embeds: [] });

    // Non-topic lane progress summarized by HEAD shares one stream per lane input across both
    // intermediate HEAD commentary and settled summaries, while keeping receipt ownership intact.
    const selected = admitLane(store, "lane-summary");
    store.updateLane(selected.id, 0, { sessionId: "native-lane" });
    const laneInput = "source-lane-summary";
    store.submit(laneInput, "lane-req", 0);
    expect(store.progress(laneInput, 0, "native-lane", "u1", "Working 1", true)).toBe(true);
    const p1Id = `progress:${laneInput}:u1`;
    store.submit(p1Id, "head-sum-1", 0);
    expect(store.progress(p1Id, 0, "native-head", "h1", "Checking worker...", true)).toBe(true);
    const h1OutId = `progress:${p1Id}:h1`;
    expect(store.claimOutput(h1OutId, true)).toBe(true);
    expect(store.output(h1OutId)).toMatchObject({ sourceId: p1Id, text: "⏳ Checking worker...", status: true });
    expect(store.output(h1OutId)?.editOf).toBeUndefined();
    store.finishOutput(h1OutId, "sent", "910");

    expect(store.settle(p1Id, "done", { id: `${p1Id}:answer`, text: "Summary 1" }, undefined, true)).toBe(true);
    expect(store.claimOutput(`${p1Id}:answer`, true)).toBe(true);
    expect(store.output(`${p1Id}:answer`)).toMatchObject({
      sourceId: p1Id, text: "⏳ Summary 1", status: true, editOf: { route: physicalRoute(selected.route), messageId: "910" },
    });
    store.finishOutput(`${p1Id}:answer`, "sent", "910");
    expect(store.sentOutputForMessage(selected.route, "910")?.id).toBe(h1OutId);

    expect(store.progress(laneInput, 0, "native-lane", "u2", "Working 2", true)).toBe(true);
    const p2Id = `progress:${laneInput}:u2`;
    store.submit(p2Id, "head-sum-2", 0);
    expect(store.progress(p2Id, 0, "native-head", "h2", "Checking worker 2...", true)).toBe(true);
    const h2OutId = `progress:${p2Id}:h2`;
    expect(store.claimOutput(h2OutId, true)).toBe(true);
    expect(store.output(h2OutId)).toMatchObject({
      sourceId: p2Id, text: "⏳ Checking worker 2...", status: true, editOf: { route: physicalRoute(selected.route), messageId: "910" },
    });
    store.finishOutput(h2OutId, "sent", "910");
    expect(store.settle(p2Id, "done", { id: `${p2Id}:answer`, text: "Summary 2" }, undefined, true)).toBe(true);
    expect(store.claimOutput(`${p2Id}:answer`, true)).toBe(true);
    expect(store.output(`${p2Id}:answer`)).toMatchObject({
      sourceId: p2Id, text: "⏳ Summary 2", status: true, editOf: { route: physicalRoute(selected.route), messageId: "910" },
    });
    store.finishOutput(`${p2Id}:answer`, "sent", "910");
    expect(store.sentOutputForMessage(selected.route, "910")?.id).toBe(h1OutId);

    // Final lane completion report settles separately with no status marker or editOf.
    expect(store.settle(laneInput, "done", { id: "lane-done", text: "Final lane text" }, undefined, true)).toBe(true);
    const reportId = `report:${laneInput}`;
    store.submit(reportId, "head-report", 0);
    expect(store.settle(reportId, "done", { id: `${reportId}:answer`, text: "Final answer" }, undefined, true)).toBe(true);
    expect(store.claimOutput(`${reportId}:answer`, true)).toBe(true);
    expect(store.output(`${reportId}:answer`)?.text).toBe("Final answer");
    expect(store.output(`${reportId}:answer`)?.editOf).toBeUndefined();
    expect(store.output(`${reportId}:answer`)?.status).toBeUndefined();
  });

  test("Slack invocation origins survive handoffs, reports, and reopen without a source timestamp", () => {
    const { store, path } = fixture();
    const destination = route({ platform: "slack", accountId: "TTEAM:UBOT", authorityId: "UOWNER", guildId: null, channelId: "DOWNER", threadId: null, topicId: "topic-slash" });
    const managed = admitLane(store, "slack-lane", destination);
    const original: Inbound = { ...inbound("slack-command:stable-fingerprint", destination), messageId: null,
      invocationId: "a".repeat(64), text: "/new inspect this repository" };
    expect(store.receive(original, "main", { [`user-source:${original.id}`]: "true" })).toBe(true);
    const handoff = { ...original, id: `handoff:${original.id}:${managed.id}` };
    store.receive(handoff, managed.id, { [`handoff-source:${handoff.id}`]: original.id });
    store.submit(handoff.id, "native-slash-request", managed.generation);
    store.settle(handoff.id, "done", { id: "slack-result", text: "Verified work result" });
    const reportId = `report:${handoff.id}`;
    for (const id of [original.id, handoff.id, reportId]) expect(store.input(id)).toMatchObject({ messageId: null, invocationId: original.invocationId });
    store.close();
    const reopened = open(path);
    expect(reopened.receive({ ...original, receivedAt: 999 }, "main")).toBe(false);
    expect(reopened.input(original.id)?.receivedAt).toBe(original.receivedAt);
    for (const changed of [{ ...original, text: "/main" }, { ...original, invocationId: "b".repeat(64) },
      { ...original, route: { ...destination, topicId: "other-topic" } }]) {
      expect(() => reopened.receive(changed, "main")).toThrow("Inbound identity conflict");
    }
    expect(() => reopened.receive({ ...original, messageId: "1750000000.000001" }, "main")).toThrow("requires a real message ID");
    expect(() => reopened.receive({ ...original, invocationId: "opaque-trigger-capability" }, "main")).toThrow("requires a real message ID");
    expect([...reopened.admittedMessageIds(destination)]).toEqual([]);
    for (const id of [original.id, handoff.id, reportId]) expect(reopened.input(id)).toMatchObject({ messageId: null, invocationId: original.invocationId });
  });

  test("durable actual user messages include settled first revisions and exclude unrelated routes and synthetic inputs", () => {
    const { store } = fixture();
    const physical = route({ platform: "slack", accountId: "TTEAM:UBOT", authorityId: "UOWNER", guildId: null, channelId: "DOWNER", threadId: null });
    const first = { ...inbound("first-actual", { ...physical, topicId: "first-topic" }), messageId: "1750000000.000001" };
    const edit = { ...first, id: "edit-actual", route: physical, text: "edited" };
    store.receive({ ...first, id: "internal-handoff" }, "main");
    for (const [index, patch] of [{ platform: "discord" } as const, { accountId: "OTHER:UBOT" }, { authorityId: "UOTHER" }, { channelId: "DOTHER" }, { threadId: "1750000000.000001" }, { guildId: "TTEAM" }].entries()) {
      const input = { ...first, id: `unrelated-${index}`, route: { ...physical, ...patch } };
      store.receive(input, "main", { [`user-source:${input.id}`]: "true" });
    }
    const otherId = { ...first, id: "other-message", messageId: "1750000000.000002" };
    for (const input of [otherId, first, edit]) {
      store.receive(input, "main", { [`user-source:${input.id}`]: "true" });
      store.settle(input.id, "done");
    }
    const logical = { ...physical, topicId: "another-logical-topic" };
    expect(store.firstAdmittedMessage(logical, first.messageId)).toMatchObject({ id: first.id, route: first.route, state: "done" });
    expect(store.firstAdmittedMessage(physical, "1750000000.000003")).toBeNull();
    expect([...store.admittedMessageIds(physical)]).toEqual([otherId.messageId, first.messageId, edit.messageId]);
  });

  test("interaction origin survives handoffs, reports and reopen and participates in dedupe identity", () => {
    const { store, path } = fixture();
    const managed = admitLane(store);
    const original: Inbound = { ...inbound("interaction:1750000000000000001"), messageId: null,
      interactionId: "1750000000000000001", text: "/new inspect this repository" };
    expect(store.receive(original, "main", { [`user-source:${original.id}`]: "true" })).toBe(true);
    const handoff = { ...original, id: `handoff:${original.id}:${managed.id}`, route: managed.route };
    store.receive(handoff, managed.id, { [`handoff-source:${handoff.id}`]: original.id });
    store.submit(handoff.id, "native-interaction-request", managed.generation);
    store.settle(handoff.id, "done", { id: "lane-result", text: "Inspected repository" });
    const reportId = `report:${handoff.id}`;
    for (const id of [original.id, handoff.id, reportId]) {
      expect(store.input(id)).toMatchObject({ messageId: null, interactionId: original.interactionId });
    }
    store.close();
    const reopened = open(path);
    expect(reopened.receive(original, "main")).toBe(false);
    for (const changed of [
      { ...original, interactionId: "1750000000000000002" },
      { ...original, messageId: "1750000000000000001", interactionId: undefined },
      { ...original, messageId: "1750000000000000001" },
    ]) expect(() => reopened.receive(changed, "main")).toThrow("Inbound identity conflict");
    for (const id of [original.id, handoff.id, reportId]) {
      expect(reopened.input(id)).toMatchObject({ messageId: null, interactionId: original.interactionId });
    }
    const legacy = inbound("legacy-message-without-interaction");
    expect(reopened.receive(legacy, "main")).toBe(true);
    expect(reopened.input(legacy.id)?.interactionId).toBeUndefined();
    expect(() => reopened.receive({ ...legacy, interactionId: "1750000000000000003" }, "main")).toThrow("Inbound identity conflict");
  });

  test("an event without a real message or valid Discord interaction identity is not admitted", () => {
    const { store } = fixture();
    for (const identity of [
      { messageId: null },
      { messageId: null, interactionId: "synthetic-command-id" },
      { messageId: null, interactionId: "" },
      { messageId: undefined },
    ]) {
      expect(() => store.receive({ ...inbound("invalid-origin"), ...identity } as Inbound, "main")).toThrow("requires a real message ID");
      expect(store.input("invalid-origin")).toBeNull();
    }
    expect(() => store.receive({ ...inbound("foreign-interaction", route({ platform: "slack" })),
      messageId: null, interactionId: "1750000000000000001" }, "main")).toThrow("requires a real message ID");
  });

  test("workflow choices commit atomically with original source and exact immutable handoff", () => {
    const { store, path } = fixture();
    const managed = admitLane(store);
    const original = { ...inbound("workflow-source", route({ threadId: "source-thread" })), text: "Inspect the authorized repository" };
    store.receive(original, "main", { [`user-source:${original.id}`]: "true" });
    const handoff = { ...original, id: "workflow-handoff", route: managed.route, text: "Inspect just this bounded part" };
    const workflow = { name: "super-plan" as const, reason: "Planning is needed for this authorized task", sourceId: original.id, provenance: "head" as const };
    const metadata = { [`handoff-source:${handoff.id}`]: original.id };
    expect(store.receive(handoff, managed.id, metadata, workflow)).toBe(true);
    expect(store.receive(handoff, managed.id, metadata, workflow)).toBe(false);
    for (const changed of [null, { ...workflow, name: "super-loop" as const }, { ...workflow, reason: "A different choice" },
      { ...workflow, sourceId: "foreign" }, { ...workflow, provenance: "user" as const }]) {
      expect(() => store.receive(handoff, managed.id, metadata, changed)).toThrow("Workflow identity conflict");
    }
    workflow.reason = "Caller mutation after admission";
    expect(store.input(handoff.id)?.workflow?.reason).toBe("Planning is needed for this authorized task");
    expect(store.input(original.id)).toMatchObject({ ...original, workflow: null, target: "main", state: "pending" });
    store.close();
    const reopened = open(path);
    expect(reopened.input(handoff.id)).toMatchObject({ route: managed.route, workflow: {
      name: "super-plan", sourceId: original.id, provenance: "head", reason: "Planning is needed for this authorized task",
    } });
    expect(reopened.input(original.id)?.text).toBe(original.text);
  });

  test("reads pre-SUPER rows without requeueing a handoff or reinterpreting previously ordinary text", () => {
    const { store, path } = fixture();
    const managed = admitLane(store);
    const pendingBeforeUpgrade = store.inputs(managed.id, "pending");
    const original = { ...inbound("old-workflow-source", route({ threadId: "old-source" })), text: "/ulw-plan inspect",
      attachments: [{ id: "file", name: "reference.txt", size: 12, contentType: "text/plain",
        url: "https://cdn.discordapp.com/attachments/1/2/reference.txt?ex=original" }] };
    const handoff = { ...original, id: "old-workflow-handoff", route: managed.route, text: "Plan only the bounded change" };
    const ordinary = { ...inbound("old-ordinary-text"), text: "super-plan change the repository" };
    const userActivation = { name: "ulw-plan", reason: "Original invocation", sourceId: original.id, provenance: "user" as const };
    const headActivation = { ...userActivation, reason: "Typed planning handoff", provenance: "head" as const };
    store.close();
    const oldDb = new Database(path);
    try {
      const insert = oldDb.query("INSERT INTO inputs(id, data, target, state, request_id, generation) VALUES (?, ?, ?, ?, ?, ?)");
      insert.run(original.id, JSON.stringify({ ...original, workflow: userActivation }), "main", "pending", null, null);
      insert.run(handoff.id, JSON.stringify({ ...handoff, workflow: headActivation }), managed.id, "submitted", "old-ticket", 7);
      insert.run(ordinary.id, JSON.stringify(ordinary), "main", "done", "ordinary-ticket", 1);
      const source = oldDb.query("INSERT INTO metadata(key, value) VALUES (?, ?)");
      source.run(`user-source:${original.id}`, "true");
      source.run(`handoff-source:${handoff.id}`, original.id);
      source.run(`user-source:${ordinary.id}`, "true");
    } finally {
      oldDb.close();
    }
    const reopened = open(path);
    expect(reopened.input(original.id)).toMatchObject({ ...original, workflow: { ...userActivation, name: "super-plan" } });
    expect(reopened.input(handoff.id)).toMatchObject({ ...handoff, workflow: { ...headActivation, name: "super-plan" },
      target: managed.id, state: "submitted", requestId: "old-ticket", generation: 7 });
    expect(reopened.input(ordinary.id)).toMatchObject({ ...ordinary, workflow: null, state: "done", requestId: "ordinary-ticket" });
    expect(reopened.receive(ordinary, "main")).toBe(false);
    expect(() => reopened.receive(ordinary, "main", {}, { ...userActivation, name: "super-plan", sourceId: ordinary.id })).toThrow("Workflow identity conflict");
    expect(reopened.receive(handoff, "main", {}, { ...headActivation, name: "super-plan" })).toBe(false);
    expect(() => reopened.receive(handoff, managed.id, {}, { ...headActivation, name: "super-loop" })).toThrow("Workflow identity conflict");
    expect(reopened.inputs(managed.id, "pending")).toEqual(pendingBeforeUpgrade);
    const refreshed = { ...original, attachments: [{ ...original.attachments[0]!, url: "https://cdn.discordapp.com/attachments/1/2/reference.txt?ex=refreshed" }] };
    expect(reopened.receive(refreshed, "main", {}, { ...userActivation, name: "super-plan" })).toBe(false);
    const onDisk = new Database(path, { readonly: true });
    try {
      const data = onDisk.query<{ data: string }, [string]>("SELECT data FROM inputs WHERE id = ?");
      expect(JSON.parse(data.get(original.id)!.data)).toEqual({ ...refreshed, workflow: userActivation });
      expect(JSON.parse(data.get(handoff.id)!.data)).toEqual({ ...handoff, workflow: headActivation });
      expect(JSON.parse(data.get(ordinary.id)!.data)).toEqual(ordinary);
    } finally {
      onDisk.close();
    }
  });

  test("reports and inbound object properties do not acquire workflow authority", () => {
    const { store } = fixture();
    const managed = admitLane(store);
    const source = inbound("actual-user");
    const workflow = { name: "super-loop" as const, sourceId: source.id, reason: "Original invocation", provenance: "user" as const };
    store.receive(source, "main", { [`user-source:${source.id}`]: "true" }, workflow);
    const copied = { ...source, id: "copied", workflow };
    store.receive(copied, managed.id);
    expect(store.input(copied.id)?.workflow).toBeNull();
    store.settle(copied.id, "done", { id: "result", text: "ulw-loop orchestrate report prose" });
    expect(store.input(`report:${copied.id}`)?.workflow).toBeNull();
    expect(() => store.receive(inbound("internal-selection"), managed.id, {
      "handoff-source:internal-selection": `report:${copied.id}`,
    }, { ...workflow, sourceId: `report:${copied.id}`, provenance: "head" })).toThrow("original user source");
    expect(store.input("internal-selection")).toBeNull();
  });

  test("cancelled original sources and mismatched handoffs cannot admit selected workflow work", () => {
    const { store } = fixture();
    const managed = admitLane(store);
    const source = inbound("cancelled-source");
    store.receive(source, "main", { [`user-source:${source.id}`]: "true" });
    const workflow = { name: "super-plan" as const, sourceId: source.id, reason: "Bounded planning", provenance: "head" as const };
    expect(() => store.receive(inbound("wrong-handoff"), managed.id, { "handoff-source:wrong-handoff": "other" }, workflow)).toThrow("exact handoff");
    store.settle(source.id, "cancelled");
    expect(() => store.receive(inbound("cancelled-handoff"), managed.id, { "handoff-source:cancelled-handoff": source.id }, workflow)).toThrow("uncancelled");
    expect(store.input("wrong-handoff")).toBeNull();
    expect(store.input("cancelled-handoff")).toBeNull();
  });

  test("logical DM topics share transport but never lane, request, or approval identity", () => {
    const { store } = fixture();
    const physical = route({ guildId: null, threadId: null });
    const one = { ...physical, topicId: "topic-one" };
    const two = { ...physical, topicId: "topic-two" };
    expect(physicalRouteKey(one)).toBe(routeKey(physical));
    expect(physicalRouteKey(two)).toBe(routeKey(physical));
    expect(routeKey(one)).not.toBe(routeKey(two));
    expect(routeKey(physical)).toBe(JSON.stringify([
      physical.platform, physical.accountId, physical.authorityId, physical.guildId, physical.channelId, physical.threadId,
    ]));
    admitLane(store, "one", one);
    admitLane(store, "two", two);
    expect(store.laneForRoute(one)?.id).toBe("one");
    expect(store.laneForRoute(two)?.id).toBe("two");
    expect(store.laneForRoute(physical)).toBeNull();
    store.receive(inbound("follow", one), "one");
    expect(() => store.bindInput("follow", "two")).toThrow();
    store.putApproval({ ...approval("one-card", "one"), route: one });
    expect(() => store.putApproval({ ...approval("one-card", "one"), route: two })).toThrow("identity conflict");
  });

  test("intake and topic metadata commit together and duplicate events cannot change the active topic", () => {
    const { store, path } = fixture();
    const input = inbound("boundary", route({ guildId: null, threadId: null, topicId: "first" }));
    expect(store.receive(input, null, { "dm:active": "first" })).toBe(true);
    expect(store.receive(input, null, { "dm:active": "second" })).toBe(false);
    expect(store.getMeta("dm:active")).toBe("first");
    expect(() => store.receive(inbound("invalid"), "unknown", { "dm:active": "wrong" })).toThrow();
    expect(store.input("invalid")).toBeNull();
    expect(store.getMeta("dm:active")).toBe("first");
    expect(() => store.receive(inbound("rollback"), null, {
      "dm:active": "wrong", "invalid-value": null as unknown as string,
    })).toThrow();
    expect(store.input("rollback")).toBeNull();
    expect(store.getMeta("dm:active")).toBe("first");
    store.close();
    const reopened = open(path);
    expect(reopened.input("boundary")?.route.topicId).toBe("first");
    expect(reopened.getMeta("dm:active")).toBe("first");
  });

  function queuedChoice(store: Store, directory: string, destination = route()) {
    const original = { ...inbound("history-choice", destination),
      ...(destination.platform === "slack" ? { receivedAt: 1_750_000_000_000, messageId: "1750000000.000000" } : {}) };
    const confirmedAt = original.receivedAt + 100;
    const questionId = `${original.id}:workspace`;
    store.receive(original, null, {
      [`user-source:${original.id}`]: "true",
      [`topic-history:${original.id}`]: JSON.stringify([{ cwd: realpathSync(directory) }, { cwd: "/other-workspace" }]),
    });
    store.queueOutput({ id: questionId, sourceId: original.id, route: original.route, text: "Which prior task?" });
    const input = store.input(original.id);
    if (!input) throw new Error("Original choice source not admitted");
    return { input, confirmedAt, deadline: confirmedAt + TOPIC_CHOICE_WAIT_MS };
  }

  function confirmedChoice(store: Store, directory: string, destination = route(), lastSlackPart?: string) {
    const choice = queuedChoice(store, directory, destination);
    const questionId = `${choice.input.id}:workspace`;
    const slack = destination.platform === "slack";
    const first = "1750000000.010000";
    if (lastSlackPart) {
      store.setMeta(`slack:output-last:${questionId}`, lastSlackPart);
      store.setMeta(`slack:output-part:${JSON.stringify([destination.accountId, destination.channelId, lastSlackPart])}`, questionId);
    }
    store.claimOutput(questionId);
    const clock = spyOn(Date, "now").mockReturnValue(choice.confirmedAt);
    try { store.finishOutput(questionId, "sent", slack ? first : "question"); }
    finally { clock.mockRestore(); }
    return slack ? { ...choice, deadline: Math.ceil(Number(lastSlackPart ?? first) * 1000) + TOPIC_CHOICE_WAIT_MS } : choice;
  }

  test.each(["Gateway", "deferred HEAD"] as const)(
    "Slack choices fence fallback only after the last posted question part in the %s ledger", ledger => {
      const { store, directory } = fixture();
      const workspace = join(directory, "Docs & Review");
      mkdirSync(workspace);
      const destination = route({ platform: "slack", guildId: "TTEAM", accountId: "TTEAM:UBOT", authorityId: "UOWNER",
        channelId: "CWORK", threadId: "1749999999.000001" });
      const { input, confirmedAt, deadline } = confirmedChoice(store, directory, destination, "1750000000.025000");
      store.setMeta(`topic-history:${input.id}`, JSON.stringify([{ cwd: realpathSync(workspace) }, { cwd: realpathSync(directory) }]));
      const gateway = ledger === "Gateway" ? new GatewayStore(directory) : null;
      const queued: { id: string; seq?: number }[] = [];
      const explicit = (option: number | string) => `!choose ${input.messageId} ${option}`;
      const writeChoice = (ts: string, receivedAt: number, text: string, fields: Partial<Inbound> = {}) => {
        const answer: Inbound = { ...inbound(`slack:TTEAM:UBOT:CWORK:${ts}:original`, destination),
          messageId: ts, receivedAt, text, slackVerifiedRoutingBody: true, ...fields };
        const { id } = answer;
        if (gateway) {
          gateway.admit({ kind: "message", input: answer });
          const pending = gateway.next();
          if (!pending) throw new Error("Expected the pending Slack choice");
          queued.push({ id, seq: pending.sequence });
        } else {
          store.deferredRouting.enqueue(answer);
          queued.push({ id });
        }
      };
      const dropChoices = () => {
        for (const { id, seq } of queued.splice(0)) {
          if (gateway && seq !== undefined) gateway.receipt(seq, "rejected");
          else store.deferredRouting.remove(id);
        }
      };
      const clock = spyOn(Date, "now").mockReturnValue(deadline + 1);
      try {
        writeChoice("1750000000.020000", confirmedAt - 80, explicit(2));
        expect(store.hasPendingTopicChoice(input, deadline)).toBe(false);
        dropChoices();
        writeChoice("1750000000.020001", confirmedAt - 79.999, "2");
        expect(store.hasPendingTopicChoice(input, deadline)).toBe(false);
        dropChoices();
        writeChoice("1750000000.031000", confirmedAt - 69, explicit(3));
        expect(store.hasPendingTopicChoice(input, deadline)).toBe(false);
        dropChoices();
        writeChoice("1750000000.032000", confirmedAt - 68, explicit(2), { unresolvedReply: true });
        expect(store.hasPendingTopicChoice(input, deadline)).toBe(false);
        dropChoices();
        const encoded = workspace.replaceAll("&", "&amp;");
        writeChoice("1750000000.035123", confirmedAt - 64.877, explicit(encoded));
        expect(store.tryAutoTopicChoice(input, deadline, "")).toBe(false);
        dropChoices();
        writeChoice("1750000000.035124", confirmedAt - 64.876, "2");
        expect(store.hasPendingTopicChoice(input, deadline)).toBe(true);
        dropChoices();
        writeChoice("1750000000.035125", confirmedAt - 64.875, basename(workspace));
        expect(store.hasPendingTopicChoice(input, deadline)).toBe(true);
        dropChoices();
        writeChoice("1750000000.235126", confirmedAt + 135.126, "3");
        expect(store.hasPendingTopicChoice(input, deadline)).toBe(false);
        dropChoices();
        writeChoice("1750000300.025001", deadline + 0.001, "2");
        expect(store.hasPendingTopicChoice(input, deadline)).toBe(false);
        dropChoices();
        writeChoice("1750000000.235127", confirmedAt + 135.127, "2",
          { id: "slack:TTEAM:UBOT:CWORK:1750000000.235127:edit:revision" });
        expect(store.hasPendingTopicChoice(input, deadline)).toBe(false);
        dropChoices();
        writeChoice("1750000000.235128", confirmedAt + 135.128, "2",
          { reply: { messageId: "1750000000.200000", authorId: null, text: null } });
        expect(store.hasPendingTopicChoice(input, deadline)).toBe(false);
        dropChoices();
        writeChoice("1750000000.235129", confirmedAt + 135.129, "2",
          { attachments: [{ id: "FREPORT", name: "report.txt", url: "https://files.slack.com/report", size: 20 }] });
        expect(store.hasPendingTopicChoice(input, deadline)).toBe(false);
        dropChoices();
        const header = `cwd: ${encoded}`;
        writeChoice("1750000000.250123", confirmedAt + 150.123, `<@UBOT> ${header}`, { unresolvedReply: true, routingText: header });
        expect(store.hasPendingTopicChoice(input, deadline)).toBe(false);
        dropChoices();
        writeChoice("1750000000.040122", confirmedAt - 59.878, encoded);
        expect(store.hasPendingTopicChoice(input, deadline)).toBe(true);
        dropChoices();
        writeChoice("1750000000.040123", confirmedAt - 59.877, `<@UBOT> ${header}\nStart another task`,
          { routingText: `${header}\nStart another task`, slackVerifiedRoutingBody: true });
        expect(store.hasPendingTopicChoice(input, deadline)).toBe(false);
        dropChoices();
        writeChoice("1750000000.040124", confirmedAt - 59.876, `<@UBOT> ${header}`,
          { routingText: header, slackVerifiedRoutingBody: undefined });
        expect(store.hasPendingTopicChoice(input, deadline)).toBe(false);
        dropChoices();
        writeChoice("1750000000.040130", confirmedAt - 59.870, `<@UBOT> ${header}`, { routingText: header });
        expect(store.tryAutoTopicChoice(input, deadline, "")).toBe(false);
        dropChoices();
        writeChoice("1750000000.040125", confirmedAt - 59.875, "2", { slackVerifiedRoutingBody: undefined });
        expect(store.hasPendingTopicChoice(input, deadline)).toBe(false);
        dropChoices();
        writeChoice("1750000000.040126", confirmedAt - 59.874, explicit(2), { slackVerifiedRoutingBody: undefined });
        expect(store.hasPendingTopicChoice(input, deadline)).toBe(false);
        dropChoices();
        writeChoice("1750000000.040127", confirmedAt - 59.873, "2",
          { reply: { messageId: input.messageId ?? "", authorId: null, text: null } });
        expect(store.hasPendingTopicChoice(input, deadline)).toBe(false);
        dropChoices();
        expect(store.tryAutoTopicChoice(input, deadline, "")).toBe(true);
      } finally {
        clock.mockRestore();
        gateway?.close();
      }
    });

  test.each(["normal receipt", "live IPC loss", "IPC lost before the receipt commits"] as const)(
    "a Slack workspace question uses the final durable post as its choice clock (%s)", outcome => {
      const { store, directory } = fixture();
      const destination = route({ platform: "slack", guildId: "TTEAM", accountId: "TTEAM:UBOT", authorityId: "UOWNER",
        channelId: "CWORK", threadId: "1749999999.000001" });
      const { input } = queuedChoice(store, directory, destination);
      const id = `${input.id}:workspace`;
      const first = "1750000000.010000";
      const last = "1750000000.025123";
      const result = { ok: true, value: first };
      const gateway = new GatewayStore(directory);
      expect(store.claimOutput(id)).toBe(true);
      const claimed = store.output(id);
      gateway.beginEffect("workspace-send", "send", [claimed]);
      gateway.setMeta(`slack:output-last:${id}`, last);
      gateway.setMeta(`slack:output-part:${JSON.stringify([destination.accountId, destination.channelId, last])}`, id);
      const clock = spyOn(Date, "now").mockReturnValue(input.receivedAt + 10_000);
      try {
        if (outcome === "IPC lost before the receipt commits") {
          expect(store.reconcileSlackOutput(id)).toBe(false);
          store.finishOutput(id, "uncertain", undefined, "IPC did not return a receipt");
          gateway.finishEffect("workspace-send", result);
          expect(store.reconcileSlackOutput(id)).toBe(false);
          expect(store.output(id)).toMatchObject({ state: "uncertain", remoteId: null });
          expect(store.getMeta(`topic-choice-deadline:${input.id}`)).toBeNull();
        } else {
          gateway.finishEffect("workspace-send", result);
          if (outcome === "normal receipt") store.finishOutput(id, "sent", first);
          else expect(store.reconcileSlackOutput(id)).toBe(true);
          expect(store.output(id)).toMatchObject({ state: "sent", remoteId: first, error: null });
          expect(store.getMeta(`topic-choice-deadline:${input.id}`)).toBe(String(input.receivedAt + 26 + TOPIC_CHOICE_WAIT_MS));
          expect(store.reconcileSlackOutput(id)).toBe(false);
        }
        expect(store.claimOutput(id)).toBe(false);
      } finally {
        clock.mockRestore();
        gateway.close();
      }
    });

  test.each(["completed", "completed-single", "bad-multipart", "attempted", "ambiguous", "malformed", "file-receipt", "old-post",
    "changed-text", "changed-route", "extra-argument", "duplicate", "unrelated", "discord", "cancelled",
    "already-uncertain", "completed-after-recovery"] as const)(
    "startup never replays a claimed workspace question and requires exact durable proof to confirm it (%s)", outcome => {
      const { store, directory, path } = fixture();
      const destination = outcome === "discord" ? route() : route({ platform: "slack", guildId: "TTEAM",
        accountId: "TTEAM:UBOT", authorityId: "UOWNER", channelId: "CWORK", threadId: "1749999999.000001" });
      const { input, deadline } = queuedChoice(store, directory, destination);
      const id = `${input.id}:workspace`;
      expect(store.claimOutput(id)).toBe(true);
      const attempt = store.output(id);
      if (!attempt) throw new Error("Question was not claimed");
      if (outcome === "already-uncertain") store.finishOutput(id, "uncertain", undefined, "Previously held");
      if (outcome === "cancelled") store.settle(input.id, "cancelled");
      const gateway = new GatewayStore(directory);
      const effectId = crypto.randomUUID();
      const first = "1750000000.010000";
      const last = "1750000000.025123";
      const args = [{
        ...attempt,
        text: outcome === "changed-text" ? "Another message" : attempt.text,
        route: outcome === "changed-route" ? { ...attempt.route, channelId: "COTHER" } : attempt.route,
      }];
      gateway.beginEffect(effectId, outcome === "unrelated" ? "editThread" : "send",
        outcome === "extra-argument" ? [...args, {}] : args);
      if (outcome === "duplicate") gateway.beginEffect(crypto.randomUUID(), "send", [{ ...attempt, text: "other attempt" }]);
      const success = { ok: true, value: outcome === "file-receipt" ? "file:F1234" : outcome === "old-post"
        ? input.messageId : outcome === "malformed" ? "1750000000.01" : first };
      if (outcome !== "attempted" && outcome !== "completed-after-recovery") {
        gateway.finishEffect(effectId, outcome === "ambiguous" ? { ok: false, certainty: "uncertain" } : success);
      }
      if (outcome === "completed" || outcome === "bad-multipart") {
        gateway.setMeta(`slack:output-last:${id}`, last);
        gateway.setMeta(`slack:output-part:${JSON.stringify([destination.accountId, destination.channelId, last])}`,
          outcome === "completed" ? id : "a-different-output");
      }
      store.close();
      const clock = spyOn(Date, "now").mockReturnValue(deadline + TOPIC_CHOICE_WAIT_MS);
      try {
        const reopened = open(path);
        reopened.recoverDeliveries();
        if (outcome === "completed-after-recovery") gateway.finishEffect(effectId, success);
        reopened.recoverDeliveries();
        const recoveredAtMs = outcome === "completed" ? 26 : outcome === "completed-single" ? 10 : null;
        expect(reopened.output(id)).toMatchObject(recoveredAtMs !== null
          ? { state: "sent", remoteId: first, error: null } : { state: "uncertain", remoteId: null });
        expect(reopened.getMeta(`topic-choice-deadline:${input.id}`)).toBe(recoveredAtMs === null
          ? null : String(input.receivedAt + recoveredAtMs + TOPIC_CHOICE_WAIT_MS));
        expect(reopened.claimOutput(id)).toBe(false);
      } finally {
        clock.mockRestore();
        gateway.close();
      }
    });

  test.each([
    ["restart ACK", "startup", "exact"], ["restart ACK", "live", "exact"],
    ["restart ACK", "startup", "operator stopped"], ["restart ACK", "live", "another restart fence"],
    ["restart ACK", "startup", "rejected"], ["restart ACK", "live", "rejected"],
    ["restart ACK", "live", "incomplete"], ["restart ACK", "startup", "rejected with wrong route"],
    ["restart ACK", "startup", "maximum wire delay"], ["restart ACK", "live", "maximum wire delay"],
    ["restart ACK", "startup", "wire delay exceeds u64"], ["restart ACK", "live", "wire delay exceeds u64"],
    ["kickoff", "startup", "exact"], ["kickoff", "live", "exact"],
    ["kickoff", "startup", "wrong route"], ["kickoff", "live", "no kickoff marker"], ["kickoff", "live", "rejected"],
    ["ordinary post", "startup", "exact"], ["ordinary post", "live", "exact"],
  ] as const)("Slack %s recovery uses only a scoped plain-post receipt (%s, %s)", (kind, recovery, scenario) => {
    const { store, path, directory } = fixture();
    const destination = route({ platform: "slack", guildId: "TTEAM", accountId: "TTEAM:UBOT", authorityId: "UOWNER",
      channelId: "CWORK", threadId: "1750000000.000001" });
    const source = { ...inbound("original", destination), messageId: "1750000000.010000",
      ...(kind === "restart ACK" ? { text: "/restart" } : {}) };
    const id = `${source.id}:${kind === "restart ACK" ? "restart-ack" : kind === "kickoff" ? "kickoff" : "answer"}`;
    store.receive(source, kind === "restart ACK" ? "main" : null, { [`user-source:${source.id}`]: "true" });
    if (kind === "restart ACK") {
      const fence = { inputId: source.id, ackOutputId: id, requestId: crypto.randomUUID(), ownerPid: 100,
        sessionId: "head-session", sessionFile: "/sessions/head.jsonl", state: "acknowledging", stopBoundary: null };
      store.setMeta(`head:restart:${source.id}`, JSON.stringify(fence));
      store.setMeta("head:restart-fence", JSON.stringify(scenario === "another restart fence"
        ? { ...fence, requestId: crypto.randomUUID() } : fence));
      store.settle(source.id, "done", { id, text: "Restart acknowledgement" });
    } else {
      if (kind === "kickoff") {
        store.createLane(lane("lane", destination), source.id);
        if (scenario !== "no kickoff marker") {
          store.setMeta(`kickoff-output:${source.id}`, id);
          expect(store.kickoffHold("lane")).toEqual({ outputId: id, state: "missing" });
        }
      }
      store.queueOutput({ id, sourceId: source.id, text: "Output", route: destination });
    }

    const gateway = new GatewayStore(directory);
    try {
      expect(store.claimOutput(id)).toBe(true);
      const remoteId = "1750000000.020000";
      const claimed = store.output(id)!;
      gateway.beginEffect("current", "send", [scenario.endsWith("wrong route")
        ? { ...claimed, route: { ...destination, threadId: "1750000000.000002" } } : claimed]);
      const wireDelay = scenario === "maximum wire delay" ? "18446744073709551615"
        : scenario === "wire delay exceeds u64" ? "18446744073709551616" : null;
      if (wireDelay !== null) {
        // Preserve the exact stored tokens before JavaScript can round the two values together.
        using db = new Database(path);
        db.run(`UPDATE gateway_effects SET state = 'complete', result = ? WHERE id = 'current'`,
          [`{"ok":false,"certainty":"rejected","error":"Slack refused the post","retryAfterMs":${wireDelay}}`]);
      } else if (scenario !== "incomplete") gateway.finishEffect("current", scenario.startsWith("rejected")
        ? { ok: false, certainty: "rejected", error: "Slack refused the post", retryAfterMs: 2000 }
        : { ok: true, value: remoteId });
      if (scenario === "operator stopped") gateway.setMeta("gateway:operator-stop", "new operator stop");
      const confirmed = kind !== "ordinary post" && scenario === "exact";
      const rejected = scenario === "rejected" || scenario === "maximum wire delay";
      if (recovery === "startup") store.close();
      const recovered = recovery === "startup" ? open(path) : store;
      if (recovery === "live") expect(recovered.reconcileSlackOutput(id)).toBe(confirmed || rejected);
      recovered.recoverDeliveries();
      expect(recovered.output(id)).toMatchObject(confirmed
        ? { state: "sent", remoteId, error: null }
        : { state: rejected ? "failed" : "uncertain", remoteId: null });
      expect(recovered.claimOutput(id)).toBe(false);
      if (kind === "kickoff" && scenario !== "no kickoff marker") {
        expect(recovered.kickoffHold("lane")).toEqual(confirmed ? null : { outputId: id, state: rejected ? "failed" : "uncertain" });
      }
    } finally { gateway.close(); }
  });

  test("a recently expired Slack history question only fences late numbers, not a newer question or later work", () => {
    const { store, directory } = fixture();
    const destination = route({ platform: "slack", threadId: "1749999999.000001" });
    const { input, deadline } = confirmedChoice(store, directory, destination);
    store.settle(input.id, "cancelled");
    expect(store.hasSlackHistoryChoice(destination, 2, deadline + 1)).toBe(true);
    expect(store.hasSlackHistoryChoice(destination, 2, deadline + 1, "new-question")).toBe(false);
    expect(store.hasSlackHistoryChoice(destination, 2, deadline + TOPIC_CHOICE_WAIT_MS + 1)).toBe(false);
  });

  test.each(["Gateway", "deferred HEAD", "upgraded deferred HEAD"] as const)(
    "a timely Slack choice with fractional milliseconds fences automatic selection from the %s ledger", ledger => {
      const { store, directory, path } = fixture();
      const destination = route({ platform: "slack", guildId: "TTEAM", accountId: "TTEAM:UBOT", authorityId: "UOWNER",
        channelId: "CWORK", threadId: "1749999999.000001" });
      const { input, confirmedAt, deadline } = confirmedChoice(store, directory, destination);
      const id = "slack:TTEAM:UBOT:CWORK:1750000000.250123:original";
      const answer: Inbound = { ...inbound(id, destination), receivedAt: confirmedAt + 150.123, messageId: "1750000000.250123",
        text: "2", slackVerifiedRoutingBody: true };
      const gateway = ledger === "Gateway" ? new GatewayStore(directory) : null;
      const clock = spyOn(Date, "now").mockReturnValue(deadline + 1);
      try {
        if (gateway) gateway.admit({ kind: "message", input: answer });
        else store.deferredRouting.enqueue(answer);
        let controllerStore = store;
        if (ledger === "upgraded deferred HEAD") {
          // Model a pending row on disk made by the old integer-only enqueue.
          store.close();
          {
            using db = new Database(path);
            db.query("UPDATE deferred_routing SET choice_at = NULL WHERE id = ?").run(id);
            db.query("DELETE FROM metadata WHERE key = 'intake:slack-choice-clock'").run();
          }
          controllerStore = open(path);
        }
        expect(controllerStore.tryAutoTopicChoice(input, deadline, "")).toBe(false);
        if (gateway) {
          const row = gateway.next();
          if (!row) throw new Error("Missing unreceipted Slack choice");
          gateway.receipt(row.sequence, "rejected");
        } else controllerStore.deferredRouting.remove(id);
        expect(controllerStore.tryAutoTopicChoice(input, deadline, "")).toBe(true);
      } finally {
        clock.mockRestore();
        gateway?.close();
      }
    });

  const gatewayChoiceCases: readonly {
    readonly name: string;
    readonly holds: boolean;
    readonly event: (fixture: ReturnType<typeof confirmedChoice>, cwd: string) => Partial<Inbound>;
  }[] = [
    { name: "a naked number authored at expiry", holds: true, event: f => ({ text: "2", receivedAt: f.deadline }) },
    { name: "a cwd header without a reply", holds: true, event: (_, cwd) => ({ text: `cwd: ${cwd}` }) },
    { name: "a bare repository in a reply to the original", holds: true,
      event: (f, cwd) => ({ text: basename(cwd), reply: { messageId: f.input.messageId ?? "", authorId: null, text: null } }) },
    { name: "a bare path in a reply to the confirmed question", holds: true,
      event: (_, cwd) => ({ text: cwd, reply: { messageId: "question", authorId: null, text: null } }) },
    { name: "a direct reply posted before the head recorded the question receipt", holds: true,
      event: f => ({ receivedAt: f.confirmedAt - 1, reply: { messageId: "question", authorId: null, text: null } }) },
    { name: "an exact slash-command stop", holds: true, event: () => ({ text: "/stop", messageId: null, interactionId: "901" }) },
    { name: "an unreferenced repo name", holds: false, event: (_, cwd) => ({ text: basename(cwd) }) },
    { name: "an older bare number", holds: false, event: f => ({ receivedAt: f.confirmedAt - 1 }) },
    { name: "an answer authored after expiry", holds: false, event: f => ({ receivedAt: f.deadline + 1 }) },
    { name: "a reply to somebody else's question", holds: false,
      event: () => ({ reply: { messageId: "unrelated-question", authorId: null, text: null } }) },
    { name: "an edited Discord answer", holds: false, event: () => ({ id: "discord:account:902:edit:201:sha" }) },
    { name: "a new work directive", holds: false, event: (_, cwd) => ({ text: `/new cwd: ${cwd}\nStart another task` }) },
    ...(["accountId", "authorityId", "guildId", "channelId", "threadId"] as const).map(field => ({
      name: `another ${field}`, holds: false, event: () => ({ route: route({ [field]: "unrelated" }) }),
    })),
  ];

  for (const { name, holds, event } of gatewayChoiceCases) {
    test(`automatic history choice ${holds ? "waits for" : "ignores"} ${name} in the Gateway ledger`, () => {
      const { store, directory } = fixture();
      const choice = confirmedChoice(store, directory);
      const { input, deadline } = choice;
      const pinKey = `topic-choice-auto:${input.id}`;
      expect(store.hasPendingTopicChoice(input, deadline)).toBe(false); // No Gateway table in standalone Store.
      const gateway = new GatewayStore(directory);
      const clock = spyOn(Date, "now").mockReturnValue(deadline + 10);
      try {
        gateway.admit({ kind: "message", input: {
          ...inbound("discord:account:902:original"), messageId: "902", text: "1", receivedAt: choice.confirmedAt,
          ...event(choice, directory),
        } });
        expect(store.hasPendingTopicChoice(input, deadline)).toBe(holds);
        // An admission after the preliminary check cannot slip through the atomic recheck.
        expect(store.tryAutoTopicChoice(input, deadline, "")).toBe(!holds);
        expect(store.getMeta(pinKey)).toBe(holds ? null : "");
        if (holds) {
          const queued = gateway.next();
          if (!queued) throw new Error("Expected the persisted Gateway message");
          gateway.receipt(queued.sequence, "unresolved");
          expect(store.hasPendingTopicChoice(input, deadline)).toBe(true);
          gateway.receipt(queued.sequence, "rejected");
          expect(store.hasPendingTopicChoice(input, deadline)).toBe(false);
          expect(store.tryAutoTopicChoice(input, deadline, "")).toBe(true);
        }
      } finally {
        clock.mockRestore();
        gateway.close();
      }
    });
  }

  for (const { name, holds, event } of gatewayChoiceCases) {
    test(`automatic history choice ${holds ? "waits for" : "ignores"} ${name} ACKed but awaiting deferred routing`, () => {
      const { store, directory } = fixture();
      const choice = confirmedChoice(store, directory);
      const { input, deadline } = choice;
      const clock = spyOn(Date, "now").mockReturnValue(deadline + 10);
      try {
        const deferred = {
          ...inbound("discord:account:902:original"), messageId: "902", text: "1", receivedAt: choice.confirmedAt,
          ...event(choice, directory),
        };
        store.deferredRouting.enqueue(deferred);
        expect(store.hasPendingTopicChoice(input, deadline)).toBe(holds);
        expect(store.tryAutoTopicChoice(input, deadline, "")).toBe(!holds);
        store.deferredRouting.remove(deferred.id);
        if (holds) expect(store.tryAutoTopicChoice(input, deadline, "")).toBe(true);
      } finally { clock.mockRestore(); }
    });
  }

  test.each(["not expired", "stale deadline", "manual choice", "already automatic", "cancelled"] as const)(
    "the local-only Store refuses an automatic history pin when %s", scenario => {
      const { store, directory } = fixture();
      const { input, deadline } = confirmedChoice(store, directory);
      const pinKey = `topic-choice-auto:${input.id}`;
      const clock = spyOn(Date, "now").mockReturnValue(scenario === "not expired" ? deadline - 1 : deadline);
      try {
        if (scenario === "manual choice") store.setMeta(`topic-previous:${input.id}`, "owner-pin");
        if (scenario === "already automatic") expect(store.tryAutoTopicChoice(input, deadline, "")).toBe(true);
        if (scenario === "cancelled") store.settle(input.id, "cancelled");
        expect(store.tryAutoTopicChoice(input, scenario === "stale deadline" ? deadline - 1 : deadline, "new-pin")).toBe(false);
        expect(store.getMeta(pinKey)).toBe(scenario === "already automatic" ? "" : null);
      } finally { clock.mockRestore(); }
    });

  test("concurrent admission persists one immutable request and preserves ordering", async () => {
    const { store, path } = fixture();
    const input = inbound("one");
    const results = await Promise.all(Array.from({ length: 16 }, () => Promise.resolve().then(() => store.receive(input, null))));
    expect(results.filter(Boolean)).toHaveLength(1);
    store.receive(inbound("two"), "main");
    expect(store.inputs().map(input => input.id)).toEqual(["one", "two"]);
    expect(() => store.receive({ ...input, text: "changed" }, null)).toThrow("identity conflict");
    expect(() => store.receive({ ...input, route: route({ authorityId: "other" }) }, null)).toThrow("identity conflict");
    expect(() => store.receive({ ...input, attachments: [{ id: "a", name: "a", url: "https://example.test/a", size: 1 }] }, null))
      .toThrow("identity conflict");
    store.close();
    const reopened = open(path);
    expect(reopened.receive(input, "main")).toBe(false);
    expect(reopened.input("one")?.target).toBeNull();
    expect(reopened.getMeta("missing")).toBeNull();
    reopened.setMeta("cursor", "event-1");
    reopened.setMeta("cursor", "event-2");
    reopened.close();
    expect(open(path).getMeta("cursor")).toBe("event-2");
  });

  test("normalized Discord signature refresh replays update only pending attachment URLs", async () => {
    const { store, path } = fixture();
    const client = new Client({ intents: [] });
    client.user = { id: "2" } as ClientUser;
    const messenger = new DiscordMessenger({ token: "unused", ownerId: "1", allowedGuildIds: ["3"], allowedChannelIds: ["4"], client });
    const attachment = { id: "77", name: "notes.txt", size: 12, contentType: "text/plain" };
    const originalUrl = "https://cdn.discordapp.com/attachments/10/77/notes.txt?ex=100&is=10&hm=original";
    const refreshedUrl = "https://cdn.discordapp.com/attachments/10/77/notes.txt?ex=200&is=20&hm=refreshed";
    const laterUrl = "https://cdn.discordapp.com/attachments/10/77/notes.txt?ex=300&is=30&hm=later";
    const message = {
      id: "100", author: { id: "1", bot: false }, webhookId: null, type: 0, content: "Review attached notes",
      channel: { id: "10", guildId: "3", parentId: "4", isThread: () => true },
      editedTimestamp: 2000, createdTimestamp: 1000,
      attachments: new Collection([[attachment.id, { ...attachment, url: originalUrl }]]),
    } as unknown as Message;
    try {
      const original = messenger.normalize(message)!;
      expect(original.attachments).toEqual([{ ...attachment, url: originalUrl }]);
      const replay = messenger.normalize({ ...message, attachments: new Collection([[attachment.id, { ...attachment, url: refreshedUrl }]]) } as Message)!;
      expect(replay.id).toBe(original.id);
      expect(store.receive(original, "main")).toBe(true);
      expect(store.receive(replay, null)).toBe(false);
      expect(store.input(original.id)).toEqual({ ...replay, workflow: null, target: "main", state: "pending", requestId: null, generation: null });
      expect(store.inputs()).toHaveLength(1);
      expect(store.submit(original.id, "native", 0)).toBe(true);
      const afterSubmit = messenger.normalize({ ...message, attachments: new Collection([[attachment.id, { ...attachment, url: laterUrl }]]) } as Message)!;
      expect(afterSubmit.id).toBe(original.id);
      expect(store.receive(afterSubmit, null)).toBe(false);
      expect(store.input(original.id)).toMatchObject({ target: "main", state: "submitted", requestId: "native", generation: 0, attachments: [{ ...attachment, url: refreshedUrl }] });
      store.close();
      expect(open(path).input(original.id)?.attachments[0]?.url).toBe(refreshedUrl);
    } finally { await messenger.stop(); }
  });

  test("attachment replay preserves stable metadata and rejects all non-signature URL changes", () => {
    const { store } = fixture();
    const attachment = { id: "a", name: "a.txt", url: "https://cdn.discordapp.com/attachments/a?width=40&ex=100&hm=old", size: 3, contentType: "text/plain" };
    const input = { ...inbound("with-file"), attachments: [attachment] };
    store.receive(input, "main");
    for (const patch of [
      { id: "other" }, { name: "changed.txt" }, { size: 4 }, { contentType: "application/json" },
      { url: "https://cdn.discordapp.com/attachments/other?width=40&ex=200&hm=new" },
      { url: "https://cdn.discordapp.com/attachments/a?width=41&ex=200&hm=new" },
      { url: "https://media.discordapp.net/attachments/a?width=40&ex=200&hm=new" },
      { url: "https://evil.example/attachments/a?width=40&ex=200&hm=new" },
    ]) expect(() => store.receive({ ...input, attachments: [{ ...attachment, ...patch }] }, null)).toThrow("identity conflict");
    expect(() => store.receive({ ...input, text: "changed", attachments: [{ ...attachment, url: attachment.url.replace("hm=old", "hm=new") }] }, null)).toThrow("identity conflict");
    expect(() => store.receive({ ...input, route: route({ threadId: "foreign" }), attachments: [{ ...attachment, url: attachment.url.replace("hm=old", "hm=new") }] }, null)).toThrow("identity conflict");
    expect(store.input(input.id)?.attachments).toEqual([attachment]);
    const other = { id: "b", name: "b.txt", url: "https://cdn.discordapp.com/attachments/b?hm=old", size: 4 };
    const ordered = { ...inbound("two-files"), attachments: [attachment, other] };
    store.receive(ordered, "main");
    expect(store.receive({ ...ordered, attachments: [{ ...other, url: other.url.replace("hm=old", "hm=new") }, attachment] }, null)).toBe(false);
    expect(store.input(ordered.id)?.attachments.map(file => file.id)).toEqual(["a", "b"]);
    expect(store.input(ordered.id)?.attachments[1]?.url).toContain("hm=new");
  });

  test("submitted and terminal input replays retain the exact accepted attachment payload", () => {
    const { store } = fixture();
    for (const state of ["submitted", "uncertain", "done", "cancelled"] as const) {
      const attachment = { id: "a", name: "a.txt", url: "https://cdn.discordapp.com/attachments/a?ex=100&hm=old", size: 3 };
      const input = { ...inbound(`file-${state}`), attachments: [attachment] };
      store.receive(input, "main");
      expect(store.submit(input.id, `native-${state}`, 0)).toBe(true);
      if (state !== "submitted") store.settle(input.id, state);
      const before = store.input(input.id);
      expect(store.receive({ ...input, attachments: [{ ...attachment, url: attachment.url.replace("ex=100&hm=old", "ex=200&hm=new") }] }, null)).toBe(false);
      expect(store.input(input.id)).toEqual(before);
    }
    const external = { ...inbound("external"), attachments: [{ id: "a", name: "a", url: "https://example.test/a?hm=old", size: 3 }] };
    store.receive(external, "main");
    expect(() => store.receive({ ...external, attachments: [{ ...external.attachments[0]!, url: "https://example.test/a?hm=new" }] }, null)).toThrow("identity conflict");
  });

  test("lane creation and source binding are idempotent under repeated admission", async () => {
    const { store } = fixture();
    store.receive(inbound("source"), "main");
    const results = await Promise.all(Array.from({ length: 8 }, (_, index) => Promise.resolve().then(() =>
      store.createLane(lane(`candidate-${index}`), "source"))));
    expect(new Set(results.map(lane => lane.id)).size).toBe(1);
    expect(store.lanes()).toHaveLength(1);
    const selected = results[0]!;
    expect(store.input("source")?.target).toBe(selected.id);
    expect(store.submit("source", "request", 0)).toBe(true);
    expect(store.createLane(lane("another", route(), { title: "Do not overwrite" }), "source")).toEqual(selected);
    expect(store.receive(inbound("source"), null)).toBe(false);
    expect(store.input("source")?.state).toBe("submitted");
    expect(store.input("source")?.target).toBe(selected.id);
    expect(() => store.createLane(lane("another", route(), { cwd: "/unrelated" }), "source")).toThrow("different route or repository");
  });

  test("a pre-placement ledger is readable as local before and after migration", () => {
    const directory = mkdtempSync(join(tmpdir(), "omp-superagent-legacy-placement-"));
    directories.push(directory);
    const path = join(directory, "coordination.sqlite");
    const legacy = lane();
    const db = new Database(path);
    try {
      db.run("CREATE TABLE lanes (id TEXT PRIMARY KEY, route_key TEXT NOT NULL UNIQUE, generation INTEGER NOT NULL, data TEXT NOT NULL)");
      db.query("INSERT INTO lanes (id,route_key,generation,data) VALUES (?,?,?,?)")
        .run(legacy.id, routeKey(legacy.route), legacy.generation, JSON.stringify(legacy));
      expect(readLaneRows(db).map(lanePlacement)).toEqual([{ target: "local" }]);
    } finally { db.close(); }

    const migrated = open(path);
    expect(migrated.lane(legacy.id)).toEqual(legacy);
    expect(migrated.nextGeneration(legacy.id)).toMatchObject({ id: legacy.id, generation: 1 });
  });

  const gitPlacement = { workerId: "paired-linux", repoId: "1".repeat(64), revision: "2".repeat(40),
    subdir: "pkg/docs", stateDir: "/worker/state" };
  const pathPlacement = { workerId: "paired-linux", stateDir: "/worker/state",
    directory: { requested: "~/work notes", cwd: "/home/worker/work notes", identity: "3:27" } };

  test.each([["Git", gitPlacement], ["directory", pathPlacement]] as const)(
    "%s placement survives generations, writer reopen, route lookup, and read-only status", (_kind, remote) => {
      const { store, path } = fixture();
      store.receive(inbound("source"), "main");
      const selected = store.createLane(lane("remote-lane", route(), { remote, ...("directory" in remote && { repoRoot: null }) }), "source");
      store.nextGeneration(selected.id);
      store.close();
      const reopened = open(path);
      expect(reopened.laneForRoute(selected.route)).toMatchObject({ remote, generation: 1 });
      using readonly = new Database(path, { readonly: true });
      expect(readLaneRows(readonly).map(lanePlacement)).toEqual([{ target: "remote", ...remote }]);
    },
  );

  test.each([
    ["hybrid with Git fields", { ...gitPlacement, ...pathPlacement }],
    ["unresolved directory", { ...pathPlacement, directory: { ...pathPlacement.directory, cwd: "~/work notes" } }],
    ["noncanonical directory", { ...pathPlacement, directory: { ...pathPlacement.directory, cwd: "/home/worker/../work notes" } }],
    ["malformed directory identity", { ...pathPlacement, directory: { ...pathPlacement.directory, identity: "3:27\n" } }],
  ] as const)("read-only status rejects a persisted %s placement", (_kind, remote) => {
    const { store, path } = fixture();
    store.receive(inbound("source"), "main");
    const selected = store.createLane(lane("remote-lane", route(), { remote: pathPlacement, repoRoot: null }), "source");
    store.close();
    using db = new Database(path);
    db.query("UPDATE lanes SET remote = ? WHERE id = ?").run(JSON.stringify(remote), selected.id);
    using readonly = new Database(path, { readonly: true });

    expect(() => readLaneRows(readonly)).toThrow("Invalid durable remote lane placement");
  });

  test("lane reuse cannot change the pinned worker or downgrade it to local", () => {
    const { store } = fixture();
    const remote = { workerId: "paired-linux", repoId: "1".repeat(64), revision: "2".repeat(40),
      subdir: "", stateDir: "/worker/state" };
    store.receive(inbound("source"), "main");
    const selected = store.createLane(lane("remote-lane", route(), { remote }), "source");
    store.receive(inbound("new-source"), null);

    expect(() => store.createLane(lane("candidate", route(), {
      remote: { ...remote, workerId: "other-paired-linux" },
    }), "source")).toThrow("different remote placement");
    expect(() => store.createLane(lane("candidate"), "new-source")).toThrow("different remote placement");
    expect(store.input("new-source")?.target).toBeNull();
    expect(store.lane(selected.id)?.remote).toEqual(remote);
  });

  test("a chosen model and reason survive replays, route reuse, generations, and reopen", () => {
    const { store, path } = fixture();
    const selected = admitLane(store);
    expect(selected.modelReason).toBe("Native judge selected this model for the task.");
    expect(store.createLane(lane("replay", route(), { modelReason: "Do not replace the original reason" }), "source-lane"))
      .toMatchObject({ model: selected.model, modelReason: selected.modelReason });
    const different = { provider: "fixture", id: "efficient" };
    expect(() => store.createLane(lane("conflict", route(), { model: different }), "source-lane")).toThrow("different model");
    store.receive(inbound("new-source"), null);
    expect(() => store.createLane(lane("route-conflict", route(), { model: different }), "new-source")).toThrow("different model");
    expect(store.input("new-source")?.target).toBeNull();
    expect(store.updateLane(selected.id, 0, {
      model: different, modelReason: "Injected mutation", cwd: "/changed",
    } as unknown as Parameters<Store["updateLane"]>[2])).toBe(true);
    const next = store.nextGeneration(selected.id);
    expect(next).toMatchObject({ model: selected.model, modelReason: selected.modelReason, cwd: selected.cwd });
    expect(store.adoptLaneModel(selected.id, next.generation, different, "Cannot adopt a selected lane")).toBe(false);
    store.close();
    expect(open(path).lane(selected.id)).toMatchObject({ model: selected.model, modelReason: selected.modelReason, generation: 1 });
  });

  test("new lane creation requires an exact model even without a selection note", () => {
    const { store } = fixture();
    store.receive(inbound("source"), null);
    for (const patch of [
      { model: null, modelReason: null },
      { model: { provider: "", id: "capable" } },
    ]) expect(() => store.createLane(lane("invalid", route(), patch as unknown as Partial<SelectedLane>), "source")).toThrow("requires an exact model");
    expect(store.lanes()).toEqual([]);
    expect(store.input("source")?.target).toBeNull();
  });

  test("old JSON normalizes only missing selection fields and adoption is generation-fenced exactly once", () => {
    const { store, path } = fixture();
    const original = admitLane(store);
    const { model: _model, modelReason: _reason, modelPreset: _preset, modelPresetSnapshot: _snapshot, ...legacy } = original;
    const db = new Database(path);
    try { db.query("UPDATE lanes SET data = ? WHERE id = ?").run(JSON.stringify(legacy), original.id); }
    finally { db.close(); }
    expect(store.lane(original.id)).toMatchObject({ model: null, modelReason: null });
    expect(store.laneForRoute(original.route)?.model).toBeNull();
    expect(store.lanes()[0]?.modelReason).toBeNull();
    const next = store.nextGeneration(original.id);
    const restored = { provider: "fixture", id: "restored-transcript-model" };
    expect(store.adoptLaneModel(original.id, 0, restored, "Stale native state")).toBe(false);
    expect(store.lane(original.id)?.model).toBeNull();
    expect(() => store.adoptLaneModel(original.id, next.generation, restored, " ")).toThrow("nonempty reason");
    expect(store.adoptLaneModel(original.id, next.generation, restored, "Legacy native transcript adoption, not judge-selected")).toBe(true);
    expect(store.adoptLaneModel(original.id, next.generation, original.model!, "Never replace the adopted selection")).toBe(false);
    store.close();
    expect(open(path).lane(original.id)).toMatchObject({
      model: restored, modelReason: "Legacy native transcript adoption, not judge-selected", generation: 1,
    });
  });

  test("explicit model CAS commits selection, preset snapshot, reason and receipts atomically", () => {
    const { store, path } = fixture();
    const original = admitLane(store);
    const chosen = { provider: "fixture", id: "efficient" };
    const snapshot = { modelRoles: { default: "fixture/efficient", smol: "fixture/capable" } };
    expect(store.changeLaneModel(original.id, 1, original.model, chosen, "Stale generation", "low", snapshot, { receipt: "stale" })).toBe(false);
    expect(store.changeLaneModel(original.id, 0, chosen, chosen, "Wrong previous identity", "low", snapshot, { receipt: "wrong" })).toBe(false);
    expect(store.getMeta("receipt")).toBeNull();
    expect(() => store.changeLaneModel(original.id, 0, original.model, chosen, "Rollback metadata failure", "low", snapshot, {
      receipt: "must-rollback", invalid: null as unknown as string,
    })).toThrow();
    expect(store.lane(original.id)?.model).toEqual(original.model);
    expect(store.getMeta("receipt")).toBeNull();
    expect(store.changeLaneModel(original.id, 0, original.model, chosen, "Explicit idle lane switch", "low", snapshot, { receipt: "committed", pending: "" })).toBe(true);
    expect(store.nextGeneration(original.id)).toMatchObject({ model: chosen, modelPreset: "low", modelPresetSnapshot: snapshot, modelReason: "Explicit idle lane switch", cwd: original.cwd });
    store.close();
    const reopened = open(path);
    expect(reopened.lane(original.id)).toMatchObject({ model: chosen, modelPreset: "low", modelPresetSnapshot: snapshot, modelReason: "Explicit idle lane switch" });
    expect(reopened.getMeta("receipt")).toBe("committed");
    expect(reopened.getMeta("pending")).toBe("");
  });

  test("explicit legacy selection uses a null-expected CAS without converting adoption into mutable control", () => {
    const { store, path } = fixture();
    const original = admitLane(store);
    const { model: _model, modelReason: _reason, modelPreset: _preset, modelPresetSnapshot: _snapshot, ...legacy } = original;
    const db = new Database(path);
    try { db.query("UPDATE lanes SET data = ? WHERE id = ?").run(JSON.stringify(legacy), original.id); }
    finally { db.close(); }
    const chosen = { provider: "fixture", id: "explicit-legacy-choice" };
    expect(store.changeLaneModel(original.id, 0, null, chosen, "Operator explicitly selected a legacy lane model", null, null)).toBe(true);
    expect(store.adoptLaneModel(original.id, 0, original.model!, "Never overwrite an explicit selection")).toBe(false);
    expect(store.changeLaneModel(original.id, 0, null, original.model!, "Stale legacy authority", null, null)).toBe(false);
    expect(store.lane(original.id)).toMatchObject({ model: chosen, modelPreset: null });
  });

  test("all route authority dimensions isolate conversations and cannot be reused across repositories", () => {
    const { store } = fixture();
    const routes = [
      route(), route({ accountId: "other" }), route({ authorityId: "other" }),
      route({ guildId: null }), route({ channelId: "other" }), route({ threadId: "other" }),
      route({ threadId: null }), route({ platform: "telegram" }), route({ platform: "slack" }),
    ];
    routes.forEach((destination, index) => admitLane(store, `lane-${index}`, destination));
    expect(store.lanes()).toHaveLength(routes.length);
    routes.forEach((destination, index) => expect(store.laneForRoute(destination)?.id).toBe(`lane-${index}`));
    store.receive(inbound("followup"), null);
    expect(() => store.createLane(lane("new-id", route(), { cwd: "/another-repo" }), "followup")).toThrow();
    expect(store.input("followup")?.target).toBeNull();
    expect(() => store.createLane(lane("lane-0", route({ threadId: "other" })), "source-lane-5")).toThrow("ID conflict");
    expect(() => store.receive(inbound("wrong-route", route({ accountId: "other" })), "lane-0")).toThrow("route mismatch");
    expect(store.input("wrong-route")).toBeNull();
  });

  test("identical native IDs on different platforms preserve immutable inputs reports and approval owners", () => {
    const { store, path } = fixture();
    for (const platform of ["discord", "telegram", "slack"] as const) {
      const destination = route({ platform });
      const id = `${platform}:same-message-id`;
      const input = { ...inbound(id, destination), messageId: "100" };
      store.receive(input, null);
      const owned = store.createLane(lane(platform, destination), id);
      expect(store.submit(id, "same-native-prompt-id", 0)).toBe(true);
      store.putApproval({ ...approval(`${platform}:card`, owned.id), route: destination });
      store.settle(id, "done", { id: `${id}:answer`, text: `${platform} answer` });
      expect(() => store.receive({ ...input, route: route({ platform: platform === "discord" ? "telegram" : "discord" }) }, "main")).toThrow("identity conflict");
    }
    store.close();
    const reopened = open(path);
    expect(reopened.lanes().map(value => value.route.platform)).toEqual(["discord", "telegram", "slack"]);
    expect(reopened.outputs()).toEqual([]);
    expect(reopened.inputs("main").map(value => [value.route.platform, value.id])).toEqual([
      ["discord", "report:discord:same-message-id"], ["telegram", "report:telegram:same-message-id"], ["slack", "report:slack:same-message-id"],
    ]);
    expect(reopened.input("report:telegram:same-message-id")?.text).toContain("telegram answer");
    expect(reopened.approvals().map(value => [value.route.platform, value.target])).toEqual([
      ["discord", "discord"], ["telegram", "telegram"], ["slack", "slack"],
    ]);
    expect(() => reopened.putApproval({ ...reopened.approval("telegram:card")!, route: route({ platform: "slack" }) })).toThrow("identity conflict");
  });

  test("opaque platform resources replay exactly and never inherit Discord signed-URL refresh rules", () => {
    const { store } = fixture();
    for (const platform of ["telegram", "slack"] as const) {
      const input = {
        ...inbound(`${platform}:opaque`, route({ platform })),
        attachments: [{ id: "file", name: "file", url: `${platform}-file:resource`, size: 1 }],
      };
      expect(store.receive(input, "main")).toBe(true);
      expect(store.receive(input, "main")).toBe(false);
      expect(() => store.receive({ ...input, attachments: [{ ...input.attachments[0]!, url: `${platform}-file:other` }] }, "main")).toThrow("identity conflict");
      const cdn = {
        ...inbound(`${platform}:cdn`, route({ platform })),
        attachments: [{ id: "file", name: "file", url: "https://cdn.discordapp.com/attachments/a?ex=1&hm=old", size: 1 }],
      };
      store.receive(cdn, "main");
      expect(() => store.receive({ ...cdn, attachments: [{ ...cdn.attachments[0]!, url: cdn.attachments[0]!.url.replace("hm=old", "hm=new") }] }, "main")).toThrow("identity conflict");
    }
  });

  test("only matching pending inputs can transfer from unassigned/main into a lane", () => {
    const { store } = fixture();
    admitLane(store);
    store.receive(inbound("unassigned"), null);
    store.bindInput("unassigned", "lane");
    store.bindInput("unassigned", "lane");
    expect(store.input("unassigned")?.target).toBe("lane");
    expect(store.submit("unassigned", "native-1", 0)).toBe(true);
    expect(() => store.bindInput("unassigned", "main")).toThrow("Cannot retarget submitted");
    store.receive(inbound("already-main"), "main");
    store.submit("already-main", "main-native", 0);
    expect(() => store.createLane(lane("candidate"), "already-main")).toThrow("not available");
    expect(store.input("already-main")?.target).toBe("main");
    store.receive(inbound("foreign", route({ threadId: "foreign" })), null);
    expect(() => store.bindInput("foreign", "lane")).toThrow("route mismatch");
    expect(() => store.createLane(lane("candidate"), "missing")).toThrow("Unknown input");
  });

  test("closed/cancelled lanes require explicit reopen and source replay never resets them", () => {
    const { store } = fixture();
    admitLane(store);
    for (const workState of ["paused", "completed", "cancelled"] as const) {
      store.updateLane("lane", 0, { workState, runtimeState: "idle", result: "preserve" });
      expect(store.createLane(lane("candidate"), "source-lane").workState).toBe(workState);
      store.receive(inbound(`followup-${workState}`), null);
      expect(() => store.createLane(lane("candidate"), `followup-${workState}`)).toThrow("explicit reopen");
      expect(store.input(`followup-${workState}`)?.target).toBeNull();
    }
    store.updateLane("lane", 0, { workState: "open" });
    const reopened = store.createLane(lane("candidate"), "followup-cancelled");
    expect(reopened.id).toBe("lane");
    expect(reopened.result).toBe("preserve");
    expect(reopened.runtimeState).toBe("idle");
  });

  test("generation fencing preserves workspace/session and work intent independently of runtime", () => {
    const { store } = fixture();
    const initial = admitLane(store);
    store.updateLane("lane", 0, { workState: "paused", runtimeState: "running", pid: 123, sessionId: "native-session" });
    const next = store.nextGeneration("lane");
    expect(next).toMatchObject({
      generation: 1, runtimeState: "starting", pid: null, workState: "paused",
      cwd: initial.cwd, sessionFile: initial.sessionFile, sessionId: "native-session",
    });
    expect(store.updateLane("lane", 0, { pid: 999, workState: "open" })).toBe(false);
    expect(store.submit("source-lane", "stale", 0)).toBe(false);
    expect(store.submit("source-lane", "held", 1)).toBe(false);
    expect(store.updateLane("lane", 1, { workState: "open", runtimeState: "idle" })).toBe(true);
    expect(store.submit("source-lane", "current", 1)).toBe(true);
    expect(store.submit("source-lane", "duplicate", 1)).toBe(false);
    expect(store.input("source-lane")?.requestId).toBe("current");
    expect(store.updateLane("lane", 1, { cwd: "/injected" } as unknown as Parameters<Store["updateLane"]>[2])).toBe(true);
    expect(store.lane("lane")?.cwd).toBe(initial.cwd);
  });

  test("intake exposure includes unresolved submissions and uncertainty but excludes terminal inputs", () => {
    const { store } = fixture();
    for (const id of ["pending", "submitted", "uncertain", "done", "cancelled"]) store.receive(inbound(id), "main");
    store.submit("submitted", "native-submitted", 1);
    store.submit("uncertain", "native-uncertain", 1);
    store.settle("uncertain", "uncertain");
    store.settle("done", "done");
    store.settle("cancelled", "cancelled");
    expect(store.inputs("main").map(input => [input.id, input.state])).toEqual([
      ["pending", "pending"], ["submitted", "submitted"], ["uncertain", "uncertain"],
    ]);
    expect(store.submit("uncertain", "must-not-repeat", 2)).toBe(false);
    expect(store.settle("uncertain", "done")).toBe(true);
    expect(store.inputs("missing")).toEqual([]);
  });

  test("settlement and immutable output admission commit or roll back together", () => {
    const { store, path } = fixture();
    store.receive(inbound("request"), "main");
    store.submit("request", "native", 0);
    store.queueOutput({ id: "occupied", sourceId: "another", route: route(), text: "another output" });
    expect(() => store.settle("request", "done", { id: "occupied", text: "answer" })).toThrow("identity conflict");
    expect(store.input("request")?.state).toBe("submitted");
    expect(store.settle("request", "done", { id: "request:answer", text: "answer" })).toBe(true);
    expect(store.settle("request", "done", { id: "extra", text: "duplicate" })).toBe(false);
    expect(store.settle("request", "cancelled")).toBe(false);
    expect(store.outputs().map(output => output.id)).toEqual(["occupied", "request:answer"]);
    store.close();
    const reopened = open(path);
    expect(reopened.input("request")?.state).toBe("done");
    expect(reopened.outputs().filter(output => output.sourceId === "request")).toHaveLength(1);
    expect(reopened.queueOutput({ id: "request:answer", sourceId: "request", route: route(), text: "answer" })).toBe(false);
    expect(() => reopened.queueOutput({ id: "request:answer", sourceId: "request", route: route(), text: "changed" })).toThrow();
  });

  test("linked output identity survives reopen and retry and rejects a replacement reply target", () => {
    const { store, path } = fixture();
    const source = { ...inbound("reply-source"), messageId: "101" };
    store.receive(source, "main", { [`user-source:${source.id}`]: "true" });
    store.settle(source.id, "done", { id: "reply-output", text: "answer" });
    expect(store.claimOutput("reply-output")).toBe(true);
    store.finishOutput("reply-output", "uncertain");
    store.close();
    const recovered = open(path);
    recovered.finishOutput("reply-output", "pending");
    expect(recovered.outputs()[0]?.replyTo).toEqual({ route: source.route, messageId: "101" });
    const retry = { id: "reply-output", sourceId: source.id, route: source.route, text: "answer" };
    expect(recovered.queueOutput(retry)).toBe(false);
    expect(recovered.queueOutput({ ...retry, replyTo: { route: source.route, messageId: "101" } })).toBe(false);
    expect(() => recovered.queueOutput({ ...retry, replyTo: { route: source.route, messageId: "102" } })).toThrow("identity conflict");
    expect(() => recovered.queueOutput({ ...retry, replyTo: { route: route({ channelId: "other" }), messageId: "101" } })).toThrow("identity conflict");
    expect(() => recovered.queueOutput({ ...retry, id: "forged-new", replyTo: { route: source.route, messageId: "102" } })).toThrow("reply differs from its source");
  });

  test.each(["interaction", "invocation", "unlinked-synthetic"] as const)("outputs do not turn %s identity into a source message", kind => {
    const { store } = fixture();
    const source: Inbound = {
      ...inbound("not-a-message", kind === "invocation" ? route({ platform: "slack" }) : route()),
      messageId: kind === "unlinked-synthetic" ? "copied-message" : null,
      ...(kind === "interaction" ? { interactionId: "201" } : {}),
      ...(kind === "invocation" ? { invocationId: createHash("sha256").update("slack-invocation").digest("hex") } : {}),
      reply: { messageId: "999", authorId: "owner", text: "untrusted quote" },
    };
    store.receive(source, "main", kind === "unlinked-synthetic" ? {} : { [`user-source:${source.id}`]: "true" });
    store.settle(source.id, "done", { id: "unlinked-answer", text: "answer" });
    expect(store.outputs()[0]?.replyTo).toBeUndefined();
  });

  test("logical Discord DM topics retain a reply to the same physical owner conversation", () => {
    const { store } = fixture();
    const destination = route({ guildId: null, channelId: "owner-dm", threadId: null, topicId: "work-topic" });
    const source = { ...inbound("dm-source", destination), messageId: "101" };
    store.receive(source, "main", { [`user-source:${source.id}`]: "true" });
    store.settle(source.id, "done", { id: "dm-answer", text: "answer" });
    expect(store.output("dm-answer")?.replyTo).toEqual({
      route: route({ guildId: null, channelId: "owner-dm", threadId: null }), messageId: "101",
    });
    expect(store.output("dm-answer")?.route).toEqual(destination);
  });

  test.each([false, true])("source-linked reports only reply when delivered to the original physical conversation (new thread: %s)", newThread => {
    const { store, path } = fixture();
    const source = { ...inbound("original", route({ threadId: null })), messageId: "101" };
    store.receive(source, "main", { [`user-source:${source.id}`]: "true" });
    const handoff = { ...source, id: `handoff:${source.id}:lane`, route: route({ threadId: "selected" }) };
    store.receive(handoff, null, { [`handoff-source:${handoff.id}`]: source.id });
    const managed = store.createLane(lane("report-lane", handoff.route), handoff.id);
    if (newThread) store.setMeta(`head-delivery:${source.id}`, JSON.stringify({
      source: source.route, destination: managed.route, laneId: managed.id,
    }));
    store.submit(handoff.id, "lane-native", 0);
    store.settle(handoff.id, "done", { id: "lane-result", text: "Completed lane observation" });
    store.close();
    const recovered = open(path);
    const report = recovered.input(`report:${handoff.id}`)!;
    expect(report.messageId).toBe("101"); // Copied identity must not authorize a cross-channel reply.
    recovered.settle(report.id, "done", { id: "report-answer", text: "HEAD synthesis" });
    expect(recovered.output("report-answer")?.replyTo).toEqual(newThread ? undefined : { route: source.route, messageId: "101" });
    expect(recovered.output("report-answer")?.route).toEqual(newThread ? managed.route : source.route);
    expect(recovered.getMeta(`lane-recovery-target:${report.id}`)).toBeNull();
  });

  test("recovery from a topic edit keeps its verified destination and the edited owner receipt", () => {
    const { store } = fixture();
    const source = inbound("dm-original", route({ guildId: null, channelId: "owner-dm", threadId: null }));
    const destination = { ...source.route, topicId: "selected-topic" };
    store.receive(source, "main", { [`user-source:${source.id}`]: "true" });
    const handoff = { ...source, id: `handoff:${source.id}:lane`, route: destination };
    const kickoffId = `${source.id}:kickoff`;
    store.receive(handoff, null, { [`handoff-source:${handoff.id}`]: source.id, [`kickoff-output:${handoff.id}`]: kickoffId });
    const selected = store.createLane(lane("selected-lane", destination), handoff.id);
    store.queueOutput({ id: kickoffId, sourceId: handoff.id, route: destination, text: "Kickoff" });
    store.claimOutput(kickoffId);
    store.finishOutput(kickoffId, "sent", "confirmed-kickoff");
    store.settle(source.id, "done");
    const edit = { ...source, id: "dm-edit", text: "Updated request" };
    store.receive(edit, null, { [`user-source:${edit.id}`]: "true", [`topic-owner:${edit.id}`]: selected.id,
      [`topic-revision:${edit.id}`]: source.id });
    const revised = { ...edit, id: `handoff:${edit.id}:${selected.id}`, route: destination };
    store.receive(revised, selected.id, { [`handoff-source:${revised.id}`]: edit.id });
    store.settle(edit.id, "done");
    store.submit(revised.id, "revised-native-run", 0);

    store.settle(revised.id, "uncertain", { id: "held-revised-answer", text: "Failure", laneFailure: "recover" });

    const reportId = `report:${revised.id}`;
    expect(store.outputs()).toEqual([]);
    expect(store.input(reportId)).toMatchObject({ state: "pending", target: "main", route: destination });
    expect(store.ownerSource(reportId)?.id).toBe(edit.id);
    expect(store.getMeta(`lane-recovery-target:${reportId}`)).toBe(selected.id);
    expect(store.getMeta(`lane-recovery-input:${reportId}`)).toBe(revised.id);
    expect(store.getMeta(`lane-recovery-state:${reportId}`)).toBe("uncertain");
    store.settle(reportId, "done", { id: "revised-head-answer", text: "HEAD recovery update" });
    expect(store.output("revised-head-answer")).toMatchObject({
      sourceId: reportId, route: destination, replyTo: { route: source.route, messageId: source.messageId },
    });
  });

  function recoveryHandoff(store: Store) {
    const original = inbound("recovery-owner", route({ threadId: null }));
    store.receive(original, "main", { [`user-source:${original.id}`]: "true" });
    const selected = lane("recovery-lane");
    const opening = inbound("recovery-lane-opening", selected.route);
    store.receive(opening, null);
    store.createLane(selected, opening.id);
    const handoff = { ...original, id: `handoff:${original.id}:${selected.id}`, route: selected.route };
    store.receive(handoff, selected.id, {
      [`handoff-source:${handoff.id}`]: original.id, [`handoff-reply:${handoff.id}`]: routeKey(selected.route),
    });
    store.submit(handoff.id, "native-run", selected.generation);
    return { original, selected, handoff, reportId: `report:${handoff.id}` };
  }

  test.each((["pending", "submitted", "done"] as const).flatMap(reportState =>
    [true, false].map(verifiedOwner => ({ reportState, verifiedOwner }))))(
    "late quota suppresses undelivered recovery output and produces one pinned notice ($reportState, verified owner: $verifiedOwner)",
    ({ reportState, verifiedOwner }) => {
      const { store, path } = fixture();
      const source = inbound("quota-source", route({ threadId: null }));
      const destination = route({ threadId: "selected" });
      store.receive(source, "main", verifiedOwner ? { [`user-source:${source.id}`]: "true" } : {});
      const handoff = { ...source, id: `handoff:${source.id}:lane`, route: destination };
      store.receive(handoff, null, { [`handoff-source:${handoff.id}`]: source.id });
      const selected = store.createLane(lane("quota-lane", destination), handoff.id);
      store.setMeta(`head-delivery:${source.id}`, JSON.stringify({ source: source.route, destination, laneId: selected.id }));
      store.submit(handoff.id, "native-run", 0);
      store.settle(handoff.id, "uncertain", { id: "transport-interrupted", text: "Transport interrupted", laneFailure: "recover" });
      const reportId = `report:${handoff.id}`;
      expect(store.laneRecoveryScope(reportId) !== null).toBe(verifiedOwner);
      if (reportState !== "pending") expect(store.submit(reportId, "head-recovery-run", 0)).toBe(true);
      const reportAnswer = { id: "stale-head-answer", text: "HEAD recovery update" };
      if (reportState === "done") store.settle(reportId, "done", reportAnswer);

      expect(store.settle(handoff.id, "uncertain", { id: "quota-notice", text: "Select another model", laneFailure: "quota" })).toBe(true);
      store.close();

      const reopened = open(path);
      expect(reopened.input(handoff.id)?.state).toBe("uncertain");
      expect(reopened.input(reportId)?.state).toBe(reportState === "pending" ? "cancelled" : reportState);
      if (reportState === "submitted") reopened.settle(reportId, "done", reportAnswer);
      expect(reopened.output(reportAnswer.id)?.state).toBe(reportState === "done" ? "failed" : undefined);
      expect(reopened.getMeta(`lane-quota:${handoff.id}`)).toBe("true");
      expect(reopened.getMeta(`lane-quota-hold:${selected.id}`)).toBe(handoff.id);
      expect(reopened.outputs()).toMatchObject([{ id: "quota-notice", sourceId: handoff.id, route: destination, text: "Select another model" }]);
      expect(reopened.output("quota-notice")?.replyTo).toBeUndefined();

      reopened.setMeta(`lane-quota-hold:${selected.id}`, "");
      const duplicate = { id: "duplicate-quota", text: "Must not be queued", laneFailure: "quota" } as const;
      expect(reopened.settle(handoff.id, "uncertain", duplicate)).toBe(false);
      expect(reopened.settle(handoff.id, "cancelled", duplicate)).toBe(true);
      expect(reopened.getMeta(`lane-quota-hold:${selected.id}`)).toBe("");
      expect(reopened.outputs().map(output => output.id)).toEqual(["quota-notice"]);
    },
  );

  test.each(["recover", undefined] as const)("late completion only supersedes a trusted recovery notice (%s)", laneFailure => {
    const { store } = fixture();
    const { handoff, reportId } = recoveryHandoff(store);
    store.settle(handoff.id, "uncertain", { id: "uncertain-notice", text: "Native result unconfirmed", laneFailure });
    expect(store.input(reportId)?.state).toBe("pending");

    store.settle(handoff.id, "done");

    expect(store.input(reportId)?.state).toBe(laneFailure === "recover" ? "cancelled" : "pending");
  });

  test("owner resolution prevents an already submitted recovery report from sending a stale final answer", () => {
    const { store } = fixture();
    const { selected, handoff, reportId } = recoveryHandoff(store);
    store.settle(handoff.id, "uncertain", { id: "uncertain-notice", text: "Native result unconfirmed", laneFailure: "recover" });
    expect(store.submit(reportId, "head-native-run", 0)).toBe(true);
    const control = inbound("resolve-lane");
    store.receive(control, "main");

    expect(store.resolveLaneInput(control.id, selected.id, handoff.id, { id: "resolve-ack", text: "Resolution acknowledged" })).toBe(true);
    expect(store.input(reportId)?.state).toBe("submitted"); // Do not falsify the active HEAD receipt.
    store.settle(reportId, "done", { id: "obsolete-head-answer", text: "Failure summary" });

    expect(store.outputs().map(output => output.id)).toEqual(["resolve-ack"]);
  });

  test.each(["cancelled", "uncertain"] as const)("recovery authority ends when the separate owner source becomes %s", state => {
    const { store } = fixture();
    const { original, handoff, reportId } = recoveryHandoff(store);
    store.settle(handoff.id, "cancelled", { id: "native-failure", text: "No work ran", laneFailure: "recover" });
    expect(store.laneRecoveryScope(reportId)).toMatchObject({ failed: { id: handoff.id }, original: { id: original.id } });
    expect(store.submit(reportId, "head-native-run", 0)).toBe(true);

    store.settle(original.id, state);

    expect(store.laneRecoveryScope(reportId)).toBeNull();
    expect(store.settle(reportId, "done", { id: "obsolete-head-answer", text: "Failure summary" })).toBe(true);
    expect(store.output("obsolete-head-answer")).toBeNull();
  });

  test("operator choice supersedes queued recovery authority across A to B to A and restart", () => {
    const { store, path } = fixture();
    const { original, selected, handoff, reportId } = recoveryHandoff(store);
    store.settle(original.id, "done");
    store.settle(handoff.id, "cancelled", { id: "native-failure", text: "No work ran", laneFailure: "recover" });
    expect(store.laneRecoveryScope(reportId)?.original.id).toBe(original.id);
    const model = { provider: "fixture", id: "replacement" };
    for (const [sourceId, previous, chosen] of [
      ["choose-b", selected.model, model], ["choose-a", model, selected.model],
    ] as const) {
      store.receive(inbound(sourceId, selected.route), "main", { [`user-source:${sourceId}`]: "true" });
      const requestId = `lane-model-${createHash("sha256").update(sourceId).digest("hex").slice(0, 24)}`;
      expect(store.submit(sourceId, requestId, 0)).toBe(true);
      expect(store.changeLaneModel(selected.id, selected.generation, previous, chosen, "Bound operator choice", null, null, {}, sourceId)).toBe(true);
      store.settle(sourceId, "done");
    }
    store.close();

    const reopened = open(path);
    expect(reopened.lane(selected.id)?.model).toEqual(selected.model);
    expect(reopened.input(reportId)?.state).toBe("pending");
    expect(reopened.laneRecoveryScope(reportId)).toBeNull();
  });

  test("descendant lane correction and report inherit the original parent approval route", () => {
    const { store, path } = fixture();
    const { original, selected, handoff, reportId } = recoveryHandoff(store);
    store.settle(original.id, "done");
    store.settle(handoff.id, "cancelled", { id: "native-failure", text: "No work ran", laneFailure: "recover" });
    const report = store.input(reportId);
    if (!report) throw new Error("Expected the original work-thread report");
    const correctionId = `handoff:${reportId}:${selected.id}`;
    store.receive({ ...report, id: correctionId }, selected.id, { [`handoff-source:${correctionId}`]: report.id });
    store.settle(reportId, "done");
    store.submit(correctionId, "corrective-native-run", selected.generation);
    const card = { ...approval("corrective-approval", selected.id, selected.generation), route: original.route };
    expect(() => store.putApproval({ ...card, route: selected.route }, correctionId)).toThrow("original report source");
    store.putApproval(card, correctionId);
    expect(store.resolveApproval(card.id, selected.generation, "answered")).toBe(true);
    store.settle(correctionId, "done", { id: "corrective-result", text: "Follow-up verified" });
    store.close();

    const reopened = open(path);
    const resultId = `report:${correctionId}`;
    for (const id of [reportId, correctionId, resultId])
      expect(reopened.reportApprovalSource(id)).toMatchObject({ id: original.id, route: original.route });
    expect(reopened.approval(card.id)).toMatchObject({ route: original.route, state: "answered" });
    expect(reopened.input(resultId)?.route).toEqual(selected.route);
  });

  test("old SQLite queued outputs migrate without acquiring a new reply identity on replay", () => {
    const directory = mkdtempSync(join(tmpdir(), "omp-superagent-legacy-output-"));
    directories.push(directory);
    const path = join(directory, "coordination.sqlite");
    const legacy = new Database(path);
    legacy.run(`CREATE TABLE outputs (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
      source_id TEXT NOT NULL, route TEXT NOT NULL, text TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'pending', remote_id TEXT, error TEXT
    )`);
    legacy.query("INSERT INTO outputs(id,source_id,route,text) VALUES (?,?,?,?)")
      .run("legacy-answer", "original", JSON.stringify(route()), "answer");
    legacy.close();
    const store = open(path);
    const source = { ...inbound("original"), messageId: "101" };
    store.receive(source, "main", { [`user-source:${source.id}`]: "true" });
    expect(store.outputs()).toEqual([{
      id: "legacy-answer", sourceId: source.id, route: source.route, text: "answer",
      state: "pending", remoteId: null, error: null,
    }]);
    expect(store.queueOutput({ id: "legacy-answer", sourceId: source.id, route: source.route, text: "answer" })).toBe(false);
    expect(() => store.queueOutput({
      id: "legacy-answer", sourceId: source.id, route: source.route, text: "answer",
      replyTo: { route: source.route, messageId: "101" },
    })).toThrow("identity conflict");
    store.claimOutput("legacy-answer");
    store.finishOutput("legacy-answer", "failed");
    store.finishOutput("legacy-answer", "pending");
    expect(store.output("legacy-answer")?.replyTo).toBeUndefined();
    expect(store.output("legacy-answer")?.status).toBeUndefined();
    expect(store.queueOutput({ id: "status-after-upgrade", sourceId: source.id, route: source.route, text: "⏳ ok", status: true })).toBe(true);
    store.close();
    const reopened = open(path);
    expect(reopened.output("status-after-upgrade")?.status).toBe(true);
    expect(() => reopened.queueOutput({
      id: "status-telegram",
      sourceId: "tg",
      route: route({ platform: "telegram", accountId: "bot", authorityId: "owner", guildId: null, channelId: "42", threadId: null }),
      text: "⏳ bad",
      status: true,
    })).toThrow("Status delivery requires a plain Discord or Slack message");
  });

  test("lane settlement and its full head report commit atomically without an external output", () => {
    const { store, path } = fixture();
    const selected = admitLane(store);
    const source = "source-lane";
    store.submit(source, "native-owned-request", 0);
    store.receive(inbound(`report:${source}`), "main");
    expect(() => store.settle(source, "done", { id: "lane-answer", text: "Must roll back" })).toThrow("identity conflict");
    expect(store.input(source)).toMatchObject({ target: selected.id, state: "submitted", requestId: "native-owned-request" });
    expect(store.outputs()).toEqual([]);

    const original = { ...inbound("original-head-source", route({ channelId: "request-channel", threadId: null })), receivedAt: 150 };
    store.receive(original, "main");
    store.settle("original-head-source", "done");
    const followup = inbound("explicit-handoff");
    store.receive(followup, selected.id, { [`handoff-source:${followup.id}`]: "original-head-source" });
    store.submit(followup.id, "native-followup", 0);
    const fullResult = "Full lane result beyond a summary. ".repeat(100);
    expect(store.settle(followup.id, "done", { id: "unused-external-answer", text: fullResult })).toBe(true);
    expect(store.settle(followup.id, "done", { id: "second-answer", text: "Must not replace" })).toBe(false);
    expect(store.outputs()).toEqual([]);
    const report = store.input(`report:${followup.id}`)!;
    expect(report).toMatchObject({ target: "main", state: "pending", route: original.route, messageId: original.messageId, receivedAt: original.receivedAt, attachments: [] });
    expect(store.input(original.id)).toMatchObject({ target: "main", state: "done", route: original.route });
    expect(store.input(followup.id)).toMatchObject({ target: selected.id, route: selected.route });
    expect(report.text).toContain("sourceId: original-head-source");
    expect(report.requestId).toBeNull();
    expect(report.text).toContain("native-followup");
    expect(report.text).toContain("native outcome: done");
    expect(report.text).toContain(fullResult);
    expect(report.text).toContain(selected.sessionFile);
    store.close();
    const reopened = open(path);
    expect(reopened.input(report.id)).toEqual(report);
    expect(reopened.input(followup.id)?.state).toBe("done");
    expect(reopened.outputs()).toEqual([]);
    expect(reopened.submit(report.id, "head-native-synthesis", 0)).toBe(true);
    reopened.settle(report.id, "done", { id: "head-synthesis", text: "Head-controlled result" });
    expect(reopened.outputs()).toMatchObject([{ sourceId: report.id, route: original.route, text: "Head-controlled result" }]);
  });

  test("outbox IDs deduplicate independently of source while original routes remain immutable", async () => {
    const { store } = fixture();
    store.receive(inbound("request"), "main");
    const output = { id: "answer", sourceId: "request", route: route(), text: "answer" };
    const results = await Promise.all(Array.from({ length: 8 }, () => Promise.resolve().then(() => store.queueOutput(output))));
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(store.queueOutput({ ...output, id: "status", text: "working" })).toBe(true);
    expect(() => store.queueOutput({ ...output, id: "wrong", route: route({ authorityId: "foreign" }) })).toThrow("route differs");
    expect(store.claimOutput("answer")).toBe(true);
    expect(store.claimOutput("answer")).toBe(false);
    store.finishOutput("answer", "sent", "discord-receipt");
    store.finishOutput("answer", "sent", "discord-receipt");
    expect(() => store.finishOutput("answer", "sent", "another-receipt")).toThrow("receipt conflict");
    expect(() => store.finishOutput("answer", "pending")).toThrow("Invalid output transition");
    expect(store.queueOutput(output)).toBe(false);
    expect(store.outputs().map(output => output.id)).toEqual(["status"]);
  });

  test.each(["sent", "failed", "uncertain"] as const)("only a confirmed Discord shared answer creates source-bound links (%s)", (receipt) => {
    const { store, path } = fixture();
    const destination = route({ guildId: "3", channelId: "4", threadId: "5" });
    const add = (id: string, messageId: string, overrides: Partial<Route> = {}, generation = 0) => {
      store.receive({ ...inbound(id, { ...destination, ...overrides }), messageId }, "main", {
        [`user-source:${id}`]: "true", [`steering-owner:${id}`]: "opening",
      });
      expect(store.submit(id, `native-${id}`, generation)).toBe(true);
      if (id !== "opening") store.settle(id, "done");
    };
    add("opening", "101");
    add("joined", "102");
    add("edit", "102");
    add("same-message", "101");
    add("different-topic", "103", { topicId: "other" });
    add("different-account", "104", { accountId: "other" });
    add("old-generation", "105", {}, 1);
    expect(store.settle("opening", "done", { id: "opening:answer", text: "canonical answer",
      headFollowups: ["joined", "edit", "same-message", "different-topic", "different-account", "old-generation"],
    })).toBe(true);
    store.close();

    const reopened = open(path);
    expect(reopened.outputs()).toMatchObject([{ id: "opening:answer", replyTo: { route: destination, messageId: "101" } }]);
    expect(reopened.claimOutput("opening:answer")).toBe(true);
    const remote = receipt === "sent" ? "701" : undefined;
    reopened.finishOutput("opening:answer", receipt, remote);
    reopened.finishOutput("opening:answer", receipt, remote);
    expect(reopened.outputs()).toEqual(receipt === "sent" ? [
      expect.objectContaining({ id: "opening:answer:joined:joined", sourceId: "joined", route: destination,
        replyTo: { route: destination, messageId: "102", requireExisting: true },
        text: expect.stringContaining("https://discord.com/channels/3/5/701") }),
    ] : []);
  });

  test("cancellation is terminal and does not allow delayed completion to send an answer", () => {
    const { store } = fixture();
    admitLane(store);
    store.submit("source-lane", "native", 0);
    expect(store.settle("source-lane", "cancelled", { id: "cancel-notice", text: "Cancelled" })).toBe(true);
    expect(store.settle("source-lane", "cancelled", { id: "duplicate-cancel", text: "Cancelled" })).toBe(false);
    expect(store.settle("source-lane", "done", { id: "late-answer", text: "Too late" })).toBe(false);
    store.updateLane("lane", 0, { workState: "cancelled" });
    store.receive(inbound("followup"), "lane");
    expect(store.submit("followup", "must-not-wake", 0)).toBe(false);
    expect(store.lane("lane")?.runtimeState).toBe("unloaded");
    expect(store.outputs()).toEqual([]);
    expect(store.input("report:source-lane")?.text).toContain("Cancelled");
    expect(store.input("report:source-lane")?.text).not.toContain("Too late");
  });

  test("decision ledger keeps original choices, recommendation, card and exact owner response across restart", () => {
    const { store, path } = fixture();
    const question = decisionApproval();
    store.putApproval(question);
    store.setApprovalMessage(question.id, "original-card");
    store.putApproval(question);
    expect(decisionViews(store)).toMatchObject([{ id: question.decision!.id, state: "pending",
      sessionId: "decision-session", sourceId: "owner-request", remoteId: "original-card",
      questions: [{ question: "Which storage?", recommended: 0, options: [{ label: "SQLite", description: "No new service" }, { label: "Redis" }] },
        { multi: true }] }]);
    const response = { answers: [
      { id: `${question.decision!.id}:0`, selectedOptions: [], customInput: "Use the existing database" },
      { id: `${question.decision!.id}:1`, selectedOptions: ["Unit", "Native"] },
    ] };
    expect(store.resolveApproval(question.id, 0, "answered", { response })).toBe(true);
    expect(store.resolveApproval(question.id, 0, "cancelled", { reason: "Lost race" })).toBe(false);
    expect(decisionViews(store)[0]).toMatchObject({ state: "answering", response });
    store.close();
    const reopened = open(path);
    expect(decisionViews(reopened)[0]).toMatchObject({ state: "answering", remoteId: "original-card", response });
    acknowledgeDecision(reopened, reopened.approval(question.id)!, "different-session");
    expect(decisionViews(reopened)[0]!.state).toBe("answering");
    acknowledgeDecision(reopened, reopened.approval(question.id)!, "decision-session");
    expect(decisionViews(reopened)[0]).toMatchObject({ state: "answered", response, confirmedAt: expect.any(Number) });
    expect(decisionViews(reopened)[0]!.withdrawal).toBeUndefined();
    expect(reopened.outputs()).toEqual([]);
  });

  test("decision dedupe and malformed answers roll back without changing the original native approval", () => {
    const { store } = fixture();
    const question = decisionApproval();
    store.putApproval(question);
    expect(() => store.putApproval({ ...question, id: "duplicate-decision", requestId: "new-native-id" })).toThrow("already has a native request");
    expect(store.approval("duplicate-decision")).toBeNull();
    expect(() => store.resolveApproval(question.id, 0, "answered")).toThrow("exact owner answer");
    const first = `${question.decision!.id}:0`, second = `${question.decision!.id}:1`;
    for (const response of [
      { confirmed: true },
      { answers: [{ id: first, selectedOptions: ["A"] }, { id: second, selectedOptions: [] }] },
      { answers: [{ id: first, selectedOptions: [] }, { id: second, selectedOptions: [] }] },
      { answers: [{ id: second, selectedOptions: ["Unit"] }, { id: first, selectedOptions: ["SQLite"] }] },
      { answers: [{ id: first, selectedOptions: ["SQLite", "Redis"] }, { id: second, selectedOptions: [] }] },
      { answers: [{ id: first, selectedOptions: ["SQLite"], customInput: "Conflicting" }, { id: second, selectedOptions: [] }] },
      { answers: [{ id: first, selectedOptions: ["SQLite"] }, { id: second, selectedOptions: ["Unit", "Unit"] }] },
    ]) {
      expect(() => store.resolveApproval(question.id, 0, "answered", { response })).toThrow();
      expect(store.approval(question.id)?.state).toBe("pending");
      expect(decisionViews(store)[0]!.response).toBeUndefined();
    }
    expect(decisionViews(store)).toHaveLength(1);
  });

  test("withdrawal is not approval and ordinary confirmations and unmarked asks never become decisions", () => {
    const { store } = fixture();
    store.putApproval(approval("permission", "main"));
    store.putApproval({ ...approval("ordinary-question", "main"), requestId: "ordinary-native",
      request: { method: "ask", questions: [{ id: "ordinary", question: "Question", options: [] }] } });
    expect(decisionViews(store)).toEqual([]);
    const question = { ...decisionApproval(), requestId: "decision-native" };
    store.putApproval(question);
    expect(store.resolveApproval(question.id, 0, "cancelled", { reason: "Requirement changed", sourceId: "withdraw-request" })).toBe(true);
    expect(store.resolveApproval(question.id, 0, "answered", { response: { cancelled: true } })).toBe(false);
    expect(decisionViews(store)[0]).toMatchObject({ state: "withdrawn",
      withdrawal: { reason: "Requirement changed", sourceId: "withdraw-request" } });
    expect(decisionViews(store)[0]!.response).toBeUndefined();
    expect(store.approvals().map(approval => approval.id)).toEqual(["permission", "ordinary-question"]);
  });

  test("pending approvals retain admission order and only hold the affected workers", () => {
    const { store } = fixture();
    admitLane(store);
    store.settle("source-lane", "done");
    const first = approval("z-first", "lane"), second = approval("a-second", "main");
    store.putApproval(first);
    expect(store.hasHeadSleepWork()).toBe(true);
    expect(store.hasWorkerMemoryHold("lane")).toBe(true);
    expect(store.hasWorkerMemoryHold("another-lane")).toBe(false);
    store.putApproval(second);
    expect(store.approvals().map(row => row.id)).toEqual([first.id, second.id]);
    expect(store.approvals("main").map(row => row.id)).toEqual([second.id]);
    expect(store.hasWorkerMemoryHold("another-lane")).toBe(true);
    expect(store.resolveApproval(second.id, 0, "answered")).toBe(true);
    expect(store.hasWorkerMemoryHold("another-lane")).toBe(false);
    expect(store.resolveApproval(first.id, 0, "cancelled")).toBe(true);
    expect(store.hasHeadSleepWork()).toBe(false);
    expect(store.hasWorkerMemoryHold("lane")).toBe(false);
  });

  test("approval identity survives restart and duplicate answer/cancellation resolves exactly once", async () => {
    const { store, path } = fixture();
    admitLane(store);
    const request = approval();
    store.putApproval(request);
    store.setApprovalMessage(request.id, "card");
    store.putApproval({ ...request, request: { title: "Allow action?", method: "confirm" } });
    expect(() => store.putApproval({ ...request, requestId: "another-dialog" })).toThrow("identity conflict");
    expect(() => store.putApproval({ ...request, id: "same-native-dialog" })).toThrow();
    expect(() => store.setApprovalMessage(request.id, "different-card")).toThrow("receipt conflict");
    expect(store.resolveApproval(request.id, 1, "answered")).toBe(false);
    const results = await Promise.all(["answered", "cancelled"].map(state => Promise.resolve().then(() =>
      store.resolveApproval(request.id, 0, state as "answered" | "cancelled"))));
    expect(results).toEqual([true, false]);
    store.putApproval(request);
    expect(store.approval(request.id)?.state).toBe("answered");
    expect(store.approvals()).toEqual([]);
    store.close();
    const reopened = open(path);
    expect(reopened.approval(request.id)).toMatchObject({ state: "answered", remoteId: "card", requestId: "native-dialog" });
    expect(reopened.resolveApproval(request.id, 0, "answered")).toBe(false);
  });

  test("stale/paused approvals cannot authorize work but can be explicitly cancelled", () => {
    const { store } = fixture();
    admitLane(store);
    store.putApproval(approval("stale"));
    store.nextGeneration("lane");
    expect(store.resolveApproval("stale", 0, "answered")).toBe(false);
    expect(store.resolveApproval("stale", 1, "cancelled")).toBe(false);
    expect(store.resolveApproval("stale", 0, "cancelled")).toBe(true);
    expect(store.resolveApproval("stale", 0, "cancelled")).toBe(false);
    expect(() => store.putApproval(approval("obsolete", "lane", 0))).toThrow("Stale approval");
    store.putApproval(approval("paused", "lane", 1));
    store.updateLane("lane", 1, { workState: "paused" });
    expect(store.resolveApproval("paused", 1, "answered")).toBe(false);
    expect(store.approvals("lane").map(approval => approval.id)).toEqual(["paused"]);
    expect(store.resolveApproval("paused", 1, "cancelled")).toBe(true);
    store.setApprovalMessage("paused", "late-card");
    expect(store.approval("paused")?.remoteId).toBe("late-card");
  });

  test("recovery quarantines ambiguous sends without rewriting submitted inputs or live lanes", () => {
    const { store, path } = fixture();
    admitLane(store);
    store.updateLane("lane", 0, { runtimeState: "running", pid: 456 });
    store.submit("source-lane", "native", 0);
    store.queueOutput({ id: "inflight", sourceId: "source-lane", route: route(), text: "answer" });
    store.queueOutput({ id: "pending", sourceId: "source-lane", route: route(), text: "notice" });
    store.claimOutput("inflight");
    store.close();
    const reopened = open(path);
    expect(storedOutput(path, "inflight")?.state).toBe("sending");
    expect(reopened.input("source-lane")).toMatchObject({ state: "submitted", generation: 0, requestId: "native" });
    expect(reopened.lane("lane")).toMatchObject({ runtimeState: "running", pid: 456, workState: "open" });
    reopened.recoverDeliveries();
    reopened.recoverDeliveries();
    expect(storedOutput(path, "inflight")?.state).toBe("uncertain");
    expect(reopened.claimOutput("inflight")).toBe(false);
    expect(reopened.outputs().map(output => output.id)).toEqual(["pending"]);
    reopened.finishOutput("inflight", "sent", "reconciled-receipt");
    expect(storedOutput(path, "inflight")).toEqual({ state: "sent", remote_id: "reconciled-receipt" });
    expect(reopened.input("source-lane")?.state).toBe("submitted");
  });

  test("pre-spool base64 result rows are recoverable but can never be newly admitted or retried", () => {
    const { store, path } = fixture();
    const sourceId = "discord:2:1001:original";
    const id = `result-attachment:${sourceId}`;
    const destination = route();
    const resultAttachment = {
      sourceId, inputId: sourceId, requestId: "native-result", generation: 0,
      sessionId: "native-session", sessionFile: "/private/session.jsonl", toolCallId: "native-tool",
      payload: { name: "result.bin", data: "AEJDCg==" },
    };
    expect(() => store.queueOutput({ id, sourceId, route: destination, text: "", resultAttachment }))
      .toThrow("requires a native snapshot receipt");
    store.close();
    const legacyDb = new Database(path);
    try {
      legacyDb.query("INSERT INTO outputs (id, source_id, route, physical_route, text, result_attachment) VALUES (?, ?, ?, ?, '', ?)")
        .run(id, sourceId, JSON.stringify(destination), physicalRouteKey(destination), JSON.stringify(resultAttachment));
    } finally { legacyDb.close(); }
    const reopened = open(path);
    expect(reopened.outputs()).toMatchObject([{ id, state: "pending", resultAttachment }]);
    expect(reopened.claimOutput(id)).toBe(true);
    reopened.recoverDeliveries();
    expect(reopened.output(id)).toMatchObject({ state: "uncertain", resultAttachment });
    expect(() => reopened.finishOutput(id, "pending")).toThrow("never retried");
    expect(reopened.claimOutput(id)).toBe(false);
  });

  test("a known failed/uncertain send retries only after an explicit transition", () => {
    const { store } = fixture();
    store.queueOutput({ id: "answer", sourceId: "notice", route: route(), text: "answer" });
    store.claimOutput("answer");
    store.finishOutput("answer", "failed", undefined, "HTTP rejected");
    expect(store.outputs()).toEqual([]);
    expect(store.claimOutput("answer")).toBe(false);
    store.finishOutput("answer", "pending");
    expect(store.outputs()[0]).toMatchObject({ state: "pending", remoteId: null, error: null });
    store.claimOutput("answer");
    store.finishOutput("answer", "uncertain", undefined, "Connection lost after write");
    expect(store.outputs()).toEqual([]);
    store.finishOutput("answer", "pending");
    expect(store.claimOutput("answer")).toBe(true);
  });

  test.each(["original path", "symlink alias"] as const)("a second writer using the %s is rejected until close", kind => {
    const { store, path, directory } = fixture();
    const secondPath = kind === "symlink alias" ? join(directory, "alias.sqlite") : path;
    if (kind === "symlink alias") symlinkSync(path, secondPath);
    expect(() => open(secondPath)).toThrow();
    store.close();
    store.close();
    const next = open(secondPath);
    expect(next.receive(inbound("after-close"), null)).toBe(true);
  });

  test("OS releases the writer lock after abrupt owner death without deleting a sidecar", async () => {
    const { store, path } = fixture();
    store.close();
    const module = new URL("../src/storage/store.ts", import.meta.url).href;
    const child = Bun.spawn([process.execPath, "--eval", `
      import { Store } from ${JSON.stringify(module)};
      const store = new Store(${JSON.stringify(path)});
      store.setMeta("crash-owner", "durable");
      const parentClosed = Promise.withResolvers();
      process.stdin.once("end", () => parentClosed.resolve());
      process.stdin.resume();
      console.log("locked");
      await parentClosed.promise;
      // Keep both SQLite ownership handles strongly reachable until parent EOF.
      store.close();
    `], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    try {
      const reader = child.stdout.getReader();
      const first = await reader.read();
      expect(new TextDecoder().decode(first.value)).toContain("locked");
      reader.releaseLock();
      expect(child.exitCode).toBeNull();
      expect(() => open(path)).toThrow();
      expect(child.exitCode).toBeNull();
      child.stdin.write("still-held\n");
      child.stdin.flush();
    } finally {
      child.kill("SIGKILL");
      await child.exited;
    }
    expect(open(path).getMeta("crash-owner")).toBe("durable");
  }, 10_000);

  test("outputs(physicalRoute) queries only matching pending outputs and migrates legacy rows", () => {
    const { store, path } = fixture();
    const routeA = route({ channelId: "4", threadId: "10", topicId: "topic-a" });
    const routeATopicB = route({ channelId: "4", threadId: "10", topicId: "topic-b" });
    const routeC = route({ channelId: "5", threadId: null });
    store.receive(inbound("a1", routeA), "main");
    store.receive(inbound("a2", routeATopicB), "main");
    store.receive(inbound("c1", routeC), "main");
    store.settle("a1", "done", { id: "out-a1", text: "A1" });
    store.settle("a2", "done", { id: "out-a2", text: "A2" });
    store.settle("c1", "done", { id: "out-c1", text: "C1" });

    expect(store.outputs(physicalRouteKey(routeA)).map(o => o.id)).toEqual(["out-a1", "out-a2"]);
    expect(store.outputs(physicalRouteKey(routeC)).map(o => o.id)).toEqual(["out-c1"]);
    store.close();

    // Simulate a legacy DB row lacking physical_route before reopen.
    const raw = new Database(path, { strict: true });
    raw.run("UPDATE outputs SET physical_route = NULL");
    raw.close();

    const reopened = open(path);
    expect(reopened.outputs(physicalRouteKey(routeA)).map(o => o.id)).toEqual(["out-a1", "out-a2"]);
    expect(reopened.outputs(physicalRouteKey(routeC)).map(o => o.id)).toEqual(["out-c1"]);
  });

  test("a future Slack joined retry keeps all outbox work visible but fences its sequence and physical route", () => {
    const { store, path } = fixture();
    const destination = route({ platform: "slack", threadId: "1750000000.000001" });
    const logicalSibling = { ...destination, topicId: "other-topic" };
    const physicalSibling = { ...destination, threadId: "1750000000.000002" };
    const source = { ...inbound("joined", destination), messageId: "1750000000.010000" };
    store.receive(source, "main", { [`user-source:${source.id}`]: "true" });
    store.queueOutput({ id: "before", sourceId: source.id, route: destination, text: "Earlier notice" });
    store.queueOutput({ id: "joined-link", sourceId: source.id, route: destination, text: "",
      replyTo: { route: destination, messageId: source.messageId, requireExisting: true, joinedAnswerId: "1750000000.020000" } });
    store.queueOutput({ id: "same-route", sourceId: "another-topic", route: logicalSibling, text: "Later notice" });
    store.queueOutput({ id: "different-route", sourceId: "another-thread", route: physicalSibling, text: "Independent notice" });
    store.queueOutput({ id: "joined-link-later", sourceId: source.id, route: destination, text: "",
      replyTo: { route: destination, messageId: source.messageId, requireExisting: true, joinedAnswerId: "1750000000.030000" } });
    store.queueOutput({ id: "after-both", sourceId: source.id, route: destination, text: "Last notice" });
    const start = 1_750_000_001_000;
    const clock = spyOn(Date, "now").mockReturnValue(start);
    try {
      expect(store.claimOutput("joined-link")).toBe(true);
      expect(store.claimOutput("joined-link-later")).toBe(true);
      expect(store.deferSlackJoinedOutput("joined-link", 5000)).toBe(true);
      expect(store.deferSlackJoinedOutput("joined-link-later", 8000)).toBe(true);
      store.close();
      const reopened = open(path);
      const routeId = physicalRouteKey(destination);
      expect(reopened.outputs().map(output => output.id))
        .toEqual(["before", "joined-link", "same-route", "different-route", "joined-link-later", "after-both"]);
      expect(reopened.deliverableOutputs().map(output => output.id)).toEqual(["before", "different-route"]);
      expect(reopened.deliverableOutputs(routeId).map(output => output.id)).toEqual(["before"]);
      expect(reopened.claimOutput("joined-link")).toBe(false);
      expect(reopened.claimOutput("same-route")).toBe(false);
      expect(reopened.claimOutput("different-route")).toBe(true);
      clock.mockReturnValue(start + 5000);
      expect(reopened.deliverableOutputs(routeId).map(output => output.id)).toEqual(["before", "joined-link", "same-route"]);
      expect(reopened.claimOutput("joined-link")).toBe(true);
      expect(reopened.claimOutput("after-both")).toBe(false);
      clock.mockReturnValue(start + 8000);
      expect(reopened.deliverableOutputs(routeId).map(output => output.id)).toEqual(["before", "same-route", "joined-link-later", "after-both"]);
    } finally { clock.mockRestore(); }
  });

  function queuedSlackJoinedNotice(store: Store) {
    const destination = route({ platform: "slack", accountId: "TTEAM:UBOT", authorityId: "UOWNER",
      guildId: "TTEAM", channelId: "CWORK", threadId: "1750000000.000001" });
    const source = { ...inbound("joined-source", destination), messageId: "1750000000.010000" };
    store.receive(source, "main", { [`user-source:${source.id}`]: "true" });
    const id = "joined-after-answer";
    store.queueOutput({ id: "earlier", sourceId: source.id, route: destination, text: "Earlier output" });
    store.queueOutput({ id, sourceId: source.id, route: destination, text: "",
      replyTo: { route: destination, messageId: source.messageId, requireExisting: true, joinedAnswerId: "1750000000.020000" } });
    store.queueOutput({ id: "same-route", sourceId: "logical-sibling", route: { ...destination, topicId: "logical" }, text: "Later output" });
    store.queueOutput({ id: "other-route", sourceId: "physical-sibling", route: { ...destination, threadId: null }, text: "Independent output" });
    return id;
  }

  const preflightRejection = { ok: false, certainty: "rejected", error: "Preflight rate limited", retryAfterMs: 5000 };
  const terminalRejection = { ok: false, certainty: "rejected", error: "Slack rejected the joined notice" };
  const postedJoinedNotice = { ok: true, value: "1750000006.090000" };

  test.each(["first startup attempt", "restart after accounted rejection", "live IPC loss", "elapsed delay", "exhausted retry limit"] as const)(
    "only a new exact preflight rejection reopens a Slack joined attempt and its original route order (%s)", outcome => {
      const { store, path, directory } = fixture();
      const id = queuedSlackJoinedNotice(store);
      const gateway = new GatewayStore(directory);
      const start = 1_750_000_001_000;
      const clock = spyOn(Date, "now").mockReturnValue(start);
      try {
        const priorRetries = outcome === "first startup attempt" ? 0 : outcome === "exhausted retry limit" ? 2 : 1;
        for (let index = 0; index < priorRetries; index++) {
          expect(store.claimOutput(id)).toBe(true);
          gateway.beginEffect(`prior-${index}`, "send", [store.output(id)]);
          gateway.finishEffect(`prior-${index}`, preflightRejection);
          expect(store.deferSlackJoinedOutput(id, 5000)).toBe(true);
          clock.mockReturnValue(start + (index + 1) * 5000);
        }
        expect(store.claimOutput(id)).toBe(true);
        gateway.beginEffect("current", "send", [store.output(id)]);
        gateway.finishEffect("current", preflightRejection);
        const rejectedAt = start + priorRetries * 5000 + 500;
        gateway.setMeta("gateway:slack-joined-rejected-at:current", String(rejectedAt));
        clock.mockReturnValue(rejectedAt + (outcome === "elapsed delay" ? 8000 : 2000));
        if (outcome !== "live IPC loss") store.close();
        const recovered = outcome === "live IPC loss" ? store : open(path);
        if (outcome === "live IPC loss") expect(recovered.reconcileSlackJoinedOutput(id)).toBe(true);
        else recovered.recoverDeliveries();
        recovered.recoverDeliveries();
        const exhausted = outcome === "exhausted retry limit";
        expect(recovered.output(id)).toMatchObject({ state: exhausted ? "failed" : "pending", remoteId: null });
        expect(recovered.deliverableOutputs().map(output => output.id)).toEqual(exhausted
          ? ["earlier", "same-route", "other-route"] : outcome === "elapsed delay"
            ? ["earlier", id, "same-route", "other-route"] : ["earlier", "other-route"]);
        if (!exhausted) {
          if (outcome !== "elapsed delay") expect(recovered.claimOutput("same-route")).toBe(false);
          clock.mockReturnValue(rejectedAt + 5000);
          expect(recovered.deliverableOutputs().map(output => output.id)).toEqual(["earlier", id, "same-route", "other-route"]);
        }
      } finally {
        clock.mockRestore();
        gateway.close();
      }
    });

  test.each([
    ["startup", 0, "posted"], ["live IPC loss", 0, "posted"],
    ["startup", 1, "posted"], ["live IPC loss", 1, "posted"],
    ["startup", 0, "rejected without a retry hint"], ["live IPC loss", 1, "rejected without a retry hint"],
    ["startup", 0, "retry delay out of range"], ["live IPC loss", 1, "retry deadline out of range"],
  ] as const)(
    "Slack joined recovery settles a %s receipt after %i retries when %s", (recovery, retries, outcome) => {
      const { store, path, directory } = fixture();
      const id = queuedSlackJoinedNotice(store);
      const gateway = new GatewayStore(directory);
      const start = 1_750_000_001_000;
      const clock = spyOn(Date, "now").mockReturnValue(start);
      try {
        if (retries === 1) {
          expect(store.claimOutput(id)).toBe(true);
          gateway.beginEffect("preflight", "send", [store.output(id)]);
          gateway.finishEffect("preflight", preflightRejection);
          gateway.setMeta("gateway:slack-joined-rejected-at:preflight", String(start));
          expect(store.deferSlackJoinedOutput(id, 5000)).toBe(true);
          expect(store.claimOutput("same-route")).toBe(false);
          clock.mockReturnValue(start + 5000);
        }
        expect(store.claimOutput(id)).toBe(true);
        gateway.beginEffect("current", "send", [store.output(id)]);
        if (outcome === "retry deadline out of range") gateway.setMeta("gateway:slack-joined-rejected-at:current", String(start + 5000));
        const result = outcome === "retry delay out of range" ? { ...terminalRejection, retryAfterMs: 9007199254741000 }
          : outcome === "retry deadline out of range" ? { ...terminalRejection, retryAfterMs: 9007199254740000 }
          : outcome === "posted" ? postedJoinedNotice : terminalRejection;
        gateway.finishEffect("current", result);
        if (recovery === "startup") store.close();
        const recovered = recovery === "startup" ? open(path) : store;
        if (recovery === "startup") recovered.recoverDeliveries();
        else expect(recovered.reconcileSlackJoinedOutput(id)).toBe(true);
        expect(recovered.reconcileSlackJoinedOutput(id)).toBe(false);
        recovered.recoverDeliveries();
        expect(recovered.output(id)).toMatchObject(outcome === "posted"
          ? { state: "sent", remoteId: postedJoinedNotice.value, error: null }
          : { state: "failed", remoteId: null });
        expect(recovered.claimOutput(id)).toBe(false);
        expect(recovered.deliverableOutputs().map(output => output.id)).toEqual(["earlier", "same-route", "other-route"]);
      } finally {
        clock.mockRestore();
        gateway.close();
      }
    });

  test.each(["previous retry only", "current attempt unfinished", "current post uncertain", "changed physical route",
    "competing current attempt", "no durable completion clock", "mismatched prior arguments", "non-preflight prior rejection",
    "reused answer timestamp", "non-message receipt", "contradictory success"] as const)(
    "Slack joined recovery neither settles nor retries without exact current and prior proof (%s)", outcome => {
      const { store, path, directory } = fixture();
      const id = queuedSlackJoinedNotice(store);
      const gateway = new GatewayStore(directory);
      const start = 1_750_000_001_000;
      const clock = spyOn(Date, "now").mockReturnValue(start);
      try {
        expect(store.claimOutput(id)).toBe(true);
        const prior = store.output(id);
        if (!prior) throw new Error("Missing previously claimed Slack joined notice");
        gateway.beginEffect("already-accounted", "send", [outcome === "mismatched prior arguments"
          ? { ...prior, route: { ...prior.route, channelId: "COTHER" } } : prior]);
        gateway.finishEffect("already-accounted", outcome === "non-preflight prior rejection" ? terminalRejection : preflightRejection);
        gateway.setMeta("gateway:slack-joined-rejected-at:already-accounted", String(start));
        expect(store.deferSlackJoinedOutput(id, 5000)).toBe(true);
        clock.mockReturnValue(start + 5000);
        expect(store.claimOutput(id)).toBe(true);
        const claimed = store.output(id);
        if (!claimed) throw new Error("Missing claimed Slack joined notice");
        if (outcome !== "previous retry only") {
          gateway.beginEffect("current", "send", [outcome === "changed physical route"
            ? { ...claimed, route: { ...claimed.route, channelId: "COTHER" } } : claimed]);
          if (outcome === "competing current attempt") gateway.beginEffect("competing", "send", [claimed]);
          if (outcome !== "current attempt unfinished") {
            const result = outcome === "no durable completion clock" ? preflightRejection
              : outcome === "current post uncertain" ? { ...preflightRejection, certainty: "uncertain" }
              : outcome === "reused answer timestamp" ? { ok: true, value: claimed.replyTo?.joinedAnswerId }
              : outcome === "non-message receipt" ? { ok: true, value: "file:F1234" }
              : outcome === "contradictory success" ? { ...postedJoinedNotice, certainty: "uncertain" }
              : postedJoinedNotice;
            gateway.finishEffect("current", result);
          }
        }
        expect(store.reconcileSlackJoinedOutput(id)).toBe(false);
        store.close();
        const reopened = open(path);
        reopened.recoverDeliveries();
        if (outcome === "current attempt unfinished") {
          gateway.finishEffect("current", postedJoinedNotice);
          expect(reopened.reconcileSlackJoinedOutput(id)).toBe(false);
          reopened.recoverDeliveries();
        }
        expect(reopened.output(id)).toMatchObject({ state: "uncertain", remoteId: null });
        expect(reopened.claimOutput(id)).toBe(false);
        expect(reopened.deliverableOutputs().map(output => output.id)).toEqual(["earlier", "same-route", "other-route"]);
      } finally {
        clock.mockRestore();
        gateway.close();
      }
    });
});
