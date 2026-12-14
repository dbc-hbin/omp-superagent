import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { Config } from "../src/config/config";
import type { Inbound } from "../src/contracts";
import { coordinatorHeadClient, startCoordinatorTools, type AgyMemoryBinding, type HeadBinding } from "../src/gateway/coordinator-tools";
import { gatewayCall } from "../src/gateway/gateway-protocol";
import { Superagent } from "../src/runtime/controller";
import { ResultAttachments } from "../src/runtime/result-attachments";
import { Store } from "../src/storage/store";
import { RecordingMessenger } from "./fixtures/recording-messenger";

test("one coordinator serves native and MCP tools while rejecting child and stale HEAD authority", async () => {
  const directory = await mkdtemp("/tmp/sa-coordinator-tools-");
  const config: Config = { path: join(directory, "config.json"), stateDir: directory, headCwd: directory,
    command: [process.execPath], maxHosts: 3, maxSubagents: 6, idleMs: 60_000,
    discord: { tokenEnv: "TEST_DISCORD_TOKEN", ownerId: "1", allowedGuildIds: ["3"], allowedChannelIds: ["4"] } };
  const store = new Store(join(directory, "coordination.sqlite"));
  const runtime = new Superagent(config, store, new class extends RecordingMessenger {
    async openAttachment(): Promise<never> { throw new Error("Unexpected attachment read"); }
  }(), "unused-extension.ts");
  const priorToken = process.env.OMP_SUPERAGENT_GATEWAY_TOKEN;
  const token = crypto.randomUUID();
  process.env.OMP_SUPERAGENT_GATEWAY_TOKEN = token;
  let binding: HeadBinding | null = { engine: "omp", sessionId: "omp-head-a", epoch: 1, pid: process.pid };
  const authorized: { name: string; sessionId: string; agentKind?: string }[] = [];
  const authorizing = Promise.withResolvers<void>(), releaseAuthorization = Promise.withResolvers<void>();
  let pauseAuthorization = false, nativeServicesCalls = 0;
  const server = await startCoordinatorTools(config, {
    runtime: () => runtime, currentHead: () => binding,
    nativeServices: selected => { nativeServicesCalls++; return { sessionId: selected.sessionId,
      inspectModels: async (selectors, engine) => ({ selectors, engine, current: selected.engine }),
      initializePresets: async () => { throw new Error("Unexpected preset mutation"); } }; },
    authorize: async (name, _input, sessionId, agentKind) => {
      authorized.push({ name, sessionId, agentKind });
      if (pauseAuthorization) { authorizing.resolve(); await releaseAuthorization.promise; }
    },
    health: () => ({ ready: binding !== null, engine: binding?.engine ?? "omp", sessionId: binding?.sessionId, busy: false }),
    shutdown: async () => {},
  });
  let mcp: Client | undefined;
  try {
    expect((await gatewayCall<{ coordinatorPid: number }>(server.socketPath, "/health", undefined, { token })).coordinatorPid).toBe(process.pid);
    await expect(gatewayCall(server.socketPath, "/health", undefined, { token: "wrong" })).rejects.toThrow("authentication");
    expect(() => coordinatorHeadClient(config, { sessionId: "omp-head-a", pid: process.pid, agentKind: "subagent" })).toThrow("restricted");
    const wrong = coordinatorHeadClient(config, { sessionId: "other-session", pid: process.pid, agentKind: "main" });
    await expect(wrong.call("tool", {}, "decision_list")).rejects.toThrow("current native HEAD");
    const native = coordinatorHeadClient(config, { sessionId: "omp-head-a", pid: process.pid, agentKind: "main" });
    const nativeResult = await native.call<{ content: { text: string }[] }>("tool", { selectors: ["model with spaces"], engine: "omp" }, "lane_models");
    expect(JSON.parse(nativeResult.content[0]!.text)).toEqual({ selectors: ["model with spaces"], engine: "omp", current: "omp" });
    await native.call("authorize", {}, "read", "subagent");
    expect(authorized.at(-1)).toEqual({ name: "read", sessionId: "omp-head-a", agentKind: "subagent" });

    const mcpConfig = server.agyMcp("main", 2);
    const capability = mcpConfig.env.find(variable => variable.name === "OMP_SUPERAGENT_COORDINATOR_CAPABILITY")!.value;
    expect(capability).not.toBe(token);
    await expect(gatewayCall(server.socketPath, "/shutdown", {}, { token: capability })).rejects.toThrow("endpoint");
    binding = null;
    mcp = new Client({ name: "coordinator-proof", version: "1" });
    await mcp.connect(new StdioClientTransport({ command: mcpConfig.command, args: mcpConfig.args,
      env: Object.fromEntries(mcpConfig.env.map(variable => [variable.name, variable.value])), stderr: "pipe" }));
    const catalog = await mcp.listTools();
    expect(catalog.tools.some(tool => tool.name === "lane_start")).toBe(true);
    expect(catalog.tools.some(tool => tool.name === "lane_message")).toBe(true);
    expect(catalog.tools.some(tool => tool.name === "result_attach")).toBe(true);
    const unbound = await mcp.callTool({ name: "decision_list", arguments: {} });
    expect(unbound.isError).toBe(true);
    expect(JSON.stringify(unbound.content)).toContain("not bound");
    binding = { engine: "agy", sessionId: "agy-native-b", epoch: 2 };
    const rootMeta = { "antigravity.google/conversation_id": "agy-native-b", "antigravity.google/root_conversation_id": "agy-native-b" };
    const beforeAgy = authorized.length;
    for (const _meta of [undefined, { ...rootMeta, "antigravity.google/conversation_id": "child" },
      { ...rootMeta, "antigravity.google/root_conversation_id": "another-root" }]) {
      const denied = await mcp.callTool({ name: "lane_models", arguments: { native: rootMeta, _meta: rootMeta }, ...(_meta ? { _meta } : {}) });
      expect(denied.isError).toBe(true);
      expect(JSON.stringify(denied.content)).toContain("native root");
      expect(authorized).toHaveLength(beforeAgy);
    }
    const result = await mcp.callTool({ name: "lane_models", arguments: { selectors: ["AGY model"], engine: "agy" }, _meta: rootMeta });
    expect(result.isError).not.toBe(true);
    expect(JSON.stringify(result.content)).toContain("AGY model");
    expect(authorized.at(-1)?.sessionId).toBe("agy-native-b");
    const unavailable = await mcp.callTool({ name: "memory_status", arguments: {}, _meta: rootMeta });
    expect(unavailable.isError).toBe(true);
    expect(JSON.stringify(unavailable.content)).toContain("memory service is unavailable");
    const count = authorized.length;
    await expect(native.call("tool", {}, "decision_list")).rejects.toThrow("ownership changed");
    expect(authorized).toHaveLength(count);
    binding = { engine: "agy", sessionId: "agy-native-c", epoch: 3 };
    const stale = await mcp.callTool({ name: "decision_list", arguments: {}, _meta: rootMeta });
    expect(stale.isError).toBe(true);
    expect(authorized).toHaveLength(count);
    binding = { engine: "agy", sessionId: "agy-native-b", epoch: 2 };
    pauseAuthorization = true;
    const beforeRevoke = nativeServicesCalls;
    const queued = mcp.callTool({ name: "lane_models", arguments: {}, _meta: rootMeta });
    await authorizing.promise;
    server.revokeAgyMcp("main");
    releaseAuthorization.resolve();
    const queuedResult = await queued;
    expect(queuedResult.isError).toBe(true);
    expect(JSON.stringify(queuedResult.content)).toContain("capability was revoked");
    expect(nativeServicesCalls).toBe(beforeRevoke);
    const revoked = await mcp.callTool({ name: "decision_list", arguments: {} });
    expect(JSON.stringify(revoked.content)).toContain("authentication");
  } finally {
    releaseAuthorization.resolve();
    await mcp?.close();
    await server.close();
    await runtime.stop();
    if (priorToken === undefined) delete process.env.OMP_SUPERAGENT_GATEWAY_TOKEN;
    else process.env.OMP_SUPERAGENT_GATEWAY_TOKEN = priorToken;
    await rm(directory, { recursive: true, force: true });
  }
});

