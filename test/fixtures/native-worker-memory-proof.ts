import assert from "node:assert/strict";
import { Database } from "bun:sqlite";
import { expect } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { hostPaths, type Config } from "../../src/config/config";
import { routeKey, type Lane, type OutputRecord } from "../../src/contracts";
import { toLane, type LaneRow } from "../../src/lane/lane-rows";
import { HostConnection } from "../../src/omp/host";
import { nativeBranch } from "../../src/omp/native-outcome";
import { WORKER_MEMORY_NOTE_TYPE } from "../../src/omp/worker-memory-notes";
import { lookupWorker, workerConnect, workerProbe, workerRef } from "../../src/worker/worker-wire";
import { gatewayFixture } from "./native-rust-gateway";
import { waitForFixtureProcessExit } from "./host-fixture-processes";
import { nativeDisabledProviders } from "./native-extension";
import { offlineMnemopi } from "./native-memory";
import { nativeJournalDispatches } from "./native-tool-transport";
import { memoryFixture as f } from "./native-worker-memory-provider";

function projectBank(root: string): Promise<string> {
  return readdir(join(root, "banks")).then(banks => {
    const [bank] = banks;
    assert(banks.length === 1 && bank, `Expected one native project bank under ${root}`);
    return join(root, "banks", bank, "mnemopi.db");
  });
}

