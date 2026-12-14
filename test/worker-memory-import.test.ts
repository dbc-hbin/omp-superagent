import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import { mkdir, mkdtempDisposable, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AuthStorage, ModelRegistry, SessionManager, Settings, createAgentSession, type ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import type { Lane } from "../src/contracts";
import { Store } from "../src/storage/store";
import { createWorkerMemorySync, registerWorkerMemoryNotes, WORKER_MEMORY_NOTE_TYPE, type WorkerMemoryTarget } from "../src/omp/worker-memory-notes";

test("SDK worker notes preserve existing facts, source scope, once-only delivery and destination forget", async () => {
  await using root = await mkdtempDisposable(join(realpathSync(tmpdir()), "worker-memory-current-"));
  const cwd = join(root.path, "project");
  const agentDir = join(root.path, "agent");
  await Promise.all([mkdir(cwd), mkdir(agentDir)]);
  await writeFile(join(agentDir, "config.yml"), JSON.stringify({
    models: { offline: true }, mnemopi: { noEmbeddings: true },
  }), { flag: "wx" });
  const auth = await AuthStorage.create(":memory:");
  const settings = await Settings.loadIsolated({ cwd, agentDir, overrides: {
    "models.offline": true, "autolearn.enabled": true, "memory.backend": "mnemopi",
    "mnemopi.scoping": "per-project", "mnemopi.noEmbeddings": true, "mnemopi.llmMode": "none",
    "mnemopi.autoRecall": false, "mnemopi.autoRetain": false,
  } });
  const registry = new ModelRegistry(auth, join(agentDir, "models.yml"), { settings, ignoreLocalModelConfig: true });
  const sessionManager = SessionManager.create(cwd, join(agentDir, "sessions"));
  const storePath = join(root.path, "coordination.sqlite");
  const store = new Store(storePath);
  let storeClosed = false;
  let api: ExtensionAPI | undefined;
  try {
    const { session } = await createAgentSession({
      cwd, agentDir, settings, modelRegistry: registry, authStorage: auth, sessionManager,
      model: createMockModel({ provider: "fixture", id: "worker-memory-head" }),
      bindProcessState: false, disableExtensionDiscovery: true, enableLsp: false, enableMCP: false,
      skipPythonPreflight: true, contextFiles: [], rules: [], promptTemplates: [], slashCommands: [],
      preloadedCustomToolPaths: [], toolNames: ["read"],
      extensions: [pi => { api = pi; registerWorkerMemoryNotes(pi); }],
    });
    try {
      await initializeExtensions(session, { reportSendError: (_action, error) => { throw error; },
        reportRuntimeError: error => { throw new Error(JSON.stringify(error)); } });
      await sessionManager.ensureOnDisk();
      const state = session.getMnemopiSessionState();
      if (!state?.memory.dbPath) throw new Error("The native fixture did not start Mnemopi");
      await state.opened();
      const id = await state.rememberScoped("Local stock memory remains available.", { source: "retain" });
      const original = await state.memory.get(id);
      expect(original).toMatchObject({ content: "Local stock memory remains available." });
      using read = new Database(state.memory.dbPath, { readonly: true });
      expect(read.query("SELECT COUNT(*) AS count FROM working_memory").get()).toEqual({ count: 1 });
      const runner = session.extensionRunner;
      if (!api || !runner) throw new Error("The stock SDK did not load the source observation extension");
      const emit = (toolCallId: string, input: Record<string, unknown>, isError = false) => runner.emitToolResult({
        type: "tool_result", toolName: "learn", toolCallId, input, isError, content: [], details: {},
      });
      await runner.emitToolResult({ type: "tool_result", toolName: "retain", toolCallId: "retain-project",
        input: { items: [{ content: original!.content }, { content: "Global fact", scope: "global" }, { content: " " }] },
        isError: false, content: [], details: { count: 3 } });
      await emit("learn-project", { memory: "Worker project codecs use ordinal section errors.", scope: "project" });
      await emit("learn-error", { memory: "An unsuccessful result is not an acknowledged observation." }, true);
      await emit("learn-global", { memory: "Global lesson", scope: "global" });
      await runner.emitToolResult({ type: "tool_result", toolName: "learn", toolCallId: "advisor-lesson",
        input: { memory: "A child cannot publish through this root source." }, isError: false, content: [], details: {} },
        { kind: "sub", id: "advisor", name: "advisor", depth: 0, parentId: api.pi.MAIN_AGENT_ID });
      const notes = () => sessionManager.getEntriesView().filter(entry => entry.type === "custom" && entry.customType === WORKER_MEMORY_NOTE_TYPE);
      expect(notes().map(entry => entry.type === "custom" && entry.data)).toEqual([
        { tool: "retain", toolCallId: "retain-project", facts: [original!.content] },
        { tool: "learn", toolCallId: "learn-project", facts: ["Worker project codecs use ordinal section errors."] },
      ]);
      const lane: Lane = {
        id: "remote", title: "Source project", route: { platform: "discord", accountId: "2", authorityId: "1",
          guildId: "3", channelId: "4", threadId: "5" }, cwd: "/manager/checkout", repoRoot: null,
        remote: { workerId: "ssh-worker", stateDir: "/worker/state", directory: {
          requested: "~/other-project", cwd: "/worker/other-project", identity: "12:34" } },
        brief: "Remember explicit project observations", acceptance: [], model: null, modelReason: null,
        modelPreset: null, modelPresetSnapshot: null, workState: "open", runtimeState: "idle",
        sessionId: "worker-native-session", sessionFile: "/worker/session.jsonl", socketPath: "/worker/owner.sock",
        generation: 1, pid: null, createdAt: 1, lastActivityAt: 1, result: null,
      };
      const headSessionId = session.sessionId;
      const memoryTarget = async (): Promise<WorkerMemoryTarget> => {
        await state.opened();
        return {
          current: () => session.sessionId === headSessionId,
          remember: (text, metadata) => state.rememberScoped(text, {
            source: "superagent-worker-note", scope: "bank", trustTier: "IMPORTED", memoryType: "fact",
            extract: false, extractEntities: false, metadata,
          }, state.getScopedRetainTarget()),
        };
      };
      const sync = createWorkerMemorySync(store, memoryTarget);
      expect(await sync(lane, sessionManager.getEntriesView(), () => true))
        .toEqual({ status: "synced", imported: 2, skipped: 0, uncertain: 0 });
      expect(await state.memory.get(id)).toEqual(original);
      const imported = read.query<{ id: string; content: string; trust: string; metadata: string }, []>(
        "SELECT id, content, trust_tier AS trust, metadata_json AS metadata FROM working_memory WHERE source = 'superagent-worker-note' ORDER BY rowid");
      const first = imported.all();
      expect(first).toHaveLength(2);
      expect(first.map(row => row.trust)).toEqual(["IMPORTED", "IMPORTED"]);
      expect(JSON.stringify(await state.recallResultsScoped("Worker project codecs ordinal")))
        .toContain("Worker project codecs use ordinal section errors.");
      expect(first[0]!.content).toContain("Local stock memory remains available.");
      expect(JSON.parse(first[0]!.metadata)).toMatchObject({ owner: ["discord", "2", "1"], workerId: "ssh-worker",
        project: { directory: "/worker/other-project", identity: "12:34" }, sessionId: lane.sessionId,
        tool: "retain", toolCallId: "retain-project" });
      expect(await createWorkerMemorySync(store, memoryTarget)(lane, sessionManager.getEntriesView(), () => true))
        .toEqual({ status: "synced", imported: 0, skipped: 2, uncertain: 0 });
      await state.memory.forget(first[0]!.id);
      await emit("new-call-same-fact", { memory: original!.content });
      expect(await sync(lane, sessionManager.getEntriesView(), () => true))
        .toEqual({ status: "synced", imported: 0, skipped: 3, uncertain: 0 });
      expect(await state.memory.get(first[0]!.id)).toBeNull();
      expect(imported.all()).toHaveLength(1);
      await emit("lost-ack", { memory: "A note whose native write acknowledgement is lost." });
      const failedReceipt = createWorkerMemorySync({
        getMeta: key => store.getMeta(key),
        setMeta: (key, value) => {
          if (JSON.parse(value).state === "stored") throw new Error("Receipt persistence unavailable");
          store.setMeta(key, value);
        },
      }, memoryTarget);
      expect(await failedReceipt(lane, sessionManager.getEntriesView(), () => true))
        .toMatchObject({ status: "uncertain", imported: 0, skipped: 3, uncertain: 1, reason: "Receipt persistence unavailable" });
      expect(imported.all()).toHaveLength(2);
      expect(await sync(lane, sessionManager.getEntriesView(), () => true))
        .toMatchObject({ status: "uncertain", imported: 0, skipped: 3, uncertain: 1 });
      expect(imported.all()).toHaveLength(2);
      expect(await sync(lane, sessionManager.getEntriesView(), () => false))
        .toMatchObject({ status: "unavailable", imported: 0, skipped: 0, uncertain: 0 });
      expect(await state.memory.get(id)).toEqual(original);
      await emit("stop-during-transfer", { memory: "A native memory write may finish after the manager stops." });
      let current = true;
      const stopping = createWorkerMemorySync({
        getMeta: key => store.getMeta(key),
        setMeta: (key, value) => {
          store.setMeta(key, value);
          if (JSON.parse(value).state === "attempted") queueMicrotask(() => {
            current = false;
            store.close();
            storeClosed = true;
          });
        },
      }, memoryTarget);
      expect(await stopping(lane, sessionManager.getEntriesView(), () => current))
        .toMatchObject({ status: "unavailable", imported: 0, uncertain: 2 });
      expect(imported.all()).toHaveLength(3);
      using receipts = new Database(storePath, { readonly: true });
      expect(receipts.query<{ value: string }, []>("SELECT value FROM metadata WHERE key LIKE 'worker-memory-note:%'").all()
        .filter(row => JSON.parse(row.value).state === "attempted")).toHaveLength(2);
    } finally { await session.dispose(); }
  } finally {
    await sessionManager.close();
    if (!storeClosed) store.close();
    auth.close();
  }
});
