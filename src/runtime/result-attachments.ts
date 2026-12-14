import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { getAgentDir, Serial } from "@oh-my-pi/pi-utils";
import { getAgentDbPath } from "@oh-my-pi/pi-utils/dirs";
import { authorizeRoute, type Config } from "../config/config";
import { routeKey, type InputRecord, type Route, type StorePort } from "../contracts";
import { workerPlacementDirectiveKind } from "../messaging/written-directives";
import { discordWorkThreadSource } from "../messaging/discord-work-thread";
import { discardResultAttachment, importWorkerResult, isOriginalAttachmentMessage, pruneResultAttachments, readResultAttachmentDirective,
  readResultAttachmentIntent, readResultAttachmentStart, ResultAttachmentError, stageResultAttachment,
  type AgyResultAttachmentIntent, type ResultAttachmentIntent, type ResultAttachmentPayload } from "../messaging/result-attachment";
import { successful, type NativePromptResult, type RuntimeHost } from "./native-frames";
import { WORKER_RESULT_LIMIT, type WorkerResultSource } from "../worker/worker-result-wire";
import { downloadWorkerResult } from "./worker-result-download";

type AttachmentRun = {
  readonly id: string;
  readonly generation: number;
  readonly sessionId: string;
  readonly connection: Pick<RuntimeHost, "request">;
  readonly input?: Pick<InputRecord, "requestId">;
  readonly running: boolean;
  readonly ownedRuns: number;
  readonly result?: NativePromptResult;
  readonly recovery?: object;
  readonly admitted: ReadonlyMap<string, { readonly input: Pick<InputRecord, "id">; readonly result?: NativePromptResult;
    readonly workerResult?: WorkerResultSource }>;
};

type AgyAttachmentRun = Pick<AttachmentRun, "id" | "generation" | "sessionId" | "input" | "admitted"> & {
  readonly driver: { readonly busy: boolean };
  readonly cancelling: boolean;
};

type AttachmentStart = NonNullable<ReturnType<typeof readResultAttachmentStart>> & {
  readonly ownerRequestId: string;
  readonly toolName: unknown;
  readonly workerRequestId?: string;
};

type AttachmentBinding = {
  readonly source: InputRecord;
  readonly input: InputRecord;
  readonly outputSourceId: string;
  readonly route: Route;
};

type AttachmentAdmission = {
  readonly binding: AttachmentBinding;
  readonly canPublish: () => boolean;
};

type TransferQueue = { readonly ownerRequestId: InputRecord["requestId"] | undefined; readonly serial: Serial; pending: number;
  readonly attempted: Set<string> };

export class ResultAttachments {
  private readonly starts = new WeakMap<AttachmentRun, Map<string, AttachmentStart>>();
  private readonly workerQueues = new WeakMap<AttachmentRun, TransferQueue>();

  constructor(private readonly config: Config,
    private readonly store: Pick<StorePort, "lane" | "input" | "resultAttachmentDelivery" | "getMeta" | "output" | "queueOutput">,
    private readonly delivery: {
      readonly headSessionFile: () => string;
      readonly wakeOutputs: (route: Route) => void;
      readonly report: (error: unknown) => void;
    }) {}

  prune(): void {
    if (!existsSync(join(this.config.stateDir, "result-attachments"))) return;
    try { pruneResultAttachments(this.config.stateDir); }
    catch (error) { this.delivery.report(error); }
  }

  authorizeOwner(route: Route): void {
    // Route eligibility can include restricted group members. Only the
    // configured platform owner can disclose files from the local filesystem.
    if (route.authorityId !== this.config[route.platform]?.ownerId) {
      throw new ResultAttachmentError("Result attachments require the configured messenger owner");
    }
    if (!authorizeRoute(this.config, route) && !discordWorkThreadSource(this.config, this.store, route))
      throw new Error("Unauthorized messenger route");
  }

