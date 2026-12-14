import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { AgySession, AgyUncertainError, type AgyEvent, type AgyOpenOptions, type AgyPermission } from "../src/engines/agy";

const fixture = fileURLToPath(new URL("./fixtures/agy-acp-peer.ts", import.meta.url));
const sessions: AgySession[] = [];
const directories: string[] = [];
async function open(options: Partial<AgyOpenOptions> = {}, recovery = "resume") {
  const cwd = await mkdtemp(join(tmpdir(), "omp-agy-test-"));
  directories.push(cwd);
  const logPath = join(cwd, "requests.jsonl");
  const session = await AgySession.open({ cwd, command: [process.execPath, fixture, logPath, recovery], ...options });
  sessions.push(session);
  return { session, log: async () => (await readFile(logPath, "utf8")).trim().split("\n")
    .map(line => JSON.parse(line) as { method: string; params: Record<string, unknown> }) };
}
afterEach(async () => {
  await Promise.allSettled(sessions.splice(0).map(session => session.close()));
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

test("AGY SDK reports public checkpoints, native configuration and a settled steering cohort", async () => {
  const events: AgyEvent[] = [];
  const progressed = Promise.withResolvers<void>();
  const { session, log } = await open({
    mcpServers: [{ name: "management", type: "http", url: "http://127.0.0.1:1234/mcp", headers: [] }],
    onEvent: event => { events.push(event); if (event.type === "progress") progressed.resolve(); },
  });
  expect(session.sessionId).toBe("native-agy-fixture");
  expect(session.model).toBe("agy-a");
  expect(session.availableCommands.map(command => command.name)).toEqual(["super-plan"]);
  const observed = session.availableCommands;
  observed.splice(0);
  expect(session.availableCommands).toHaveLength(1);
  await session.setConfigOption("model", "agy-b");
  expect(session.model).toBe("agy-b");
  await expect(session.setConfigOption("model", "not-offered")).rejects.toThrow("not advertised");
  expect(() => session.prompt({ sourceId: "invalid-image", content: [{ type: "image", mimeType: "image/png", data: "AA==" }] }))
    .toThrow("does not advertise");
  expect(session.busy).toBe(false);

  const first = session.prompt({ sourceId: "owner:1", text: "begin" });
  await progressed.promise;
  expect(session.busy).toBe(true);
  expect(session.availableCommands).toEqual([]);
  expect(session.model).toBe("agy-a");
  await session.setConfigOption("thought_level", "high");
  expect(() => session.steer({ sourceId: "owner:1", text: "duplicate" })).toThrow("already submitted");
  const second = session.steer({ sourceId: "owner:2", text: "follow" });
  const [result, followup] = await Promise.all([first, second]);
  expect(followup).toBe(result);
  expect(result.acceptedSourceIds).toEqual(["owner:1", "owner:2"]);
  expect(result.stopReason).toBe("end_turn");
  expect(result.text).toBe("Finished both requests.");
  expect([result.model, result.thoughtLevel]).toEqual(["agy-a", "high"]);
  expect(session.thoughtLevel).toBe("low");
  await session.setConfigOption("model", "agy-b");
  await session.setConfigOption("thought_level", "low");
  expect(session.model).toBe("agy-b");
  expect([result.model, result.thoughtLevel]).toEqual(["agy-a", "high"]);
  expect(session.busy).toBe(false);
  expect(events.flatMap(event => event.type === "progress" ? [event.text] : [])).toEqual(["Starting investigation.", "Finished both requests."]);
  expect(events.flatMap(event => event.type === "progress" ? [[event.model, event.thoughtLevel]] : [])).toEqual([["agy-b", "low"], ["agy-a", "high"]]);
  expect(JSON.stringify(events)).not.toContain("PRIVATE REASONING");
  const requests = await log();
  expect(requests.filter(request => request.method === "prompt")).toHaveLength(2);
  expect(requests.find(request => request.method === "new")?.params.mcpServers).toEqual([
    { name: "management", type: "http", url: "http://127.0.0.1:1234/mcp", headers: [] },
  ]);
  await session.close();
  await session.exited;
});

test("AGY cancellation abandons the exact pending permission and rejects late approval", async () => {
  const requested = Promise.withResolvers<AgyPermission>();
  const decision = Promise.withResolvers<string | null>();
  const { session, log } = await open({ onPermission: permission => {
    requested.resolve(permission);
    return decision.promise;
  } });
  const prompt = session.prompt({ sourceId: "owner:permission", text: "blocked" });
  const permission = await requested.promise;
  expect(permission.sessionId).toBe(session.sessionId);
  expect(permission.sourceId).toBe("owner:permission");
  expect(permission.options.map(option => option.optionId)).toEqual(["allow-once", "deny"]);
  const cancellation = await session.cancel();
  expect(cancellation?.stopReason).toBe("cancelled");
  expect(permission.signal.aborted).toBe(true);
  decision.resolve("allow-once");
  expect(cancellation).toBe(await prompt);
  expect((await log()).find(request => request.method === "permission-result")?.params).toEqual({ outcome: { outcome: "cancelled" } });
  expect((await session.prompt({ sourceId: "owner:after-cancel", text: "fresh" })).text).toBe("A fresh answer.");
});

test("AGY reopens only the recorded native session and suppresses replayed history", async () => {
  for (const recovery of ["resume", "load"]) {
    const events: AgyEvent[] = [];
    const { session, log } = await open({ sessionId: "native-agy-fixture", onEvent: event => events.push(event) }, recovery);
    expect((await log()).map(request => request.method)).toEqual(["initialize", recovery]);
    expect((await log()).find(request => request.method === recovery)?.params.sessionId).toBe("native-agy-fixture");
    expect(session.availableCommands.map(command => command.name)).toEqual(["super-run"]);
    expect(events.filter(event => event.type !== "config")).toEqual([]);
    const answer = await session.prompt({ sourceId: "owner:reopen", text: "fresh" });
    expect(answer.text).toBe("A fresh answer.");
    expect(JSON.stringify(events)).not.toContain("OLD REPLAY");
  }
});

test("a lost AGY prompt response remains uncertain and is never retried", async () => {
  const { session, log } = await open();
  let failure: unknown;
  try { await session.prompt({ sourceId: "owner:lost", text: "disconnect" }); }
  catch (error) { failure = error; }
  expect(failure).toBeInstanceOf(AgyUncertainError);
  expect((failure as AgyUncertainError).sourceIds).toEqual(["owner:lost"]);
  expect((failure as AgyUncertainError).acceptedSourceIds).toEqual([]);
  expect(() => session.prompt({ sourceId: "owner:retry", text: "fresh" })).toThrow(AgyUncertainError);
  await session.exited;
  expect((await log()).filter(request => request.method === "prompt")).toHaveLength(1);
  const changed = await open({}, "config-disconnect");
  expect(await changed.session.setConfigOption("model", "agy-b").catch(error => error)).toBeInstanceOf(AgyUncertainError);
  expect(() => changed.session.prompt({ sourceId: "owner:after-unconfirmed-model", text: "fresh" })).toThrow(AgyUncertainError);
  await changed.session.exited;
  expect((await changed.log()).filter(request => request.method === "prompt")).toHaveLength(0);
});