test("AGY HEAD and lane memory use the same scoped MCP while lanes cannot acquire manager authority", async () => {
  const directory = await mkdtemp("/tmp/sa-agy-memory-tools-");
  const priorToken = process.env.OMP_SUPERAGENT_GATEWAY_TOKEN;
  process.env.OMP_SUPERAGENT_GATEWAY_TOKEN = crypto.randomUUID();
  const bindings = new Map<string, AgyMemoryBinding>([
    ["main", { target: "main", generation: 2, sessionId: "agy-head" }],
    ["lane-a", { target: "lane-a", generation: 7, sessionId: "agy-lane" }],
  ]);
  const reads: { target: string; operation: string; query?: string; id?: string }[] = [];
  const authorized: string[] = [];
  const entered = Promise.withResolvers<void>(), delayed = Promise.withResolvers<unknown>();
  const server = await startCoordinatorTools({ stateDir: directory }, {
    runtime: () => undefined,
    currentHead: () => {
      const head = bindings.get("main");
      return head ? { engine: "agy", sessionId: head.sessionId, epoch: head.generation } : null;
    },
    currentAgy: target => bindings.get(target) ?? null,
    memory: async (binding, operation, params) => {
      const result = { target: binding.target, operation, ...params };
      reads.push(result);
      if (params.query === "delayed") { entered.resolve(); return delayed.promise; }
      return result;
    },
    nativeServices: () => { throw new Error("Memory must not start or call an OMP HEAD"); },
    authorize: name => { authorized.push(name); },
    health: () => ({ ready: true, engine: "agy", busy: false }), shutdown: async () => {},
  });
  const head = new Client({ name: "agy-head-memory-proof", version: "1" });
  const lane = new Client({ name: "agy-lane-memory-proof", version: "1" });
  const metadata = (id: string) => ({ "antigravity.google/conversation_id": id, "antigravity.google/root_conversation_id": id });
  const connect = async (client: Client, target: string, generation: number) => {
    const config = server.agyMcp(target, generation);
    await client.connect(new StdioClientTransport({ command: config.command, args: config.args,
      env: Object.fromEntries(config.env.map(variable => [variable.name, variable.value])), stderr: "pipe" }));
  };
  try {
    await connect(head, "main", 2);
    await connect(lane, "lane-a", 7);
    const memoryNames = ["memory_status", "memory_search", "memory_read"];
    expect((await lane.listTools()).tools.map(tool => tool.name)).toEqual(memoryNames);
    const headNames = (await head.listTools()).tools.map(tool => tool.name);
    for (const name of [...memoryNames, "lane_start", "result_attach"]) expect(headNames).toContain(name);
    const status = await head.callTool({ name: "memory_status", arguments: {}, _meta: metadata("agy-head") });
    expect(status.isError).not.toBe(true);
    expect(authorized).toEqual(["memory_status"]);
    const query = "AGY 작업 기록\nspaces remain intact";
    const search = await lane.callTool({ name: "memory_search", arguments: { query }, _meta: metadata("agy-lane") });
    expect(search.isError).not.toBe(true);
    expect(reads.at(-1)).toEqual({ target: "lane-a", operation: "search", query });
    const read = await lane.callTool({ name: "memory_read", arguments: { id: "memory-id" }, _meta: metadata("agy-lane") });
    expect(read.isError).not.toBe(true);
    expect(reads.at(-1)).toEqual({ target: "lane-a", operation: "read", id: "memory-id" });
    expect(authorized).toEqual(["memory_status"]);
    const count = reads.length;
    for (const _meta of [undefined, metadata("agy-head"), { ...metadata("agy-lane"), "antigravity.google/conversation_id": "child" }]) {
      const result = await lane.callTool({ name: "memory_search", arguments: { query: "forged", native: metadata("agy-lane") }, ...(_meta ? { _meta } : {}) });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain("native root");
    }
    for (const [name, args] of [["memory_search", { query: "   " }], ["memory_search", { query: "x".repeat(4097) }],
      ["memory_read", { id: "x".repeat(257) }], ["memory_status", { target: "main" }]] as const) {
      const result = await lane.callTool({ name, arguments: args, _meta: metadata("agy-lane") });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain("Invalid arguments");
    }
    const manager = await lane.callTool({ name: "lane_start", arguments: {}, _meta: metadata("agy-lane") });
    expect(manager.isError).toBe(true);
    expect(JSON.stringify(manager.content)).toContain("only access memory");
    expect(reads).toHaveLength(count);
    const originalHead = bindings.get("main")!;
    bindings.delete("main");
    expect((await lane.callTool({ name: "memory_status", arguments: {}, _meta: metadata("agy-lane") })).isError).not.toBe(true);
    bindings.set("main", originalHead);
    const pending = lane.callTool({ name: "memory_search", arguments: { query: "delayed" }, _meta: metadata("agy-lane") });
    await entered.promise;
    bindings.set("lane-a", { target: "lane-a", generation: 8, sessionId: "next-agy-lane" });
    delayed.resolve({ content: "must-not-leak-after-session-change" });
    const stale = await pending;
    expect(stale.isError).toBe(true);
    expect(JSON.stringify(stale.content)).not.toContain("must-not-leak-after-session-change");
    server.revokeAgyMcp("lane-a");
    const revoked = await lane.callTool({ name: "memory_status", arguments: {}, _meta: metadata("agy-lane") });
    expect(JSON.stringify(revoked.content)).toContain("authentication");
    expect((await head.callTool({ name: "memory_status", arguments: {}, _meta: metadata("agy-head") })).isError).not.toBe(true);
  } finally {
    delayed.resolve(null);
    await Promise.allSettled([head.close(), lane.close()]);
    await server.close();
    if (priorToken === undefined) delete process.env.OMP_SUPERAGENT_GATEWAY_TOKEN;
    else process.env.OMP_SUPERAGENT_GATEWAY_TOKEN = priorToken;
    await rm(directory, { recursive: true, force: true });
  }
});

