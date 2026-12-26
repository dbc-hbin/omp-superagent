import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import { Readable, Writable } from "node:stream";
import { untilAborted } from "@oh-my-pi/pi-utils/abortable";
import { withTimeout as bounded } from "@oh-my-pi/pi-utils/async";
import { toError } from "@oh-my-pi/pi-utils/type-guards";
import {
  client, methods, ndJsonStream, PROTOCOL_VERSION, RequestError,
  type AgentCapabilities, type AvailableCommand, type ClientConnection, type ContentBlock, type McpServer, type NewSessionRequest,
  type PermissionOption, type PromptResponse, type RequestPermissionRequest,
  type RequestPermissionResponse, type SessionConfigOption, type SessionNotification,
  type StopReason, type UsageUpdate,
} from "@agentclientprotocol/sdk";
import { version as bundledVersion } from "../../package.json" with { type: "json" };

export function agySelectOption(options: readonly SessionConfigOption[], category: string) {
  const option = options.find(item => item.category === category || item.id === category);
  return option?.type === "select" ? option : undefined;
}

export type AgyInput = { sourceId: string; text: string } | { sourceId: string; content: ContentBlock[] };
export interface AgyPermission {
  sessionId: string;
  sourceId: string;
  turnId: string;
  toolCall: RequestPermissionRequest["toolCall"];
  options: PermissionOption[];
  signal: AbortSignal;
}
export type AgyEvent =
  | { type: "progress" | "activity"; sessionId: string; sourceId: string; turnId: string; text: string;
    model?: string | null; thoughtLevel?: string | null; opening?: boolean }
  | { type: "config"; sessionId: string; configOptions: SessionConfigOption[] };
export interface AgyOpenOptions {
  cwd: string;
  sessionId?: string;
  command?: string[];
  /** A complete child environment; omitted credentials are never inherited again. */
  env?: Record<string, string | undefined>;
  mcpServers?: McpServer[];
  onEvent?: (event: AgyEvent) => void;
  onPermission?: (permission: AgyPermission) => Promise<string | null>;
}
export interface AgyPromptResult {
  sessionId: string;
  turnId: string;
  sourceId: string;
  /** Native prompt responses, not proof of semantic consumption or external delivery. */
  acceptedSourceIds: string[];
  stopReason: StopReason;
  text: string;
  /** The selected assistant message still contains the pre-action opening. */
  includesOpening?: true;
  /** Native selection readback recorded with the selected public response text. */
  model?: string | null;
  thoughtLevel?: string | null;
}

export class AgyUncertainError extends Error {
  constructor(readonly sessionId: string, readonly sourceIds: string[], readonly acceptedSourceIds: string[],
    message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "AgyUncertainError";
  }
}

interface Turn {
  id: string;
  sourceId: string;
  sources: string[];
  responses: Map<string, PromptResponse>;
  pending: number;
  text: string;
  progressOffset: number;
  emittedProgress: boolean;
  includesOpening?: true;
  startedWork?: boolean;
  awaitingReply: boolean;
  textModel?: Pick<AgyPromptResult, "model" | "thoughtLevel">;
  messageId?: string;
  lastActivity: string;
  tools: Map<string, { title: string; status?: string }>;
  abort: AbortController;
  done: ReturnType<typeof Promise.withResolvers<AgyPromptResult>>;
  error?: unknown;
}

/** One owned AGY process and one exact native session. The caller owns durable receipts. */
export class AgySession {
  readonly exited: Promise<void>;
  readonly #child: ChildProcessWithoutNullStreams;
  readonly #connection: ClientConnection;
  #sessionId = "";
  #capabilities: AgentCapabilities = {};
  #configOptions: SessionConfigOption[] = [];
  #commands?: { sessionId: string; available: AvailableCommand[] };
  #usage?: { readonly sessionId: string; readonly value: UsageUpdate };
  readonly #firstCommands = Promise.withResolvers<void>();
  #opening = true;
  #turn?: Turn;
  #fault?: AgyUncertainError;
  #closing?: Promise<void>;

