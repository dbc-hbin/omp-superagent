import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { Config } from "../src/config/config";
import type { Inbound } from "../src/contracts";
import { coordinatorHeadClient, startCoordinatorTools, type HeadBinding } from "../src/gateway/coordinator-tools";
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
  const server = await startCoordinatorTools(config, {
    runtime: () => runtime, currentHead: () => binding,
    nativeServices: selected => ({ sessionId: selected.sessionId,
      inspectModels: async (selectors, engine) => ({ selectors, engine, current: selected.engine }),
      initializePresets: async () => { throw new Error("Unexpected preset mutation"); } }),
    authorize: (name, _input, sessionId, agentKind) => { authorized.push({ name, sessionId, agentKind }); },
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

    const mcpConfig = server.agyHeadMcp(2);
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
    const count = authorized.length;
    await expect(native.call("tool", {}, "decision_list")).rejects.toThrow("ownership changed");
    expect(authorized).toHaveLength(count);
    binding = { engine: "agy", sessionId: "agy-native-c", epoch: 3 };
    const stale = await mcp.callTool({ name: "decision_list", arguments: {}, _meta: rootMeta });
    expect(stale.isError).toBe(true);
    expect(authorized).toHaveLength(count);
    server.revokeAgyHeadMcp(2);
    const revoked = await mcp.callTool({ name: "decision_list", arguments: {} });
    expect(JSON.stringify(revoked.content)).toContain("authentication");
  } finally {
    await mcp?.close();
    await server.close();
    await runtime.stop();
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
