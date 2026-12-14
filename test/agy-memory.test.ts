import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import { join } from "node:path";

const root = process.env.OMP_AGY_MEMORY_TEST_ROOT;
if (!root) {
  test("AGY uses native scoped Mnemopi storage without a native HEAD", async () => {
    await using isolated = await fs.mkdtempDisposable(join(await fs.realpath("/tmp"), "agy-memory-"));
    const home = join(isolated.path, "home");
    await fs.mkdir(home);
    const child = Bun.spawn([process.execPath, "--no-env-file", "test", import.meta.path], {
      cwd: isolated.path, env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home,
        XDG_CONFIG_HOME: join(home, "config"), XDG_DATA_HOME: join(home, "data"),
        XDG_STATE_HOME: join(home, "state"), XDG_CACHE_HOME: join(home, "cache"),
        PI_CODING_AGENT_DIR: join(home, "agent"), OMP_AGY_MEMORY_TEST_ROOT: isolated.path },
      stdout: "pipe", stderr: "pipe",
    });
    try {
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
      ]);
      expect({ code, output: code === 0 ? "" : stdout + stderr }).toEqual({ code: 0, output: "" });
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL");
      await child.exited;
    }
  }, 30_000);
} else {
  test("native reads, writes, reopen, privacy and bank boundaries share the configured store", async () => {
    const { Settings } = await import("@oh-my-pi/pi-coding-agent/config/settings");
    const { loadMnemopiConfig } = await import("@oh-my-pi/pi-coding-agent/mnemopi/config");
    const { loadMnemopiCore } = await import("@oh-my-pi/pi-coding-agent/mnemopi/module");
    const { openBank } = await import("@oh-my-pi/pi-coding-agent/mnemopi/state");
    const { createAgyMemory } = await import("../src/omp/agy-memory");
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
    const { CallToolResultSchema } = await import("@modelcontextprotocol/sdk/types.js");
    const { startCoordinatorTools } = await import("../src/gateway/coordinator-tools");
    const { AgyRuntime } = await import("../src/runtime/agy");
    const { Store } = await import("../src/storage/store");
    const { MessengerTransport } = await import("./fixtures/runtime-transports");
    const { waitForNativeCondition } = await import("./fixtures/native-subprocess");
    const cwd = join(root, "head-project"), otherCwd = join(root, "other-project"), agentDir = join(root, "profile");
    await Promise.all([fs.mkdir(cwd), fs.mkdir(otherCwd), fs.mkdir(agentDir)]);
    const original = JSON.stringify({ models: { offline: true }, memory: { backend: "mnemopi" },
      mnemopi: { dbPath: join(root, "memory", "custom.db"), bank: "shared-fixture", scoping: "per-project-tagged",
        noEmbeddings: true, llmMode: "none", autoRecall: false, autoRetain: false,
        enhancedRecall: true, polyphonicRecall: false } });
    await fs.writeFile(join(agentDir, "config.yml"), original);
    const settings = await Settings.loadReadOnly({ cwd, agentDir });
    const otherSettings = await Settings.loadReadOnly({ cwd: otherCwd, agentDir });
    const config = loadMnemopiConfig(settings, agentDir), otherConfig = loadMnemopiConfig(otherSettings, agentDir);
    await loadMnemopiCore();
    const native = openBank(config, config.retainBank!, { reconcile: false });
    const shared = openBank(config, config.globalBank!, { reconcile: false });
    const foreign = openBank(otherConfig, otherConfig.retainBank!, { reconcile: false });
    let keyFactoryCalls = 0, resolverCalls = 0;
    const openrouterKey = () => {
      keyFactoryCalls++;
      return async () => { resolverCalls++; throw new Error("Fixture stops before any embedding HTTP request"); };
    };
    const memory = createAgyMemory(settings, agentDir, openrouterKey);
    const disabledPath = join(root, "disabled", "absent.db");
    const disabled = createAgyMemory(settings.overlay({ "memory.backend": "off", "mnemopi.dbPath": disabledPath }), agentDir, openrouterKey);
    let reopened: ReturnType<typeof createAgyMemory> | undefined;
    try {
      await Promise.all([native.opened(), shared.opened(), foreign.opened()]);
      const nativeId = await native.remember("Orchid native project uses stable section identifiers.", {
        scope: "bank", source: "retain", timestamp: new Date(Date.now() - 18 * 60 * 60 * 1000), extract: false,
      });
      const globalId = await shared.remember("Global copper orchid preference.", { scope: "bank", source: "retain" });
      const foreignId = await foreign.remember("Foreign orchid project is outside this bank.", { scope: "bank", source: "retain" });
      expect(await memory.status()).toMatchObject({ backend: "mnemopi", active: true, searchable: true, writable: true,
        retainBank: config.retainBank, recallBanks: config.recallBanks, database: native.dbPath });
      expect((await memory.read(nativeId))?.row.content).toContain("stable section identifiers");
      expect((await memory.read(globalId))?.row.content).toContain("Global copper orchid");
      expect(await memory.read(foreignId)).toBeNull();
      expect((await memory.search("orchid")).items.some(item => item.id === foreignId)).toBe(false);
      expect((await memory.search("lighthouse nectar")).items.some(item => item.content.includes("lighthouse nectar"))).toBe(false);
      const newNativeId = await native.remember("The lighthouse nectar feature is now enabled.", { scope: "bank", source: "retain" });
      expect((await memory.search("lighthouse nectar")).items.some(item => item.id === newNativeId)).toBe(true);
      const secret = "ghp_" + "a".repeat(30);
      const id = await memory.remember(`AGY activity fixture-source-1\nRepaired the orchard parser. ${secret}`, {
        sourceId: "fixture-source-1", sessionId: "agy-native-session", engine: "agy", cwd: "/lane/source-project",
        nested: { token: secret },
      });
      const stored = await native.get(id);
      expect(stored).toMatchObject({ source: "superagent-agy-activity", veracity: "unknown" });
      expect(JSON.stringify(stored)).toContain("[REDACTED]");
      expect(JSON.stringify(stored)).not.toContain(secret);
      expect(JSON.stringify(stored)).toContain("/lane/source-project");
      expect((await native.get(nativeId))?.content).toContain("stable section identifiers");
      expect(((await native.getStats()).beam.episodic_memory as { count: number }).count).toBeGreaterThan(0);
      expect((await memory.search("orchard parser")).items.some(item => item.id === id)).toBe(true);
      expect(await disabled.status()).toMatchObject({ backend: "off", active: false, writable: false, searchable: false });
      await expect(disabled.remember("Disabled writes must not run", {})).rejects.toThrow("not Mnemopi");
      expect(await Bun.file(disabledPath).exists()).toBe(false);
      const finalWrite = memory.remember("AGY activity fixture-source-2\nFinal pear validation completed.", { sourceId: "fixture-source-2" });
      await memory.close();
      expect((await native.get(await finalWrite))?.content).toContain("Final pear validation");
      await expect(memory.read(id)).rejects.toThrow("closed");
      reopened = createAgyMemory(settings, agentDir);
      expect((await reopened.read(id))?.row.content).toContain("Repaired the orchard parser");

      const stateDir = join(root, "coordinator"), storePath = join(root, "activity.sqlite");
      let activityStore = new Store(storePath), activity: InstanceType<typeof AgyRuntime> | undefined;
      let activityWrites = 0;
      const errors: unknown[] = [];
      const priorToken = process.env.OMP_SUPERAGENT_GATEWAY_TOKEN;
      process.env.OMP_SUPERAGENT_GATEWAY_TOKEN = crypto.randomUUID();
      const bridge = await startCoordinatorTools({ stateDir }, {
        runtime: () => undefined, currentHead: () => null,
        currentAgy: target => {
          const live = activity?.live.get(target);
          return live && activity!.current(live) ? { target, generation: live.generation, sessionId: live.sessionId } : null;
        },
        memory: (_binding, operation, params) => operation === "status" ? reopened!.status()
          : operation === "search" ? reopened!.search(params.query!) : reopened!.read(params.id!),
        nativeServices: () => { throw new Error("Memory must not start an OMP HEAD"); },
        authorize: () => { throw new Error("A lane cannot acquire HEAD authority"); },
        health: () => ({ ready: true, engine: "agy", busy: false }), shutdown: async () => {},
      });
      const createActivity = () => new AgyRuntime(activityStore, new MessengerTransport(), {
        agyOptions: async (target, generation) => ({
          command: [process.execPath, "--no-env-file", join(import.meta.dir, "fixtures/agy-acp-peer.ts"), join(root, "acp.jsonl")],
          env: process.env, mcpServers: [bridge.agyMcp(target, generation)],
        }),
        agyMemory: { ...reopened!, remember: (text, metadata) => { activityWrites++; return reopened!.remember(text, metadata); } },
      }, () => {}, error => errors.push(error));
      const mcp = new Client({ name: "agy-native-memory-proof", version: "1" });
      try {
        const route = { platform: "discord" as const, accountId: "2", authorityId: "1", guildId: "3", channelId: "4", threadId: "5" };
        const source = { id: "agy-lane-activity", messageId: "original-message", route,
          text: "Inspect the pistachio transfer in this lane.", receivedAt: Date.now(), attachments: [] };
        activityStore.receive(source, null, { [`user-source:${source.id}`]: "true" });
        const lane = activityStore.createLane({ id: "memory-lane", engine: "agy", route, title: "Memory proof",
          cwd: otherCwd, repoRoot: null, brief: source.text, acceptance: [], model: null,
          modelReason: null, modelPreset: null, modelPresetSnapshot: null, workState: "open", runtimeState: "unloaded",
          sessionFile: "", sessionId: null, socketPath: "", generation: 0, pid: null,
          createdAt: Date.now(), lastActivityAt: Date.now(), result: null }, source.id);
        activity = createActivity();
        const live = await activity.open(lane.id, lane.generation, lane.cwd);
        activity.submit(live, activityStore.input(source.id)!, [{ type: "text", text: source.text }], false);
        await waitForNativeCondition(() => activityStore.input(source.id)?.state === "done", 3_000, "ACP activity did not settle");
        const record = activityStore.pendingAgyMemory()[0]!;
        expect(record).toMatchObject({ source: { id: source.id }, cwd: otherCwd, sessionId: live.sessionId,
          resultState: "internal-report", nativeStopReason: "end_turn" });
        expect(record.result).toContain("A fresh answer.");
        await activity.syncMemory();
        const receipt = JSON.parse(activityStore.getMeta(record.key)!);
        expect(receipt.state).toBe("stored");
        expect(typeof receipt.memoryId).toBe("string");
        expect(activityWrites).toBe(1);
        const mcpConfig = bridge.agyMcp(lane.id, lane.generation);
        await mcp.connect(new StdioClientTransport({ command: mcpConfig.command, args: mcpConfig.args,
          env: Object.fromEntries(mcpConfig.env.map(variable => [variable.name, variable.value])), stderr: "pipe" }));
        const _meta = { "antigravity.google/conversation_id": live.sessionId, "antigravity.google/root_conversation_id": live.sessionId };
        const found = await mcp.callTool({ name: "memory_search", arguments: { query: "pistachio transfer" }, _meta });
        expect(found.isError).not.toBe(true);
        expect(JSON.stringify(found.content)).toContain(receipt.memoryId);
        const read = CallToolResultSchema.parse(await mcp.callTool({ name: "memory_read", arguments: { id: receipt.memoryId }, _meta }));
        expect(read.isError).not.toBe(true);
        const block = read.content[0];
        if (!block || block.type !== "text") throw new Error("MCP did not return a memory record");
        const saved = JSON.parse(block.text);
        expect(saved).toMatchObject({ bank: config.retainBank, row: { source: "superagent-agy-activity", veracity: "unknown" } });
        expect(saved.row.content).toContain(source.text);
        expect(saved.row.content).toContain("A fresh answer.");
        expect(typeof saved.row.metadata_json === "string" ? JSON.parse(saved.row.metadata_json) : saved.row.metadata)
          .toMatchObject({ sourceId: source.id, inputId: source.id, target: lane.id, cwd: otherCwd,
            sessionId: live.sessionId, model: { provider: "agy", id: "agy-a" }, state: "done", nativeAcknowledged: true });
        expect((await native.get(receipt.memoryId))?.content).toContain("pistachio transfer");
        expect(await foreign.get(receipt.memoryId)).toBeNull();
        await mcp.close();
        await activity.stop();
        activityStore.close();
        activityStore = new Store(storePath);
        reopened = createAgyMemory(settings, agentDir);
        activity = createActivity();
        await activity.open(lane.id, lane.generation, lane.cwd, live.sessionId);
        await activity.syncMemory();
        expect(activityWrites).toBe(1);
        expect(activityStore.pendingAgyMemory()).toEqual([]);
        expect(JSON.parse(activityStore.getMeta(record.key)!)).toEqual(receipt);
        expect((await reopened.read(receipt.memoryId))?.row.content).toContain("A fresh answer.");
        const calls = (await fs.readFile(join(root, "acp.jsonl"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
        expect(calls.filter(call => call.method === "prompt")).toHaveLength(1);
        expect(calls.some(call => call.method === "resume")).toBe(true);
        expect(errors).toEqual([]);
      } finally {
        await mcp.close();
        await bridge.close();
        await activity?.stop();
        activityStore.close();
        if (priorToken === undefined) delete process.env.OMP_SUPERAGENT_GATEWAY_TOKEN;
        else process.env.OMP_SUPERAGENT_GATEWAY_TOKEN = priorToken;
      }

      for (const overrides of [
        { "mnemopi.embeddingModel": "BAAI/bge-base-en-v1.5" },
        { "mnemopi.noEmbeddings": true },
        { "models.offline": true },
        { "mnemopi.embeddingApiKey": "fixture-explicit-key" },
        { "mnemopi.embeddingApiUrl": "https://memory.example.invalid/v1" },
        { "mnemopi.embeddingApiUrl": "https://memory.example.invalid/openrouter.ai" },
      ]) {
        const candidate = createAgyMemory(settings.overlay({ "models.offline": false,
          "mnemopi.noEmbeddings": false, "mnemopi.embeddingModel": "openai/text-embedding-3-small", ...overrides }), agentDir, openrouterKey);
        try { expect((await candidate.status()).active).toBe(true); } finally { await candidate.close(); }
      }
      expect([keyFactoryCalls, resolverCalls]).toEqual([0, 0]);
      const apiSettings = settings.overlay({ "models.offline": false, "mnemopi.noEmbeddings": false,
        "mnemopi.embeddingModel": "openai/text-embedding-3-small" });
      process.env.MNEMOPI_EMBEDDING_API_KEY = "fixture-explicit-env-key";
      const explicitEnv = createAgyMemory(apiSettings, agentDir, openrouterKey);
      try { expect((await explicitEnv.status()).active).toBe(true); }
      finally { await explicitEnv.close(); delete process.env.MNEMOPI_EMBEDDING_API_KEY; }
      expect([keyFactoryCalls, resolverCalls]).toEqual([0, 0]);
      const apiMemory = createAgyMemory(apiSettings, agentDir, openrouterKey);
      try {
        expect((await apiMemory.status()).active).toBe(true);
        expect([keyFactoryCalls, resolverCalls]).toEqual([1, 0]);
        expect((await apiMemory.search("orchard parser")).items.some(item => item.id === id)).toBe(true);
        expect(resolverCalls).toBeGreaterThan(0);
      } finally { await apiMemory.close(); }
      expect(await fs.readFile(join(agentDir, "config.yml"), "utf8")).toBe(original);
    } finally {
      await Promise.all([memory.close(), disabled.close(), reopened?.close(), native.close(), shared.close(), foreign.close()]);
      settings.cancelPendingSaves();
      otherSettings.cancelPendingSaves();
    }
  }, 20_000);
}