  workerSource(inputId: string): WorkerResultSource | undefined {
    const binding = this.store.resultAttachmentDelivery(inputId);
    if (!binding || this.store.getMeta(`user-source:${binding.source.id}`) !== "true") return;
    const { source, route } = binding;
    const directive = readResultAttachmentDirective(source, "worker");
    if (!directive || source.state === "cancelled" || source.state === "uncertain") return;
    try {
      this.authorizeOwner(source.route);
      this.authorizeOwner(route);
    } catch (error) {
      if (error instanceof Error) return;
      throw error;
    }
    return { sourceId: source.id, path: directive.path };
  }

  private authorize(run: AttachmentRun, intent: ResultAttachmentIntent, admission: AttachmentAdmission, afterCopy = false) {
    const { source, input } = admission.binding;
    const lane = run.id === "main" ? null : this.store.lane(run.id);
    if (run.id !== "main" && !lane) throw new Error(`Unknown lane: ${run.id}`);
    const sessionFile = lane?.sessionFile ?? this.delivery.headSessionFile();
    const native = input.requestId && run.admitted.get(input.requestId);
    const stopped = (result: NativePromptResult | undefined) => result &&
      (result.status !== "completed" || !result.agentInvoked);
    if (!admission.canPublish() || run.ownedRuns !== 1 || run.recovery
      || (afterCopy ? stopped(run.result) || stopped(native ? native.result : undefined) : !run.running || run.result)
      || (lane && lane.workState !== "open") || intent.sessionFile !== sessionFile || intent.sessionId !== run.sessionId
      || input.state !== "submitted" || input.generation !== run.generation || input.target !== run.id || !input.requestId
      || !native || native.input.id !== input.id) {
      throw new ResultAttachmentError("Result attachments require the original owner input in the current native run");
    }
    this.authorizeSource(run.id, intent.path, admission.binding, lane?.remote ? "worker" : "local");
    return { id: `result-attachment:${source.id}`, lane, sessionFile, requestId: input.requestId };
  }

  private authorizeSource(target: string, path: string, { source, route }: AttachmentBinding, destination: "local" | "worker"): void {
    if (source.state === "cancelled" || source.state === "uncertain"
      || this.store.getMeta(`user-source:${source.id}`) !== "true" || !isOriginalAttachmentMessage(source))
      throw new ResultAttachmentError("Result attachments require the original owner message");
    this.authorizeOwner(source.route);
    this.authorizeOwner(route);
    if (target === "main" && workerPlacementDirectiveKind(source.text))
      throw new ResultAttachmentError("Explicit worker result attachments require the original request on its selected worker lane");
    if (readResultAttachmentDirective(source, destination)?.path !== path)
      throw new ResultAttachmentError("The owner did not explicitly request this exact result file in the current message");
  }

  queue(run: AttachmentRun, intent: ResultAttachmentIntent, admission: AttachmentAdmission): string {
    const { id, lane, sessionFile, requestId } = this.authorize(run, intent, admission);
    if (lane?.remote) throw new ResultAttachmentError("Worker results require a mediated copy");
    return this.queueLocal(id, run, intent, admission.binding, requestId, lane?.cwd ?? this.config.headCwd, [sessionFile]);
  }

  queueAgy(run: AgyAttachmentRun, intent: AgyResultAttachmentIntent, admission: AttachmentAdmission): string {
    const { input, source } = admission.binding;
    const native = input.requestId && run.admitted.get(input.requestId);
    if (run.id !== "main" || !admission.canPublish() || !run.input?.requestId || !run.driver.busy || run.cancelling
      || run.sessionId !== intent.sessionId || run.generation !== intent.generation || source.id !== intent.sourceId
      || input.state !== "submitted" || input.target !== run.id || input.generation !== run.generation || !input.requestId
      || !native || native.input.id !== input.id || !intent.toolCallId)
      throw new ResultAttachmentError("Result attachments require the current native AGY HEAD request");
    this.authorizeSource(run.id, intent.path, admission.binding, "local");
    return this.queueLocal(`result-attachment:${source.id}`, run, intent, admission.binding, input.requestId,
      this.config.headCwd, [join(homedir(), ".gemini")]);
  }

