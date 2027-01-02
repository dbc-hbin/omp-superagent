import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { RpcCommandError, type RpcAvailableCommandsUpdateListener, type RpcSessionEventListener,
  type RpcSubagentLifecycleListener, type RpcSubagentProgressListener } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import { RpcEntriesCursorError, selectRpcEntries } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-compat";
import { MAX_RPC_MESSAGE_PAGE_BYTES } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-messages";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import type { Approval, DialogResponse, LaneModel, Messenger, OutputRecord, Route } from "../../src/contracts";
import { DeliveryError } from "../../src/messaging/delivery";
import { successful, type RuntimeHost, type RuntimeState } from "../../src/runtime/native-frames";

export const executionModel: LaneModel = { provider: "fixture", id: "capable" };
export const otherModel: LaneModel = { provider: "fixture", id: "efficient" };

interface Prompt { id: string; command: Record<string, unknown> }

// This fake supplies only the native boundaries used below; installed-OMP
// integration tests own native protocol, journal, recovery and model semantics.
export class HostTransport implements RuntimeHost {
  readonly listeners = new Set<(frame: Record<string, unknown>) => void>();
  readonly prompts: Prompt[] = [];
  readonly commands: Record<string, unknown>[] = [];
  readonly responses: Array<{ id: string; response: DialogResponse }> = [];
  readonly cancelled: string[] = [];
  readonly completion = Promise.withResolvers<void>();
  readonly exited = this.completion.promise;
  private readonly promptWaiters: Array<{ count: number; resolve(): void }> = [];
  beforePrompt?: () => void;
  beforeEntries?: () => Promise<void> | void;
  afterEntries?: () => Promise<void> | void;
  entries: SessionEntry[] = [];
  children: Array<{ id: string }> = [];
  subscription: "off" | "progress" | "events" = "off";
  abortCount = 0;
  state: RuntimeState;

  constructor(sessionFile: string, sessionId: string, model: LaneModel = executionModel) {
    this.state = {
      sessionFile, sessionId, instanceKey: crypto.randomUUID(), journalCursorVersion: 1,
      model, settingsScope: "session", thinkingLevel: "high", configuredThinkingLevel: "high",
      thinkingLevels: ["off", "minimal", "high"],
      modelSettings: { modelRoles: { default: "fixture/capable", smol: "fixture/efficient" }, defaultThinkingLevel: Effort.High },
      contextUsage: { tokens: 321, contextWindow: 200_000, percent: 0.1605 },
      hostPid: process.pid, isSettled: true, isStreaming: false, isCompacting: false,
      queuedMessageCount: 0, hasPendingAsyncWork: false, hasOwnedRunningWork: false,
      pendingUiRequests: [], goal: null,
    };
  }

  client = {
    onSessionEvent: (listener: RpcSessionEventListener) => this.onFrame(frame => {
      if (typeof frame.type === "string") listener(frame as Parameters<RpcSessionEventListener>[0]);
    }),
    onPromptResult: (listener: (result: { sessionSettled: boolean }) => void) => this.onFrame(frame => {
      if (frame.type === "prompt_result" && typeof frame.sessionSettled === "boolean")
        listener({ sessionSettled: frame.sessionSettled });
    }),
    onSessionSettled: (listener: () => void) => this.onFrame(frame => {
      if (frame.type === "session_settled") listener();
    }),
    onSubagentLifecycle: (listener: RpcSubagentLifecycleListener) => this.onFrame(frame => {
      if (frame.type === "subagent_lifecycle") listener(frame.payload as Parameters<RpcSubagentLifecycleListener>[0]);
    }),
    onSubagentProgress: (listener: RpcSubagentProgressListener) => this.onFrame(frame => {
      if (frame.type === "subagent_progress") listener(frame.payload as Parameters<RpcSubagentProgressListener>[0]);
    }),
    onAvailableCommandsUpdate: (listener: RpcAvailableCommandsUpdateListener) => this.onFrame(frame => {
      if (frame.type === "available_commands_update") listener(frame.commands as Parameters<RpcAvailableCommandsUpdateListener>[0]);
    }),
    goal: async (op: "pause") => successful(await this.request({ type: "goal", op }), "goal"),
    setModel: async (provider: string, modelId: string) => {
      const result = await this.request({ type: "set_model", provider, modelId });
      return successful(result, "set_model") as { provider: string; id: string };
    },
    getEntries: async (since?: string) => {
      await this.beforeEntries?.();
      const entries = structuredClone(this.entries);
      const source = {
        getEntriesView: () => entries,
        getLeafId: () => entries.at(-1)?.id ?? null,
      };
      let selected;
      try {
        selected = selectRpcEntries(source, { since }, MAX_RPC_MESSAGE_PAGE_BYTES);
      } catch (error) {
        if (!(error instanceof RpcEntriesCursorError)) throw error;
        throw new RpcCommandError(error.message, "get_entries", error.code);
      }
      if (selected.truncated) throw new Error("Unpaged fixture journal unexpectedly truncated");
      await this.afterEntries?.();
      return { entries: selected.entries, leafId: selected.leafId };
    },
    setSubagentSubscription: async (level: typeof this.subscription) => this.subscription = level,
    getSessionStats: async () => ({
      sessionId: this.state.sessionId, toolCalls: 0, cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    }),
    getAvailableCommands: async () => [],
    getAvailableModels: async () => {
      const { models } = successful(await this.request({ type: "get_available_models" }), "get_available_models");
      if (!Array.isArray(models)) throw new Error("Missing fixture catalog");
      return models;
    },
    getModelPicker: async () => {
      const rows = [executionModel, otherModel].map(model => ({ ...model, name: model.id }));
      return { rows, recent: 0, total: rows.length };
    },
    getState: async (): Promise<RuntimeState> => ({
      ...structuredClone(this.state),
      laneModelAvailable: [executionModel, otherModel].find(model =>
        model.provider === this.state.model?.provider && model.id === this.state.model?.id) ?? null,
    }),
    abortAndRestoreQueue: async () => {
      this.abortCount++;
      Object.assign(this.state, { isStreaming: false, isSettled: true, isCompacting: false, queuedMessageCount: 0 });
      return { steering: [{ text: "withdrawn secret input" }], followUp: [] };
    },
    getSubagents: async () => this.children,
    cancelSubagent: async (id: string) => { this.cancelled.push(id); },
  };

