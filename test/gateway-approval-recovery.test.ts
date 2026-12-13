import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import { type Config, hostPaths } from "../src/config/config";
import type { Approval, DialogResponse, Inbound } from "../src/contracts";
import { createGatewayMessenger } from "../src/gateway/gateway-client";
import { gatewayPaths } from "../src/gateway/gateway-protocol";
import type { GatewayStatus } from "../src/gateway/gateway-wire";
import { Superagent } from "../src/runtime/controller";
import type { RuntimeHost, RuntimeState } from "../src/runtime/native-frames";
import { Store } from "../src/storage/store";
import type { DownloadMessenger } from "./fixtures/inbound-attachments";
import { GatewayServer } from "./oracles/bun-gateway/gateway-server";
import { GatewayStore } from "./oracles/bun-gateway/gateway-store";

// Native transport suites prove card authorization and durable admission.
// This boundary proves the TypeScript runtime consumes that admitted answer.
class ApprovalHost implements RuntimeHost {
  readonly responses: Array<{ id: string; response: DialogResponse }> = [];
  readonly exited = Promise.withResolvers<void>().promise;
  readonly state: RuntimeState;

  constructor(sessionFile: string, sessionId: string, pending: Record<string, unknown>[] = []) {
    const model = { provider: "fixture", id: "chat" };
    this.state = {
      sessionFile, sessionId, hostPid: process.pid, model, laneModelAvailable: model, journalCursorVersion: 1,
      settingsScope: "session", isSettled: pending.length === 0, isStreaming: false,
      hasOwnedRunningWork: false, pendingUiRequests: pending,
    };
  }

  readonly client = {
    getState: async () => structuredClone(this.state),
    abortAndRestoreQueue: async () => { throw new Error("Recovery must not abort native work"); },
    getSubagents: async () => [],
    cancelSubagent: async () => { throw new Error("Recovery must not cancel native children"); },
  };

  async request(command: Record<string, unknown>): Promise<unknown> {
    if (command.type === "get_journal_cursor") return { success: true, data: { leafId: null } };
    if (command.type === "get_available_models")
      return { success: true, data: { models: [{ ...this.state.model, kind: "chat" }] } };
    throw new Error(`Unexpected recovery command: ${command.type}`);
  }

  uiResponse(id: string, response: DialogResponse): void {
    this.responses.push({ id, response });
    this.state.pendingUiRequests = this.state.pendingUiRequests!.filter(frame => frame.id !== id);
  }

  onFrame(): () => void { return () => {}; }
  async close(): Promise<void> {}
}

async function eventually(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 4000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("Gateway approval recovery timed out");
    await new Promise<void>(resolve => setImmediate(resolve));
  }
}