  private queueLocal(id: string, run: Pick<AttachmentRun, "generation" | "sessionId">,
    intent: ResultAttachmentIntent | AgyResultAttachmentIntent, binding: AttachmentBinding,
    requestId: string, cwd: string, privatePaths: string[]): string {
    const existing = this.store.output(id);
    if (existing) return `Result attachment ${id} is ${existing.state}; no new attempt was made.`;
    const agentDb = getAgentDbPath();
    const payload = stageResultAttachment(intent.path, {
      stateDir: this.config.stateDir,
      cwd,
      privatePaths: [this.config.stateDir, this.config.path, `${this.config.path}.env`, getAgentDir(), ...privatePaths,
        agentDb, `${agentDb}-wal`, `${agentDb}-shm`, `${agentDb}-journal`].map(path => resolve(path)),
    });
    return this.publish(id, run, intent, binding, requestId, payload);
  }

  private publish(id: string, run: Pick<AttachmentRun, "generation" | "sessionId">,
    intent: ResultAttachmentIntent | AgyResultAttachmentIntent, binding: AttachmentBinding,
    requestId: string, payload: ResultAttachmentPayload): string {
    const { source, input, outputSourceId, route } = binding;
    try {
      this.store.queueOutput({
        id, sourceId: outputSourceId, route, text: "",
        resultAttachment: {
          payload, sourceId: source.id, inputId: input.id, requestId,
          generation: run.generation, sessionId: run.sessionId, toolCallId: intent.toolCallId,
          ...("engine" in intent ? { engine: "agy" as const } : { sessionFile: intent.sessionFile }),
        },
      });
    } catch (error) {
      this.discard(payload);
      throw error;
    }
    this.delivery.wakeOutputs(route);
    return `Result attachment ${id} was durably queued to the original topic, not yet confirmed delivered.`;
  }

  private queueWorker(run: AttachmentRun, intent: ResultAttachmentIntent, admission: AttachmentAdmission): Promise<void> | undefined {
    const { id, lane, requestId } = this.authorize(run, intent, admission);
    if (!lane?.remote || this.store.output(id)) return;
    const workerId = lane.remote.workerId;
    const ownerRequestId = run.input?.requestId;
    const existing = this.workerQueues.get(run);
    const queue = existing && existing.ownerRequestId === ownerRequestId ? existing
      : { ownerRequestId, serial: new Serial(), pending: 0, attempted: new Set<string>() };
    if (queue !== existing) this.workerQueues.set(run, queue);
    if (queue.attempted.has(id) || queue.attempted.size >= WORKER_RESULT_LIMIT) return;
    queue.attempted.add(id);
    queue.pending++;
    const copy = (op: "reserve" | "discard" | "begin" | "read", offset?: number) => run.connection.request({
      type: "copy_worker_result_attachment", sourceId: intent.sourceId, toolCallId: intent.toolCallId, requestId, op,
      ...(offset === undefined ? {} : { offset }),
    });
    const currentBinding = () => {
      const { binding, canPublish } = admission;
      const input = this.store.input(binding.input.id);
      const topic = input && this.store.resultAttachmentDelivery(input.id);
      if (!input || !topic || run.input?.requestId !== ownerRequestId || input.requestId !== requestId
        || topic.source.id !== binding.source.id || topic.outputSourceId !== binding.outputSourceId
        || routeKey(topic.route) !== routeKey(binding.route) || routeKey(topic.source.route) !== routeKey(binding.source.route))
        throw new ResultAttachmentError("Worker result attachment ownership changed before staging");
      const refreshed = { ...topic, input };
      const current = this.authorize(run, intent, { binding: refreshed, canPublish }, true);
      if (current.lane?.remote?.workerId !== workerId || current.lane?.generation !== lane.generation)
        throw new ResultAttachmentError("Worker result attachment lane changed before staging");
      return refreshed;
    };
    // Claim immediately within native grace, even while an earlier source's
    // bytes are in flight. The FIFO orders the actual copies and publication.
    // A lost reservation or transfer acknowledgement is never retried.
    const reservation = Promise.resolve().then(() => copy("reserve")).then(response => {
      successful(response, "Worker result attachment reservation");
      return { ok: true } as const;
    }).catch((error: unknown) => ({ ok: false, error }) as const);
    const transfer = async () => {
      const receipt = await reservation;
      if (!receipt.ok) throw receipt.error;
      let finished = false;
      try {
        if (this.store.output(id)) return;
        const snapshot = await downloadWorkerResult(copy, currentBinding);
        finished = true;
        // Never import bytes from a superseded generation, connection, source or topic.
        const binding = currentBinding();
        if (this.store.output(id)) return;
        const payload = importWorkerResult(this.config.stateDir, intent.path, snapshot);
        this.publish(id, run, intent, binding, requestId, payload);
      } finally {
        if (!finished && admission.canPublish()) {
          // A scoped release is not a retry. The worker also expires orphaned copies.
          try { await copy("discard"); }
          catch (error) { this.delivery.report(error); }
        }
      }
    };
    return queue.serial.run(() => transfer().catch((error: unknown) => this.delivery.report(error)).finally(() => queue.pending--));
  }

