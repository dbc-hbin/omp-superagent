import { dirname, resolve } from "node:path";
import { copyNominatedWorkerResult, readResultAttachmentIntent, readResultAttachmentStart, ResultAttachmentError,
  type ResultAttachmentIntent } from "../messaging/result-attachment";
import { sdkNativeProfilePaths } from "../omp/native-sessions";
import type { Frame } from "../omp/host-protocol";
import { WORKER_RESULT_CHUNK, WORKER_RESULT_GRACE_MS, WORKER_RESULT_LIMIT, WORKER_RESULT_MARKER,
  WORKER_RESULT_TRANSFER_MS, type WorkerResultChunk, type WorkerResultSource } from "./worker-result-wire";

const unavailable = () => new ResultAttachmentError("No matching live worker result attachment nomination");
const tokenShape = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
type Owner = WorkerResultSource & { readonly token: string };
type Nomination = { readonly intent: ResultAttachmentIntent; readonly owner: Owner };
type Start = { readonly owner: Owner; readonly toolName: unknown };
type Scope = {
  readonly cwd: string; readonly sessionId: string; readonly sessionFile: string; readonly agentDir: string; readonly configPath: string;
};
type Transfer = {
  readonly toolCallId: string;
  readonly nomination: Nomination;
  readonly snapshot: ReturnType<typeof copyNominatedWorkerResult>;
  readonly expiresAt: number;
  offset: number;
};

/** Per native root. A copy never takes a path or reopens a journal nomination. */
export class WorkerResultAttachments {
  private active = false;
  private completedUntil = 0;
  private readonly owners = new Map<string, Owner>();
  private readonly starts = new Map<string, Start>();
  private readonly completed = new Map<string, Nomination>();
  private readonly used = new Set<string>();
  private readonly reservations = new Map<string, number>();
  private readonly observing = new Map<string, () => void>();
  private transfer?: Transfer;

  constructor(private readonly workspaceIdentity: string, private readonly now = () => performance.now()) {}

  setActive(active: boolean): void {
    this.active = active;
    this.completedUntil = 0;
    this.owners.clear();
    this.starts.clear();
    this.completed.clear();
    this.used.clear();
    this.reservations.clear();
    for (const wake of this.observing.values()) wake();
    this.observing.clear();
    this.transfer = undefined;
  }

  finishRun(): void {
    if (!this.active) return;
    this.active = false;
    this.owners.clear();
    this.starts.clear();
    for (const wake of this.observing.values()) wake();
    this.observing.clear();
    // Successful tool events may reach HEAD immediately before agent_end.
    // Unclaimed nominations get a short grace; reservations get only their
    // separately bounded queue budget.
    this.completedUntil = this.now() + WORKER_RESULT_GRACE_MS;
  }