test("Gateway IPC replays a detached head's exact native approval answer once after reconciliation", async () => {
  const root = await mkdtemp(join(await realpath("/tmp"), "oga-"));
  const config: Config = {
    path: join(root, "config.json"), stateDir: root, headCwd: root, command: [process.execPath],
    maxHosts: 2, maxSubagents: 4, idleMs: 60_000,
    telegram: { tokenEnv: "TELEGRAM_TEST_TOKEN", ownerId: "42", allowedChatIds: ["-100"] },
  };
  const gateway = new GatewayStore(root);
  const errors: unknown[] = [];
  const presented: Approval[] = [];
  const dismissed: Approval[] = [];
  const unsupported = async (): Promise<never> => { throw new Error("Unexpected fixture messenger effect"); };
  const messenger: DownloadMessenger = {
    start: async () => {}, stop: async () => {}, send: unsupported, createThread: unsupported,
    openAttachment: unsupported, assertRoute: () => {}, fetchAfter: async () => [],
    showApproval: async approval => { presented.push(structuredClone(approval)); return approval.remoteId ?? "123"; },
    dismissApproval: async approval => { dismissed.push(structuredClone(approval)); },
  };
  const server = new GatewayServer({
    socketPath: gatewayPaths(config).socketPath, store: gateway, messenger,
    downloadAttachment: messenger.openAttachment,
    authorizeHead: async pid => { if (pid !== process.pid) throw new Error("Foreign fixture head"); },
    status: (): GatewayStatus => ({
      gateway: { pid: process.pid, ready: true, admissionReady: server.ready, pendingEvents: gateway.pending(), stopping: false },
      head: { pid: process.pid, ready: server.headReady, connected: server.connected,
        socketPath: hostPaths(config, "main").socketPath, error: null },
    }),
    stop: async () => {}, onError: error => errors.push(error),
  });
  let runtime: Superagent | undefined;
  let headStore: Store | undefined;
  try {
    await mkdir(join(root, "run"), { mode: 0o700 });
    await server.listen();
    headStore = new Store(join(root, "coordination.sqlite"));
    const route = {
      platform: "telegram" as const, accountId: "900", authorityId: "42", guildId: null,
      channelId: "42", threadId: null, topicId: "original-logical-topic",
    };
    const source: Inbound = { id: "original-source", messageId: "1", route, text: "Original task", receivedAt: 100, attachments: [] };
    headStore.receive(source, null);
    const paths = hostPaths(config, "lane");
    headStore.createLane({
      id: "lane", title: "Original lane", route, cwd: root, repoRoot: null,
      brief: "Original task", acceptance: [], model: { provider: "fixture", id: "chat" },
      modelReason: "Explicit fixture model", modelPreset: null, modelPresetSnapshot: null,
      workState: "open", runtimeState: "running", sessionFile: paths.sessionFile,
      sessionId: "session-lane", socketPath: paths.socketPath, generation: 3, pid: process.pid,
      createdAt: 100, lastActivityAt: 100, result: null,
    }, source.id);
    headStore.settle(source.id, "done");
    const request = { type: "extension_ui_request", id: "original-native-request", method: "input", title: "Exact answer" };
    const lane = new ApprovalHost(paths.sessionFile, "session-lane", [request]);
    const main = new ApprovalHost(hostPaths(config, "main").sessionFile, "session-main");
    const createHead = (ledger: Store) => {
      const saved = process.env.OMP_SUPERAGENT_GATEWAY_TOKEN;
      process.env.OMP_SUPERAGENT_GATEWAY_TOKEN = gateway.token();
      let client;
      try { client = createGatewayMessenger(config); }
      finally {
        if (saved === undefined) delete process.env.OMP_SUPERAGENT_GATEWAY_TOKEN;
        else process.env.OMP_SUPERAGENT_GATEWAY_TOKEN = saved;
      }
      return new Superagent(config, ledger, client, join(root, "unused-extension.ts"), error => errors.push(error), {
        connect: async path => {
          if (path === paths.socketPath) return lane;
          if (path === hostPaths(config, "main").socketPath) return main;
          throw new Error("Unexpected native endpoint");
        },
        startHost: async () => { throw new Error("Recovery must adopt the original native hosts"); },
      });
    };
    runtime = createHead(headStore);
    await runtime.start();
    await eventually(() => server.headReady && gateway.pending() === 0);
    const original = headStore.approvals("lane")[0]!;
    expect(original.remoteId).toBe("123");
    await runtime.stop();
    runtime = undefined;
    headStore = undefined;
    await eventually(() => !server.connected);

    const response = { value: "  exact queued answer\nwith original whitespace  " };
    const answer = { kind: "answer" as const, approvalId: original.id, response, route };
    gateway.admit(answer);
    server.deliver();
    expect(gateway.next()?.event).toEqual(answer);
    expect(lane.state.pendingUiRequests).toEqual([request]);
    expect(lane.responses).toEqual([]);

    headStore = new Store(join(root, "coordination.sqlite"));
    runtime = createHead(headStore);
    await runtime.start();
    await eventually(() => gateway.pending() === 0);
    expect(lane.responses).toEqual([{ id: request.id, response }]);
    expect(lane.state.pendingUiRequests).toEqual([]);
    expect(headStore.approval(original.id)).toMatchObject({ state: "answered", generation: 3, route, remoteId: "123" });
    expect(presented.length).toBeGreaterThan(0);
    for (const card of presented)
      expect(card).toMatchObject({ id: original.id, requestId: request.id, generation: 3, route });
    expect(dismissed.at(-1)).toMatchObject({ id: original.id, remoteId: "123", state: "answered" });

    gateway.admit(answer);
    server.deliver();
    expect(gateway.pending()).toBe(0);
    expect(lane.responses).toEqual([{ id: request.id, response }]);
    expect(headStore.input(source.id)).toMatchObject({ state: "done", route });
    expect(headStore.inputs()).toEqual([]);
    expect(errors).toEqual([]);
  } finally {
    if (runtime) await runtime.stop();
    else headStore?.close();
    await server.close();
    gateway.close();
    await rm(root, { recursive: true, force: true });
  }
});