/** Actual stock HEAD and SSH worker transfer scoped observations through native memory and session APIs. */
export async function verifyNativeWorkerMemory(config: Config, options: {
  readonly workerHome: string; readonly workerCwd: string;
  readonly enrollWorker: () => Promise<string>;
  readonly managedSuperkitPath: string;
  readonly directory: string;
  readonly betweenGenerations: () => void;
}): Promise<void> {
  const { workerHome, workerCwd } = options;
  const home = config.stateDir;
  const headHome = join(home, "home");
  const agent = join(home, "agent");
  const memoryRoot = join(agent, "memory");
  const headMarker = join(headHome, f.directory);
  const workerMarker = join(workerHome, f.directory);
  const release = join(workerMarker, f.release);
  const model = `${f.model.provider}/${f.model.id}`;
  const roles = { default: model, judge: model };
  await Promise.all([mkdir(memoryRoot, { recursive: true, mode: 0o700 }), mkdir(headMarker, { recursive: true, mode: 0o700 })]);
  await writeFile(join(headMarker, f.embeddingMarker), "", { flag: "wx", mode: 0o600 });
  await writeFile(join(agent, "config.yml"), JSON.stringify({
    ...offlineMnemopi,
    mnemopi: {
      ...offlineMnemopi.mnemopi, scoping: "per-project", dbPath: join(memoryRoot, "mnemopi.db"),
      noEmbeddings: false, embeddingModel: f.embeddingModel, polyphonicRecall: false,
    },
    extensions: [join(import.meta.dir, "native-extension.ts")],
    models: { offline: true }, disabledProviders: nativeDisabledProviders, modelRoles: roles,
    // Stock awaits Mnemopi initialization before session_start with autolearn
    // enabled. Keep its private post-turn capture disabled.
    autolearn: { enabled: true, autoContinue: false },
    modelPresets: Object.fromEntries(["high", "middle", "low"].map(name => [name, { modelRoles: roles }])),
  }), { mode: 0o600 });

  const route = { platform: "discord" as const, accountId: "2", authorityId: "1", guildId: "3", channelId: "4", threadId: "50" };
  const outputs = join(home, "adapter-output.jsonl");
  // The adapter appends a newline after each complete receipt.
  const sent = (): OutputRecord[] => existsSync(outputs) ? readFileSync(outputs, "utf8").split("\n")
    .slice(0, -1).map(line => JSON.parse(line).output) : [];
  const wait = async (check: () => boolean, label: string | (() => string)) => {
    const deadline = performance.now() + 30_000;
    while (!check()) {
      if (performance.now() >= deadline) throw new Error(typeof label === "string" ? label : label());
      await Bun.sleep(25);
    }
  };
  const send = (id: string, text: string) =>
    gateway.deliver({ id: id === f.startId ? `discord:2:${id}:original` : id,
      messageId: id, route, text, receivedAt: Date.now(), attachments: [] });
  const startId = `discord:2:${f.startId}:original`;
  const firstHandoff = `handoff:${startId}:lane`;
  let head: HostConnection | undefined, worker: HostConnection | undefined, ledger: Database | undefined;
  const laneForRoute = (): Lane | undefined => {
    const row = ledger?.query<LaneRow, [string]>(
      "SELECT data, remote FROM lanes WHERE route_key = ?",
    ).get(routeKey(route));
    return row ? toLane(row) : undefined;
  };
  await writeFile(join(home, "superagent.json"), JSON.stringify({ ...config,
    path: join(home, "superagent.json"),
    discord: { ...config.discord, tokenEnv: "ISOLATED_GATEWAY_DISCORD_TOKEN" } }), { mode: 0o600 });
  await writeFile(join(home, ".native-rust-gateway"), "offline-native-rust-gateway\n", { mode: 0o600, flag: "wx" });
  await writeFile(join(home, ".native-chat-observation"), "", { mode: 0o600, flag: "wx" });
  const gateway = gatewayFixture(home, "debug", options.managedSuperkitPath);
  let started: Awaited<ReturnType<typeof gateway.start>> | undefined;
  let succeeded = false;
  let proofFailure: unknown;
  try {
    // Placement needs the verified inventory only at the first send. Retain the
    // Gateway for cleanup even if the concurrent enrollment fails.
    const [startup, enrollment] = await Promise.allSettled([gateway.start(), options.enrollWorker()]);
    if (startup.status === "rejected" && enrollment.status === "rejected")
      throw new AggregateError([startup.reason, enrollment.reason], "Gateway startup and SSH enrollment both failed");
    if (startup.status === "rejected") throw startup.reason;
    started = startup.value;
    if (enrollment.status === "rejected") throw enrollment.reason;
    const workerId = enrollment.value;
    ledger = new Database(join(home, "coordination.sqlite"), { readonly: true, strict: true });
    const done = ledger.query<{ state: string }, [string]>("SELECT state FROM inputs WHERE id = ?");
    const delivery = ledger.query<{ state: string }, [string, string]>(
      "SELECT state FROM outputs WHERE source_id = ? AND text = ?");
    const verifyRelay = async (sourceId: string, handoffId: string, expected: string) => {
      const reportId = `report:${handoffId}`;
      const receipts = () => sent().filter(output => output.sourceId === reportId);
      const describe = () => JSON.stringify({ sourceId, owner: done.get(sourceId)?.state ?? "missing",
        worker: done.get(handoffId)?.state ?? "missing", headReport: done.get(reportId)?.state ?? "missing",
        delivery: delivery.all(reportId, expected).map(row => row.state), adapterReceipts: receipts().length,
        generation: laneForRoute()?.generation, runtime: laneForRoute()?.runtimeState });
      await wait(() => {
        const states = [sourceId, handoffId, reportId].map(id => done.get(id)?.state);
        if (states.some(state => state === "cancelled" || state === "uncertain"))
          throw new Error(`SSH memory relay stopped: ${describe()}`);
        if (!states.every(state => state === "done")) return false;
        const output = delivery.get(reportId, expected);
        if (output?.state === "failed" || output?.state === "uncertain")
          throw new Error(`SSH memory relay delivery failed: ${describe()}`);
        return output?.state === "sent" && receipts().some(output => output.text === expected);
      }, () => `SSH memory relay timed out: ${describe()}`);
      expect(receipts()).toEqual([expect.objectContaining({ route, text: expected })]);
    };
    head = await HostConnection.connect(hostPaths(config, "main").socketPath);
    const headState = await head.client.getState();
    expect(headState).toMatchObject({ hostPid: started.head.pid, sessionFile: hostPaths(config, "main").sessionFile });
    const readyFile = join(headMarker, f.embeddingReady);
    assert(existsSync(readyFile), "The exact stock HEAD did not establish a recognized native memory capability");
    const ready = JSON.parse(await readFile(readyFile, "utf8"));
    expect(ready).toEqual({
      pid: headState.hostPid, sessionId: headState.sessionId, model: f.embeddingModel, capability: "store-worker",
    });
    using headBank = new Database(await projectBank(memoryRoot), { readonly: true });
    const imported = headBank.query<{ id: string; content: string; scope: string; trust: string; metadata: string }, []>(
      "SELECT id, content, scope, trust_tier AS trust, metadata_json AS metadata"
      + " FROM working_memory WHERE source = 'superagent-worker-note' ORDER BY rowid",
    );
    expect(imported.all()).toEqual([]);

    await send(f.startId, `worker-path: ${workerId} ${options.directory}\nStore the project fixture facts. ${f.start}`);
    const entered = join(workerMarker, f.entered);
    await wait(() => {
      const launch = done.get(startId)?.state;
      const handoff = done.get(firstHandoff)?.state;
      if (launch === "uncertain" || launch === "cancelled" || handoff === "uncertain" || handoff === "cancelled") {
        throw new Error(`The native memory opening turn failed (HEAD ${launch}, worker handoff ${handoff})`);
      }
      return existsSync(entered);
    }, "Worker never completed native retain/learn and entered the held turn");
    const lane = laneForRoute();
    assert(lane?.remote && lane.sessionId && lane.pid, "No authenticated remote lane owns the held native turn");
    expect(lane).toMatchObject({ generation: 1, cwd: config.headCwd, remote: { workerId } });
    expect(lane.remote).toMatchObject({ directory: { requested: options.directory, cwd: workerCwd } });
    const journalMode = (await stat(lane.sessionFile)).mode & 0o777;
    expect(journalMode & 0o022).toBe(0);
    const registration = await lookupWorker(home, lane.remote);
    const ref = workerRef(lane);
    const releaseGeneration = async (current: Lane) => {
      const generationRef = workerRef(current);
      worker ??= await workerConnect(registration, generationRef);
      expect(await worker.client.getState()).toMatchObject({
        hostPid: current.pid, sessionId: current.sessionId, sessionFile: current.sessionFile,
      });
      expect(await worker.request({ type: "shutdown_host" })).toMatchObject({ success: true });
      await worker.exited;
      await worker?.close();
      worker = undefined;
      await wait(() => laneForRoute()?.pid === null, `Worker generation ${current.generation} was not released after guarded shutdown`);
      expect(laneForRoute()).toMatchObject({
        sessionId: current.sessionId, sessionFile: current.sessionFile, generation: current.generation, runtimeState: "unloaded",
      });
      expect(await workerProbe(registration, generationRef)).toMatchObject({
        exitGeneration: current.generation, uncertain: false, socket: false, pidAlive: false, ownerAlive: false,
        pid: null, sessionFile: true, sessionId: current.sessionId,
      });
    };
    const reopen = async () => {
      options.betweenGenerations();
      await send(f.extendId, `In this same lane, learn the final project fact. ${f.extend}`);
      await verifyRelay(f.extendId, `handoff:${f.extendId}:${lane.id}`, f.laterReport);
      const journal = await head!.request({ type: "get_entries" });
      assert(journal.success && journal.command === "get_entries", "The native HEAD journal is unavailable");
      expect(nativeJournalDispatches(journal.data.entries).filter(call => call.mode === "execute" && call.name === "lane_message")
        .map(call => ({ ok: call.ok, sourceId: call.args?.sourceId, lane: call.args?.id })))
        .toEqual([{ ok: true, sourceId: f.extendId, lane: lane.id }]);
      const resumed = laneForRoute();
      expect(resumed).toMatchObject({
        sessionId: lane.sessionId, sessionFile: lane.sessionFile, generation: lane.generation + 1, remote: lane.remote,
      });
      assert(resumed);
      return resumed;
    };
    // Both SSH clients observe the same held turn. Keep the attachment for
    // teardown before checking the independent probe or releasing the turn.
    const [attach, probe] = await Promise.allSettled([workerConnect(registration, ref), workerProbe(registration, ref)]);
    if (attach.status === "rejected" && probe.status === "rejected")
      throw new AggregateError([attach.reason, probe.reason], "SSH attachment and probe both failed");
    if (attach.status === "rejected") throw attach.reason;
    worker = attach.value;
    if (probe.status === "rejected") throw probe.reason;
    const firstProbe = probe.value;
    expect(firstProbe).toMatchObject({
      uncertain: false, socket: true, pidAlive: true, ownerAlive: true, sessionFile: true,
      pid: lane.pid, sessionId: lane.sessionId,
    });
    expect(await readFile(entered, "utf8")).toBe(String(lane.pid));
    const originalBank = JSON.parse(await readFile(join(workerMarker, `bank-${lane.pid}.json`), "utf8"));
    expect(originalBank.sessionId).toBe(lane.sessionId);
    expect(typeof originalBank.dbPath).toBe("string");
    expect(typeof originalBank.bank).toBe("string");
    expect(await worker.client.getState()).toMatchObject({ hostPid: lane.pid, sessionId: lane.sessionId, isSettled: false });
    expect(imported.all()).toEqual([]);
    expect(firstProbe).not.toHaveProperty("memoryPreparedVersion");
    expect(firstProbe).not.toHaveProperty("memorySyncVersion");
    await writeFile(release, "", { mode: 0o600 });
    // Memory import can finish while HEAD is still processing the first result.
    // Do not retire the generation or send the follow-up across that boundary.
    await verifyRelay(startId, firstHandoff, f.firstReport);
    await wait(() => imported.all().length === 2, "Settled remote retain/learn observations did not reach native HEAD memory");
    expect(imported.all().map(row => row.trust)).toEqual(["IMPORTED", "IMPORTED"]);
    expect(imported.all().map(row => row.content).map((content, index) => content.includes([f.retained, f.learned][index]!)))
      .toEqual([true, true]);
    for (const row of imported.all()) expect(JSON.parse(row.metadata)).toMatchObject({
      owner: [route.platform, route.accountId, route.authorityId], workerId, laneId: lane.id, sessionId: lane.sessionId,
      project: "directory" in lane.remote ? { directory: workerCwd, identity: lane.remote.directory.identity }
        : { repository: lane.remote.repoId, subdir: lane.remote.subdir },
    });
    const refused = await worker.request({ type: "get_worker_memory", after: 0 });
    expect(refused).toMatchObject({ success: false, code: "worker_rpc_forbidden",
      error: "Command or arguments are not allowed on a remote worker Host" });
    expect(refused).not.toHaveProperty("data");
    await releaseGeneration(lane);
    const resumed = await reopen();
    worker = await workerConnect(registration, workerRef(resumed));
    expect(await worker.client.getState()).toMatchObject({
      hostPid: resumed.pid, sessionId: lane.sessionId, sessionFile: lane.sessionFile,
    });
    const journal = await worker.request({ type: "get_entries" });
    assert(journal.success && journal.command === "get_entries", "The ordinary worker journal is unavailable after reopen");
    expect(nativeJournalDispatches(journal.data.entries).filter(call =>
      call.mode === "execute" && ["retain", "learn", "eval"].includes(call.name))
      .map(({ name, ok, args }) => ({ name, ok, args }))).toEqual([
      { name: "retain", ok: true, args: { items: [{ content: f.retained }] } },
      { name: "learn", ok: true, args: { memory: f.learned } },
      { name: "eval", ok: true, args: { language: "js", code: `print(await tool.learn(${JSON.stringify({ memory: f.later })}));` } },
    ]);
    expect(nativeBranch(journal.data.entries).filter(entry => entry.type === "custom" && entry.customType === WORKER_MEMORY_NOTE_TYPE)
      .map(entry => entry.type === "custom" && entry.data)).toEqual([
      { tool: "retain", toolCallId: expect.any(String), facts: [f.retained] },
      { tool: "learn", toolCallId: expect.any(String), facts: [f.learned] },
      { tool: "learn", toolCallId: expect.any(String), facts: [f.later] },
    ]);
    await wait(() => imported.all().length === 3, "The resumed worker's Eval-contained learn observation did not reach HEAD");
    expect(imported.all().map(row => row.content).map((content, index) => content.includes([f.retained, f.learned, f.later][index]!)))
      .toEqual([true, true, true]);
    await releaseGeneration(resumed);
    expect(JSON.parse(await readFile(join(workerMarker, `bank-${resumed.pid}.json`), "utf8"))).toEqual(originalBank);
    using workerBank = new Database(originalBank.dbPath, { readonly: true });
    expect(workerBank.query<{ content: string }, []>("SELECT content FROM working_memory ORDER BY rowid").all()
      .map(row => row.content).filter(content => [f.retained, f.learned, f.later].some(fact => fact === content)))
      .toEqual([f.retained, f.learned, f.later]);
    expect((await readdir(dirname(lane.sessionFile))).filter(name => name.startsWith("memory-"))).toEqual([]);
    expect(ledger.query("SELECT key FROM metadata WHERE key GLOB 'worker-memory:*'").all()).toEqual([]);
    expect(ledger.query("SELECT key FROM metadata WHERE key GLOB 'worker-memory-note:*'").all()).toHaveLength(3);
    const status = ledger.query<{ value: string }, [string]>("SELECT value FROM metadata WHERE key = ?")
      .get(`worker-memory-sync:${lane.id}:${resumed.generation}`);
    expect(status && JSON.parse(status.value)).toMatchObject({ status: "synced", uncertain: 0 });
    expect(imported.all()).toHaveLength(3);
    succeeded = true;
  } catch (error) {
    // A busy Gateway can reject teardown and mask the original failure.
    proofFailure = error;
    console.error("SSH memory proof failed before cleanup:", error);
    if (ledger) {
      console.error("Fixture inputs:", ledger.query("SELECT id, target, state FROM inputs ORDER BY sequence").all());
      console.error("Fixture outputs:", ledger.query("SELECT id, state FROM outputs").all());
    }
    throw error;
  } finally {
    await writeFile(release, "", { mode: 0o600 });
    try {
      await worker?.close();
      // Only the exact enrolled native generation from this fixture may be
      // stopped on a failure path; an already evicted generation needs no RPC.
      const lane = laneForRoute();
      if (lane?.remote && lane.pid) {
        const registration = await lookupWorker(home, lane.remote);
        const ref = workerRef(lane);
        const probe = await workerProbe(registration, ref);
        if (probe.socket && probe.pid === lane.pid && probe.sessionId === lane.sessionId) {
          const owner = await workerConnect(registration, ref);
          try {
            const state = await owner.client.getState();
            expect(state).toMatchObject({ hostPid: lane.pid, sessionId: lane.sessionId });
            if (!state.isSettled) await owner.client.abortAndRestoreQueue();
            expect(await owner.request({ type: "shutdown_host" })).toMatchObject({ success: true });
            await owner.exited;
            await waitForFixtureProcessExit([state.hostPid, state.adapterOwnerPid]);
          } finally { await owner.close(); }
        }
      }
    } finally {
      ledger?.close();
      try { if (started) await gateway.stop(started); }
      catch (error) {
        if (proofFailure) throw new AggregateError([proofFailure, error], "SSH memory proof and Gateway stop both failed");
        throw error;
      }
      finally {
        try { await gateway.cleanup(succeeded); }
        finally { await head?.close(); }
      }
    }
  }
}