  async request(command: Record<string, unknown>, id?: string): Promise<unknown> {
    this.commands.push(command);
    if (command.type === "get_available_models")
      return { success: true, data: { models: [executionModel, otherModel] } };
    if (command.type === "get_journal_cursor") return { success: true, data: { leafId: null } };
    if (command.type === "set_model" || command.type === "set_lane_model") {
      this.state.model = { provider: String(command.provider), id: String(command.modelId) };
      return { success: true, data: this.state.model };
    }
    if (command.type === "prompt") {
      if (!id) throw new Error("Missing persisted request identity");
      this.prompts.push({ id, command });
      for (const waiter of this.promptWaiters) if (this.prompts.length >= waiter.count) waiter.resolve();
      this.beforePrompt?.();
      Object.assign(this.state, { isSettled: false, isStreaming: true });
      this.emit({ type: "agent_start" });
      return { success: true, data: { agentInvoked: true } };
    }
    if (command.type === "goal") {
      if (this.state.goal?.goal && command.op === "pause")
        this.state.goal = { enabled: false, mode: "active", goal: { ...this.state.goal.goal, status: "paused" } };
      else this.state.goal = null;
      return { success: true, data: {} };
    }
    if (command.type === "shutdown_host") { this.completion.resolve(); return { success: true }; }
    throw new Error("Unexpected native command: " + command.type);
  }

  uiResponse(id: string, response: DialogResponse): void {
    this.responses.push({ id, response });
    this.state.pendingUiRequests = this.state.pendingUiRequests?.filter(frame => frame.id !== id);
    this.emit({ type: "extension_ui_request", method: "cancel", targetId: id });
  }
  onFrame(listener: (frame: Record<string, unknown>) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
  async close(): Promise<void> { this.completion.resolve(); }
  emit(frame: Record<string, unknown>): void { for (const listener of this.listeners) listener(frame); }
  complete(text: string, index = this.prompts.length - 1): void {
    const prompt = this.prompts[index];
    if (!prompt) throw new Error(`No submitted fixture prompt at index ${index}`);
    Object.assign(this.state, { isStreaming: false, isSettled: true });
    this.emit({ type: "message_end", message: { role: "assistant", provider: this.state.model?.provider,
      model: this.state.model?.id, stopReason: "stop", content: [{ type: "text", text }] } });
    this.emit({ type: "prompt_result", id: prompt.id, agentInvoked: true, status: "completed", sessionSettled: true });
    this.emit({ type: "session_settled" });
  }
  whenPrompts(count: number): Promise<void> {
    if (this.prompts.length >= count) return Promise.resolve();
    const ready = Promise.withResolvers<void>();
    this.promptWaiters.push({ count, resolve: () => ready.resolve() });
    return ready.promise;
  }
}

type Handlers = Parameters<Messenger["start"]>[0];
export class MessengerTransport implements Messenger {
  handlers?: Handlers;
  publishDashboard?: Messenger["publishDashboard"];
  readonly sent: OutputRecord[] = [];
  readonly attempted: OutputRecord[] = [];
  readonly shown = new Map<string, Approval>();
  readonly threads: Route[] = [];
  private readonly sendWaiters: Array<{ count: number; resolve(): void }> = [];
  private readonly approvalWaiters: Array<() => void> = [];
  sendError?: Error;
  assertRoute: Messenger["assertRoute"] = (source, purpose) => {
    if (purpose !== "bound-work" || source.accountId !== "2")
      throw new DeliveryError("Fixture adapter cannot attest that route", "rejected");
  };
  openAttachment: Messenger["openAttachment"] = async () => { throw new Error("No attachment is authorized"); };
  async start(handlers: Handlers): Promise<void> { this.handlers = handlers; }
  async send(output: OutputRecord): Promise<string> {
    if (!this.handlers) throw new Error("Messenger has not started");
    this.attempted.push(output);
    if (this.sendError) throw this.sendError;
    this.sent.push(output);
    for (const waiter of this.sendWaiters) if (this.sent.length >= waiter.count) waiter.resolve();
    return "remote-" + output.id;
  }
  async showApproval(approval: Approval): Promise<string> {
    this.shown.set(approval.id, approval);
    for (const resolve of this.approvalWaiters.splice(0)) resolve();
    return approval.remoteId ?? "card-" + approval.id;
  }
  async dismissApproval(_approval: Approval): Promise<void> {}
  async createThread(route: Route): Promise<Route> {
    const created = { ...route, threadId: String(900 + this.threads.length) };
    this.threads.push(created);
    return created;
  }
  fetchAfter: Messenger["fetchAfter"] = async () => [];
  async stop(): Promise<void> { this.handlers = undefined; }
  whenSent(count: number): Promise<void> {
    if (this.sent.length >= count) return Promise.resolve();
    const ready = Promise.withResolvers<void>();
    this.sendWaiters.push({ count, resolve: () => ready.resolve() });
    return ready.promise;
  }
  whenApproval(): Promise<void> {
    if (this.shown.size) return Promise.resolve();
    const ready = Promise.withResolvers<void>();
    this.approvalWaiters.push(() => ready.resolve());
    return ready.promise;
  }
}