  clearStarts(run: AttachmentRun): void { this.starts.delete(run); }

  copyPending(run: AttachmentRun): boolean {
    return (this.workerQueues.get(run)?.pending ?? 0) > 0;
  }

  observe(run: AttachmentRun, frame: Record<string, unknown>, canPublish: () => boolean): void | Promise<void> {
    const ownerRequestId = run.input?.requestId;
    if (run.id === "main" || !ownerRequestId || !run.running || run.ownedRuns !== 1 || run.recovery
      || typeof frame.toolCallId !== "string") return;
    if (frame.type === "tool_execution_start") {
      const args = readResultAttachmentStart(frame);
      if (args) {
        let workerRequestId: string | undefined;
        if (this.store.lane(run.id)?.remote) {
          for (const [requestId, { workerResult }] of run.admitted) {
            if (workerResult?.sourceId === args.sourceId && workerResult.path === args.path) {
              workerRequestId = requestId;
              break;
            }
          }
          if (!workerRequestId) return;
        }
        let starts = this.starts.get(run);
        if (!starts) this.starts.set(run, starts = new Map());
        if (!starts.has(frame.toolCallId)) starts.set(frame.toolCallId,
          { ...args, ownerRequestId, toolName: frame.toolName, workerRequestId });
      }
      return;
    }
    const starts = this.starts.get(run);
    const start = starts?.get(frame.toolCallId);
    starts?.delete(frame.toolCallId);
    if (!start || start.ownerRequestId !== ownerRequestId || start.toolName !== frame.toolName) return;
    const intent = readResultAttachmentIntent(frame);
    if (!intent || intent.sourceId !== start.sourceId || intent.path !== start.path) return;
    // Only matched live execution events may introduce a file effect. The
    // journal is not permission to reopen a path or replay after disconnect.
    for (const [requestId, { input }] of run.admitted) {
      if (start.workerRequestId && start.workerRequestId !== requestId) continue;
      const native = this.store.input(input.id);
      const topic = native && this.store.resultAttachmentDelivery(native.id);
      if (!native || topic?.source.id !== intent.sourceId) continue;
      const admission = { binding: { ...topic, input: native }, canPublish };
      try {
        if (start.workerRequestId) return this.queueWorker(run, intent, admission);
        else this.queue(run, intent, admission);
      }
      catch (error) { this.delivery.report(error); }
      return;
    }
  }

  discard(payload: ResultAttachmentPayload | undefined): void {
    if (!payload || !("snapshotId" in payload)) return;
    try { discardResultAttachment(this.config.stateDir, payload.snapshotId); }
    catch (error) { this.delivery.report(error); }
  }
}