  observeOwnerInput(text: string): void {
    if (!this.active || this.owners.size >= WORKER_RESULT_LIMIT) return;
    // The stock owner adds this inert context to its exact stdin submission
    // and refuses the carrier anywhere on a public worker prompt.
    const match = new RegExp(`\\n\\n\`\`\`superagent-runtime-context\\n${WORKER_RESULT_MARKER}([^\\n]+)\\n\`\`\`$`).exec(text);
    const encoded = match?.[1];
    if (!encoded || encoded.length > 16_384 || !/^[A-Za-z0-9_-]+$/.test(encoded)) return;
    let owner: unknown;
    try { owner = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")); }
    catch (error) { if (error instanceof SyntaxError) return; throw error; }
    if (!owner || typeof owner !== "object" || !("token" in owner) || !("sourceId" in owner) || !("path" in owner)
        || typeof owner.token !== "string" || !tokenShape.test(owner.token) || typeof owner.sourceId !== "string"
        || typeof owner.path !== "string" || this.owners.has(owner.sourceId)) return;
    this.owners.set(owner.sourceId, { token: owner.token, sourceId: owner.sourceId, path: owner.path });
  }

  observe(frame: Frame): void {
    if (!this.active || typeof frame.toolCallId !== "string") return;
    const id = frame.toolCallId;
    if (frame.type === "tool_execution_start") {
      const args = readResultAttachmentStart(frame);
      const owner = args && this.owners.get(args.sourceId);
      if (owner && owner.path === args?.path && this.starts.size + this.completed.size < WORKER_RESULT_LIMIT
          && !this.used.has(owner.sourceId) && !this.starts.has(id) && !this.completed.has(id))
        this.starts.set(id, { owner, toolName: frame.toolName });
      return;
    }
    const start = this.starts.get(id);
    this.starts.delete(id);
    if (start && start.toolName === frame.toolName) {
      const intent = readResultAttachmentIntent(frame);
      if (intent?.path === start.owner.path && intent.sourceId === start.owner.sourceId && !this.used.has(intent.sourceId)) {
        this.used.add(intent.sourceId);
        this.completed.set(id, { intent, owner: start.owner });
      }
    }
    this.observing.get(id)?.();
  }

  async reserve(command: Frame, scope: Scope): Promise<WorkerResultChunk | Record<string, never>> {
    const { toolCallId, requestToken, sourceId } = command;
    // The stock stdout subscriber sees tool_end before the extension hook.
    // Join a matching live observation once, rather than racing it or retrying.
    if (typeof toolCallId === "string" && !this.completed.has(toolCallId)) {
      const start = this.starts.get(toolCallId);
      if (!start || start.owner.token !== requestToken || start.owner.sourceId !== sourceId || this.observing.has(toolCallId))
        throw unavailable();
      const observed = Promise.withResolvers<void>();
      const timer = setTimeout(observed.resolve, 5_000);
      timer.unref();
      this.observing.set(toolCallId, observed.resolve);
      try { await observed.promise; }
      finally {
        clearTimeout(timer);
        if (this.observing.get(toolCallId) === observed.resolve) this.observing.delete(toolCallId);
      }
    }
    return this.copy(command, scope);
  }

  copy(command: Frame, scope: Scope): WorkerResultChunk | Record<string, never> {
    const { sourceId, toolCallId, requestToken, op } = command;
    if (typeof toolCallId !== "string") throw unavailable();
    const now = this.now();
    if (this.transfer && this.transfer.expiresAt <= now) this.transfer = undefined;
    const current = this.transfer?.toolCallId === toolCallId ? this.transfer : undefined;
    const nomination = op === "read" ? current?.nomination
      : this.completed.get(toolCallId) ?? (op === "discard" ? current?.nomination : undefined);
    if (!nomination || nomination.owner.token !== requestToken || nomination.intent.sourceId !== sourceId ||
        nomination.intent.sessionId !== scope.sessionId || nomination.intent.sessionFile !== scope.sessionFile) throw unavailable();
    if (op === "reserve") {
      if ((!this.active && now >= this.completedUntil) || this.reservations.has(toolCallId)) throw unavailable();
      for (const [id, expiresAt] of this.reservations) {
        if (expiresAt <= now) { this.reservations.delete(id); this.completed.delete(id); }
      }
      // Reserve RPCs can arrive in a different order from HEAD's FIFO. Budget
      // every pending item for the observed queue depth, including one bounded
      // cleanup request per earlier transfer. At most 32 sources can nominate.
      const ahead = this.reservations.size + (this.transfer ? 1 : 0);
      const expiresAt = now + WORKER_RESULT_GRACE_MS + WORKER_RESULT_TRANSFER_MS + ahead * (WORKER_RESULT_TRANSFER_MS + 30_000);
      for (const [id, expiry] of this.reservations) if (expiry < expiresAt) this.reservations.set(id, expiresAt);
      this.reservations.set(toolCallId, expiresAt);
      return {};
    }
    if (op === "discard") {
      if (this.transfer?.toolCallId === toolCallId) this.transfer = undefined;
      this.completed.delete(toolCallId);
      this.reservations.delete(toolCallId);
      return {};
    }
    if (op === "begin") {
      const expiry = this.reservations.get(toolCallId);
      if (!expiry || now >= expiry || this.transfer) throw unavailable();
      this.reservations.delete(toolCallId);
      // Burn before I/O. A lost copy receipt or changed file cannot reopen
      // this nomination or allow another execution for the same source.
      this.completed.delete(toolCallId);
      const snapshot = this.snapshot(nomination.intent.path, scope);
      this.transfer = { toolCallId, nomination, snapshot, offset: 0, expiresAt: this.now() + WORKER_RESULT_TRANSFER_MS };
    } else if (op !== "read") throw unavailable();
    const transfer = this.transfer;
    const offset = op === "begin" ? 0 : command.offset;
    if (!transfer || transfer.toolCallId !== toolCallId || offset !== transfer.offset) throw unavailable();
    const { name, data } = transfer.snapshot;
    const chunk = data.slice(transfer.offset, transfer.offset + WORKER_RESULT_CHUNK);
    transfer.offset += chunk.length;
    if (transfer.offset === data.length) {
      this.transfer = undefined;
    }
    return { name, total: data.length, data: chunk };
  }

  private snapshot(path: string, scope: Scope) {
    const { agentDir, dataDir, sessionsDir } = sdkNativeProfilePaths(scope.agentDir);
    return copyNominatedWorkerResult(path, {
      cwd: scope.cwd, workspaceIdentity: this.workspaceIdentity,
      privatePaths: [dirname(dirname(dirname(scope.configPath))), scope.configPath, `${scope.configPath}.env`,
        scope.sessionFile, agentDir, dataDir, sessionsDir].map(path => resolve(path)),
    });
  }
}