  private constructor(readonly options: AgyOpenOptions) {
    if (!isAbsolute(options.cwd)) throw new Error("AGY requires an absolute admitted workspace");
    const command = options.command ?? ["agy", "acp"];
    if (!command[0]) throw new Error("AGY command is empty");
    this.#child = spawn(command[0], command.slice(1), {
      cwd: options.cwd, env: options.env, stdio: "pipe",
    });
    this.exited = new Promise(resolve => this.#child.once("close", () => resolve()));
    this.#child.stderr.resume();
    const app = client({ name: "omp-superagent" })
      .onNotification(methods.client.session.update, ({ params }) => this.#update(params))
      .onRequest(methods.client.session.requestPermission, ({ params, signal }) => this.#permission(params, signal));
    this.#connection = app.connect(ndJsonStream(
      Writable.toWeb(this.#child.stdin) as WritableStream<Uint8Array>,
      Readable.toWeb(this.#child.stdout) as ReadableStream<Uint8Array>,
    ));
    this.#child.once("error", error => this.#connection.close(error));
  }

  static async open(options: AgyOpenOptions): Promise<AgySession> {
    const session = new AgySession(options);
    try {
      await bounded(session.#open(), 30_000, "AGY ACP initialization timed out");
      return session;
    } catch (error) {
      await session.close().catch(() => {});
      throw error;
    }
  }

  get sessionId(): string { return this.#sessionId; }
  get usage(): UsageUpdate | undefined {
    return this.#usage?.sessionId === this.sessionId ? this.#usage.value : undefined;
  }
  get pid(): number | undefined {
    return this.#opening || this.#closing || this.#fault || this.#connection.signal.aborted
      || this.#child.exitCode !== null || this.#child.signalCode !== null ? undefined : this.#child.pid;
  }
  get capabilities(): AgentCapabilities { return structuredClone(this.#capabilities); }
  get configOptions(): SessionConfigOption[] { return structuredClone(this.#configOptions); }
  get availableCommands(): AvailableCommand[] {
    return structuredClone(this.#commands?.sessionId === this.#sessionId ? this.#commands.available : []);
  }
  // AGY can answer session/new before advertising skills. An explicit empty
  // inventory is authoritative; a peer that never advertises cannot block HEAD.
  async waitForCommands(): Promise<void> {
    if (this.#commands?.sessionId === this.#sessionId) return;
    const deadline = setTimeout(this.#firstCommands.resolve, 5_000);
    try { await Promise.race([this.#firstCommands.promise, this.exited]); }
    finally { clearTimeout(deadline); }
  }
  get busy(): boolean { return this.#turn !== undefined; }
  get model(): string | null { return agySelectOption(this.#configOptions, "model")?.currentValue ?? null; }
  get thoughtLevel(): string | null { return agySelectOption(this.#configOptions, "thought_level")?.currentValue ?? null; }

  async #open(): Promise<void> {
    const agent = this.#connection.agent;
    const initialized = await agent.request(methods.agent.initialize, {
      protocolVersion: PROTOCOL_VERSION,
      clientInfo: { name: "omp-superagent", version: bundledVersion },
      clientCapabilities: {},
    });
    if (initialized.protocolVersion !== PROTOCOL_VERSION) throw new Error("AGY does not support ACP v1");
    this.#capabilities = initialized.agentCapabilities ?? {};
    const mcpServers = this.options.mcpServers ?? [];
    for (const server of mcpServers) {
      if ("type" in server && !this.#capabilities.mcpCapabilities?.[server.type])
        throw new Error(`AGY does not advertise ${server.type} MCP transport`);
    }
    const request: NewSessionRequest = { cwd: this.options.cwd, mcpServers };
    let response: { configOptions?: SessionConfigOption[] | null };
    if (this.options.sessionId) {
      this.#sessionId = this.options.sessionId;
      if (this.#capabilities.sessionCapabilities?.resume) {
        response = await agent.request(methods.agent.session.resume, { ...request, sessionId: this.#sessionId });
      } else if (this.#capabilities.loadSession) {
        response = await agent.request(methods.agent.session.load, { ...request, sessionId: this.#sessionId });
      } else {
        throw new Error("AGY cannot reopen the recorded native session");
      }
    } else {
      const created = await agent.request(methods.agent.session.new, request);
      this.#sessionId = created.sessionId;
      response = created;
    }
    this.#configOptions = response.configOptions ?? this.#configOptions;
    this.#opening = false;
    this.options.onEvent?.({ type: "config", sessionId: this.sessionId, configOptions: this.configOptions });
  }

  #ready(): void {
    if (this.#fault) throw this.#fault;
    if (this.#opening || this.#closing || this.#connection.signal.aborted)
      throw new Error("AGY session is not available");
  }

  prompt(input: AgyInput): Promise<AgyPromptResult> {
    this.#ready();
    if (this.#turn) throw new Error("AGY is busy; use steer for an authorized follow-up");
    const turn: Turn = {
      id: randomUUID(), sourceId: input.sourceId, sources: [], responses: new Map(), pending: 0,
      text: "", progressOffset: 0, emittedProgress: false, awaitingReply: false,
      lastActivity: "", tools: new Map(), abort: new AbortController(),
      done: Promise.withResolvers<AgyPromptResult>(),
    };
    this.#turn = turn;
    try { this.#submit(turn, input); }
    catch (error) { this.#turn = undefined; throw error; }
    return turn.done.promise;
  }

  /** AGY's documented busy session/prompt steers the active native turn. */
  steer(input: AgyInput): Promise<AgyPromptResult> {
    this.#ready();
    const turn = this.#turn;
    if (!turn || turn.abort.signal.aborted) throw new Error("AGY has no active turn eligible for steering");
    this.#submit(turn, input);
    return turn.done.promise;
  }

  #submit(turn: Turn, input: AgyInput): void {
    if (!input.sourceId || turn.sources.includes(input.sourceId)) throw new Error("AGY source is missing or already submitted");
    const prompt = "text" in input ? [{ type: "text" as const, text: input.text }] : input.content;
    if (!prompt.length) throw new Error("AGY prompt is empty");
    for (const block of prompt) {
      const supported = block.type === "text" || block.type === "resource_link"
        || (block.type === "image" && this.#capabilities.promptCapabilities?.image)
        || (block.type === "audio" && this.#capabilities.promptCapabilities?.audio)
        || (block.type === "resource" && this.#capabilities.promptCapabilities?.embeddedContext);
      if (!supported) throw new Error(`AGY does not advertise ${block.type} prompt content`);
    }
    turn.sources.push(input.sourceId);
    turn.pending++;
    void this.#connection.agent.request(methods.agent.session.prompt, { sessionId: this.sessionId, prompt })
      .then(response => { turn.responses.set(input.sourceId, response); }, error => { turn.error ??= error; })
      .finally(() => {
        turn.pending--;
        if (!turn.pending) this.#settle(turn);
      });
  }

  #uncertain(turn: Turn, message: string, cause?: unknown): AgyUncertainError {
    return this.#fault ??= new AgyUncertainError(this.sessionId, [...turn.sources], [...turn.responses.keys()],
      message, cause === undefined ? undefined : { cause });
  }

  #settle(turn: Turn): void {
    if (this.#turn !== turn) return;
    this.#turn = undefined;
    turn.abort.abort();
    if (turn.error !== undefined) {
      const rejection = turn.error instanceof RequestError
        && [-32601, -32602, -32000, -32002].includes(turn.error.code)
        && turn.sources.length === 1 && !turn.text && !turn.emittedProgress && !turn.tools.size;
      turn.done.reject(rejection ? turn.error : this.#uncertain(turn, "AGY submission has no complete native settlement", turn.error));
      return;
    }
    let stopReason: StopReason = "end_turn";
    for (const source of turn.sources) {
      const response = turn.responses.get(source);
      if (!response) {
        turn.done.reject(this.#uncertain(turn, "AGY submission has no complete native settlement"));
        return;
      }
      if (response.stopReason !== "end_turn") stopReason = response.stopReason;
    }
    const text = turn.awaitingReply ? "" : turn.text.trim();
    turn.done.resolve({
      sessionId: this.sessionId, turnId: turn.id, sourceId: turn.sourceId,
      acceptedSourceIds: [...turn.sources],
      stopReason,
      text, ...(text && turn.textModel), ...(text && turn.includesOpening && { includesOpening: true as const }),
    });
  }

  async cancel(): Promise<AgyPromptResult | null> {
    const turn = this.#turn;
    if (!turn) return null;
    turn.abort.abort();
    try {
      return await bounded((async () => {
        await this.#connection.agent.notify(methods.agent.session.cancel, { sessionId: this.sessionId });
        return await turn.done.promise;
      })(), 15_000, "AGY cancellation has not reached a native terminal response");
    } catch (error) {
      throw this.#uncertain(turn, "AGY cancellation is unconfirmed", toError(error));
    }
  }

  async setConfigOption(id: string, value: string | boolean): Promise<SessionConfigOption[]> {
    this.#ready();
    const option = this.#configOptions.find(option => option.id === id);
    const allowed = option?.type === "boolean" ? typeof value === "boolean"
      : option?.type === "select" && typeof value === "string"
        && option.options.some(choice => "group" in choice
          ? choice.options.some(candidate => candidate.value === value) : choice.value === value);
    if (!allowed) throw new Error("AGY configuration value was not advertised by this session");
    const selection = typeof value === "boolean" ? { type: "boolean" as const, value } : { value };
    const response = await bounded(this.#connection.agent.request(methods.agent.session.setConfigOption, {
      sessionId: this.sessionId, configId: id, ...selection,
    }), 10_000, "AGY configuration change was not confirmed").catch(error => {
      if (error instanceof RequestError && [-32601, -32602, -32000, -32002].includes(error.code)) throw error;
      throw this.#fault ??= new AgyUncertainError(this.sessionId, this.#turn?.sources ?? [],
        [...this.#turn?.responses.keys() ?? []], "AGY configuration change is unconfirmed", { cause: error });
    });
    this.#configOptions = response.configOptions;
    this.options.onEvent?.({ type: "config", sessionId: this.sessionId, configOptions: this.configOptions });
    if (this.#configOptions.find(option => option.id === id)?.currentValue !== value)
      throw new Error("AGY did not confirm the selected configuration value");
    return this.configOptions;
  }

  async #permission(request: RequestPermissionRequest, signal: AbortSignal): Promise<RequestPermissionResponse> {
    const turn = this.#turn;
    const { onPermission } = this.options;
    if (this.#opening || this.#closing || request.sessionId !== this.sessionId || !turn || !onPermission)
      return { outcome: { outcome: "cancelled" } };
    const lifetime = AbortSignal.any([signal, turn.abort.signal, this.#connection.signal]);
    if (lifetime.aborted) return { outcome: { outcome: "cancelled" } };
    if (!turn.tools.has(request.toolCall.toolCallId)) this.#progress(turn, true);
    const selected = await untilAborted(lifetime, () => onPermission({
      ...request, sourceId: turn.sourceId, turnId: turn.id, signal: lifetime,
    })).catch(error => {
      if (lifetime.aborted) return null;
      throw error;
    });
    if (lifetime.aborted || this.#turn !== turn || selected === null)
      return { outcome: { outcome: "cancelled" } };
    if (!request.options.some(option => option.optionId === selected))
      throw new Error("AGY permission option was not offered by the native request");
    return { outcome: { outcome: "selected", optionId: selected } };
  }

  #progress(turn: Turn, startsWork = false): void {
    // Progress delivery never consumes the assistant message. A new action
    // needs subsequent prose before the message can be a terminal answer.
    // Only the first action confirms that the preceding public message was
    // an opening, not an answer flushed by a later tool status update.
    const opening = startsWork && !turn.startedWork && !turn.emittedProgress;
    if (startsWork) {
      turn.startedWork = true;
      turn.awaitingReply = true;
    }
    const text = turn.text.slice(turn.progressOffset).trim();
    turn.progressOffset = turn.text.length;
    if (!text) return;
    if (opening) turn.includesOpening = true;
    turn.emittedProgress = true;
    this.options.onEvent?.({ type: "progress", sessionId: this.sessionId, sourceId: turn.sourceId, turnId: turn.id, text,
      ...turn.textModel, opening });
  }

  #activity(turn: Turn, text: string): void {
    if (!text || text === turn.lastActivity) return;
    turn.lastActivity = text;
    this.options.onEvent?.({ type: "activity", sessionId: this.sessionId, sourceId: turn.sourceId, turnId: turn.id, text });
  }

  #update(notification: SessionNotification): void {
    const update = notification.update;
    // session/new can publish session data before returning its ID.
    if (notification.sessionId !== this.sessionId && !(this.#opening && !this.sessionId)) return;
    if (update.sessionUpdate === "usage_update") {
      this.#usage = { sessionId: notification.sessionId, value: update };
      return;
    }
    if (update.sessionUpdate === "available_commands_update") {
      this.#commands = { sessionId: notification.sessionId, available: update.availableCommands };
      if (notification.sessionId === this.sessionId) this.#firstCommands.resolve();
      return;
    }
    if (notification.sessionId !== this.sessionId) return;
    if (update.sessionUpdate === "config_option_update") {
      this.#configOptions = update.configOptions;
      if (!this.#opening) this.options.onEvent?.({ type: "config", sessionId: this.sessionId, configOptions: this.configOptions });
    }
    const turn = this.#turn;
    if (this.#opening || !turn) return;
    switch (update.sessionUpdate) {
      case "agent_message_chunk": {
        if (update.content.type !== "text") return;
        const continuation = update.messageId && update.messageId === turn.messageId;
        if (!continuation && (turn.awaitingReply || update.messageId && turn.messageId)) {
          this.#progress(turn);
          turn.text = "";
          turn.includesOpening = undefined;
          turn.textModel = undefined;
          turn.progressOffset = 0;
          turn.messageId = undefined;
        }
        turn.messageId = update.messageId ?? turn.messageId;
        if (update.content.text.trim()) {
          turn.awaitingReply = false;
          turn.textModel ??= { model: this.model, thoughtLevel: this.thoughtLevel };
        }
        turn.text += update.content.text;
        break;
      }
      case "tool_call": case "tool_call_update": {
        this.#progress(turn, update.sessionUpdate === "tool_call");
        const prior = turn.tools.get(update.toolCallId);
        const tool = { title: update.title ?? prior?.title ?? "Tool", status: update.status ?? prior?.status };
        turn.tools.set(update.toolCallId, tool);
        this.#activity(turn, tool.status ? `${tool.title}: ${tool.status}` : tool.title);
        break;
      }
      case "plan":
        this.#progress(turn, true);
        this.#activity(turn, update.entries.filter(entry => entry.status === "in_progress").map(entry => entry.content).join("; "));
        break;
    }
  }

  close(gracefulOnly = false): Promise<void> {
    return this.#closing ??= this.#close(gracefulOnly);
  }

  async #close(gracefulOnly: boolean): Promise<void> {
    try {
      if (this.#turn) await this.cancel();
      if (this.sessionId && !this.#connection.signal.aborted && this.#capabilities.sessionCapabilities?.close)
        await bounded(this.#connection.agent.request(methods.agent.session.close, { sessionId: this.sessionId }),
          5_000, "AGY session close was not confirmed");
    } finally {
      this.#connection.close();
      this.#child.stdin.end();
      if (gracefulOnly) {
        await bounded(this.exited, 10_000, "AGY update requires a confirmed graceful process exit");
        if (this.#child.exitCode !== 0 || this.#child.signalCode !== null)
          throw new Error("AGY exited abnormally during update; shutdown is unconfirmed");
      } else {
        try { await bounded(this.exited, 1_000, "AGY process has not exited"); }
        catch {
          this.#child.kill("SIGTERM");
          try { await bounded(this.exited, 5_000, "AGY process has not exited"); }
          catch {
            this.#child.kill("SIGKILL");
            await bounded(this.exited, 5_000, "AGY process exit could not be confirmed");
          }
        }
      }
    }
  }
}