test("AGY result attachments use the existing native snapshot and original-topic ledger without an OMP session file", async () => {
  const directory = await realpath(await mkdtemp("/tmp/sa-agy-result-"));
  const stateDir = join(directory, "state"), cwd = join(directory, "workspace");
  await Promise.all([mkdir(stateDir, { mode: 0o700 }), mkdir(cwd)]);
  const config: Config = { path: join(directory, "config.json"), stateDir, headCwd: cwd,
    command: [process.execPath], maxHosts: 3, maxSubagents: 6, idleMs: 60_000,
    discord: { tokenEnv: "TEST_DISCORD_TOKEN", ownerId: "1", allowedGuildIds: ["3"], allowedChannelIds: ["4"] } };
  const store = new Store(join(stateDir, "coordination.sqlite"));
  let woken = 0;
  const attachments = new ResultAttachments(config, store, {
    headSessionFile: () => { throw new Error("AGY must not borrow an OMP session file"); },
    wakeOutputs: () => { woken++; }, report: error => { throw error; },
  });
  try {
    await writeFile(join(cwd, "answer.txt"), "Verified local result.");
    const source: Inbound = { id: "discord:2:42:original", messageId: "42", text: "attach: answer.txt\nSend this result.",
      route: { platform: "discord", accountId: "2", authorityId: "1", guildId: "3", channelId: "4", threadId: null },
      receivedAt: Date.now(), attachments: [] };
    store.receive(source, "main", { [`user-source:${source.id}`]: "true", [`steering-owner:${source.id}`]: source.id,
      "head:engine": "agy", "main:sessionId": "native-agy-head", "main:generation": "7" });
    store.submit(source.id, "native-acp-request", 7);
    const input = store.input(source.id)!;
    const run = { id: "main", sessionId: "native-agy-head", generation: 7, input, cancelling: false, driver: { busy: true },
      admitted: new Map([[input.requestId!, { input }]]) };
    const admission = { binding: { source: input, input, outputSourceId: source.id, route: source.route }, canPublish: () => true };
    const intent = { engine: "agy" as const, sessionId: run.sessionId, generation: 7,
      sourceId: source.id, path: "answer.txt", toolCallId: "mcp:native-agy-head:7:3" };
    expect(() => attachments.queueAgy(run, { ...intent, path: "other.txt" }, admission)).toThrow("exact result file");
    expect(() => attachments.queueAgy(run, { ...intent, sessionId: "old-session" }, admission)).toThrow("current native AGY");
    expect(() => attachments.queueAgy(run, intent, admission)).toThrow("original native request");
    expect(store.output(`result-attachment:${source.id}`)).toBeNull();
    store.setMeta(`agy:request:${source.id}`, JSON.stringify({ sessionId: run.sessionId, generation: 7, requestId: input.requestId }));
    expect(attachments.queueAgy(run, intent, admission)).toContain("durably queued");
    const output = store.output(`result-attachment:${source.id}`)!;
    expect(output.route).toEqual(source.route);
    expect(output.resultAttachment).toMatchObject({ engine: "agy", sessionId: run.sessionId, generation: 7,
      inputId: source.id, sourceId: source.id, requestId: input.requestId, toolCallId: intent.toolCallId });
    expect(output.resultAttachment?.sessionFile).toBeUndefined();
    expect(output.resultAttachment?.payload).toHaveProperty("snapshotId");
    expect(attachments.queueAgy(run, intent, admission)).toContain("no new attempt");
    expect(store.output(output.id)?.resultAttachment).toEqual(output.resultAttachment);
    expect(woken).toBe(1);
    expect(() => attachments.queueAgy({ ...run, generation: 8 }, intent, admission)).toThrow("current native AGY");
  } finally { store.close(); await rm(directory, { recursive: true, force: true }); }
});
