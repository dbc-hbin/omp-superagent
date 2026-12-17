// allow: SIZE_OK — prompt and PR intake jobs share one atomic schedule/control ledger.
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { compareMessageIds } from "../routing/message-order";
import { authorizeRoute, type Config } from "../config/config";
import { routeKey, type Inbound, type InputRecord, type LaneModel, type Route, type StorePort } from "../contracts";
import { cronLaneId } from "../lane/lane-id";
import { acceptsRestrictedModelSelector, isLaneModel, laneModelArgument } from "../lane/lane-models";
import { existingWorkspace } from "../routing/topic-request";
import { describePrIntake, normalizeIntakeRepository } from "./cron-pr-intake";
import { describeCronSchedule, nextCronTime, parseCronSchedule, type CronSchedule } from "./cron-schedule";
import { messengerCommandText } from "../messaging/messenger-commands";
import { parsePrModeControl, prModeEffects, prModeTarget, type PrIntakeMode } from "../pr/pr-intake-mode";
import { afterPrMessage, prPhysicalEvent, prSentOrder, readPrStopOrder, samePrClock, type PrPhysicalEvent } from "../pr/pr-intake-order";
import { prCronCommand } from "../pr/pr-intake-work";

const jobsKey = "cron:jobs";
export const CRON_RUN_PREFIX = "cron-run:";
const shellDisabled = "Direct shell cron jobs are disabled. Use /cron add with a scheduled OMP lane prompt, which keeps the usual approval checks.";
const manualPrEffects = "manual: discovery only; ask HEAD to set the automation level to review, fix, or merge";
const approvalFallback = "Work above this level is not preapproved. Individual PR actions still require their own checks.";
const stalePrOrder = "This PR intake command predates a newer control. No PR intake settings were changed.";
const slackPrOriginal = "Slack PR controls require an original written message. Send !cron in the allowed channel or the specified thread; a slash invocation has no message timestamp.";
const usage = [
  '/cron add "every 2h" Check the build', '/cron add "in 30m" Remind me',
  '/cron add "schedule" [--cwd "/absolute/path"] [--model provider/id] prompt',
  '/cron add "TZ=Asia/Seoul 0 9 * * 1-5" Summarize CI',
  '/cron list | show ID | pause ID | resume ID | run ID | remove ID',
  '/cron edit ID "schedule" [prompt] | /cron edit ID prompt NEW_PROMPT',
  '/cron pr-add "every 5m" OWNER/REPO | /cron show ID [PR_NUMBER]',
  "Ask HEAD to change a registered repository's PR automation level, or use /cron pr-mode JOB_OR_OWNER/REPO review|fix|merge.",
  `New PR enrollments default to review; existing enrollments without a selected mode remain ${manualPrEffects}.`,
  ...Object.entries(prModeEffects).map(([mode, effects]) => `${mode}: ${effects}`),
  approvalFallback,
].join("\n");

interface JobTiming {
  readonly id: string;
  readonly sourceId: string;
  readonly nextAt: number | null;
  readonly paused: boolean;
  readonly stopBoundary: string | null;
  readonly lastRunId: string | null;
}

interface CronPlacement {
  readonly cwd?: string;
  readonly model?: LaneModel;
}

interface PromptJob extends JobTiming, CronPlacement {
  readonly kind?: "prompt"; // Older prompt jobs have no discriminant.
  readonly schedule: CronSchedule;
  readonly prompt: string;
  /** Legacy records are kept for inspection/removal, never executed or converted to prompts. */
  readonly shell?: true;
}

export interface CronPrJob extends JobTiming {
  readonly kind: "pr-intake";
  readonly repository: string;
  readonly schedule: Exclude<CronSchedule, { kind: "once" }>;
  readonly eligibleAfter: number;
  readonly epoch: string;
  readonly removed: boolean;
  readonly prMode?: PrModeSelection;
}

type CronJob = PromptJob | CronPrJob;
type PrEnrollment = { readonly job: CronPrJob; readonly source: InputRecord };
type PrModeSelection = { readonly mode: PrIntakeMode; readonly sourceId: string };
type PrPolicy = PrModeSelection & { readonly revision: string };

interface HeadPrModeResult {
  readonly status: "read" | "pending" | "clarify" | "rejected";
  readonly targets: readonly { jobId: string; repository: string; mode: PrIntakeMode | "manual"; state: string }[];
  readonly requestedMode?: PrIntakeMode;
  readonly reason?: string;
}

export interface CronManage {
  readonly sourceId: string;
  readonly action: "list" | "show" | "edit" | "pause" | "resume" | "run" | "remove" | "pr-add";
  readonly target?: string;
  readonly schedule?: string;
  readonly prompt?: string;
  readonly mode?: PrIntakeMode;
}

type HeadSelection = CronManage | { readonly action: "pr-mode"; readonly implicit: boolean; readonly sourceId: string; readonly target: string; readonly mode: PrIntakeMode };

interface PendingControl {
  readonly request: HeadSelection;
  readonly expected: string;
  readonly requestId: string;
  readonly generation: number;
  readonly ownerRequestId: string;
  readonly messageId: string;
  readonly resource: string;
}

interface PrOrder {
  readonly membership: string | null;
  readonly control: string | null;
  readonly mode: string | null;
}

class CronPrScopeError extends Error {}

interface CronState {
  readonly jobs: readonly CronJob[];
  readonly registrations: Readonly<Record<string, { readonly fingerprint: string; readonly jobId: string }>>;
}

export interface CronCreate extends CronPlacement {
  readonly sourceId: string;
  readonly schedule: string;
  readonly prompt: string;
}

export interface CronUpdate {
  readonly text: string;
  readonly state?: "cancelled";
  readonly metadata?: Readonly<Record<string, string>>;
  readonly run?: Inbound;
  readonly cancelPending?: string;
}

function reject(text: string): CronUpdate {
  return { text, state: "cancelled" };
}

function unverifiedPrOrder(platform: Route["platform"]): CronUpdate {
  return reject(`PR intake control order could not be verified. Send ${prCronCommand(platform)} show JOB_ID and reply to its confirmed status with a fresh owner request.`);
}

function jobMetadata(state: CronState, changed: CronJob, remove = false) {
  const next = state.jobs.filter(job => job.id !== changed.id);
  if (!remove) next.push(changed);
  return { [jobsKey]: JSON.stringify({ ...state, jobs: next }) };
}

function prRunKey(id: string): string { return `cron-pr:run:${id}`; }

function prRunIdentity(job: CronPrJob): string { return JSON.stringify([job.id, job.epoch]); }

function prModeKey(sourceId: string): string { return `cron-pr:mode:${sourceId}`; }

function prOrderKey(jobId: string): string { return `cron-pr:order:${jobId}`; }

function prStatusKey(sourceId: string): string { return `cron-pr:status:${sourceId}`; }

function originalCronArgument(input: InputRecord): string | undefined {
  return /^\/cron\s+([\s\S]+)$/u.exec(messengerCommandText(input).trim())?.[1];
}

function originalPrMode(input: InputRecord) {
  if (/[\r\n\u2028\u2029]/u.test(input.text)) return null;
  const argument = originalCronArgument(input);
  return argument ? parsePrModeControl(argument) : null;
}

function prModeReceipt(job: CronPrJob, mode: PrIntakeMode): string {
  return JSON.stringify([job.id, job.repository, mode]);
}

function registrationKey(sourceId: string): string { return createHash("sha256").update(sourceId).digest("hex"); }
function pendingKey(ownerId: string): string { return `cron:head-control:${ownerId}`; }
function latestKey(ownerId: string): string { return `cron:latest-steer:${ownerId}`; }

// A joined message can revise or withdraw an earlier request. Do not guess its
// meaning. Until HEAD selects again with the newer source, hold any proposal.
export function recordCronSteer(store: StorePort, ownerId: string, input: InputRecord): void {
  const key = latestKey(ownerId);
  const prior = store.input(store.getMeta(key) ?? ownerId);
  if (prior?.messageId && input.messageId && compareMessageIds(input.route.platform, input.messageId, prior.messageId) === -1) return;
  store.setMeta(key, input.id);
}

function pendingControl(store: StorePort, ownerId: string): PendingControl | null {
  const saved = store.getMeta(pendingKey(ownerId));
  return saved ? JSON.parse(saved) : null;
}

function headModeReceipt(input: InputRecord, job: CronPrJob, mode: PrIntakeMode): string {
  return JSON.stringify({ sourceId: input.id, requestId: input.requestId, generation: input.generation,
    route: routeKey(input.route), messageId: input.messageId, digest: createHash("sha256").update(input.text).digest("hex"),
    // The pending status pins the epoch. A confirmed policy survives pause/resume.
    jobId: job.id, repository: job.repository, mode });
}

function prStatusReceipt(store: StorePort, job: CronPrJob, boundary: string | null): string {
  return JSON.stringify([job.id, boundary, job.epoch, job.paused, job.removed, job.prMode?.sourceId,
    store.getMeta(prOrderKey(job.id))]);
}

function modeMetadata(state: CronState, job: CronPrJob, order: PrOrder, selection: PrModeSelection, receipt: string) {
  return { ...jobMetadata(state, { ...job, prMode: selection }), [prModeKey(selection.sourceId)]: receipt,
    [prOrderKey(job.id)]: JSON.stringify(order) };
}

/** Called inside the primary HEAD settlement transaction, never on tool admission. */
export function settleHeadCron(store: StorePort, owner: InputRecord, cron?: CronJobs): CronUpdate | null {
  const pending = pendingControl(store, owner.id);
  const latest = store.getMeta(latestKey(owner.id));
  if (latest) store.deleteMeta(latestKey(owner.id));
  if (!pending) return null;
  store.deleteMeta(pendingKey(owner.id));
  const { request } = pending;
  const source = store.input(request.sourceId);
  if (!cron || store.getMeta("head:restart-fence") || owner.requestId !== pending.ownerRequestId
    || source?.state !== "done" || source.requestId !== pending.requestId || source.generation !== pending.generation
    || source.generation !== owner.generation || source.messageId !== pending.messageId || routeKey(source.route) !== routeKey(owner.route)
    || store.getMeta(`steering-owner:${source.id}`) !== owner.id || store.getMeta(`user-source:${source.id}`) !== "true")
    return reject("예약 변경을 적용하지 않았습니다. 원래 요청의 정상 완료를 확인하지 못했습니다.");
  if ((latest ?? owner.id) !== source.id)
    return reject("후속 메시지가 있어 이전 예약 변경은 적용하지 않았습니다. 원하는 설정을 알려 주세요.");
  return cron.finishControl(source, pending);
}

function prAddRequest(tail: string) {
  const pair = /^"([^"\r\n]+)"[^\S\r\n\u2028\u2029]+(\S+)$/u.exec(tail);
  if (!pair?.[1] || !pair[2]) return null;
  const repository = normalizeIntakeRepository(pair[2]);
  return repository ? { schedule: pair[1].trim(), repository } : null;
}

function originalPrAdd(text: string) {
  const tail = /^\/cron[^\S\r\n\u2028\u2029]+pr-add[^\S\r\n\u2028\u2029]+(.+)$/u.exec(text.trim())?.[1];
  return tail ? prAddRequest(tail) : null;
}

function runMetadata(job: CronJob, run: Inbound): Readonly<Record<string, string>> {
  return job.kind === "pr-intake" ? { [prRunKey(run.id)]: prRunIdentity(job) } : {};
}

function cronRun(job: CronJob, source: InputRecord, trigger: string, now: number): Inbound {
  return {
    id: `${CRON_RUN_PREFIX}${job.id}:${trigger}`, route: source.route, messageId: source.messageId,
    ...(source.interactionId === undefined ? {} : { interactionId: source.interactionId }),
    ...(source.invocationId === undefined ? {} : { invocationId: source.invocationId }),
    receivedAt: now, attachments: [],
    text: job.kind === "pr-intake" ? `Repository PR intake scan for scheduled job ${job.id}.`
      : `Scheduled job ${job.id}. Execute only the stored owner prompt below. No interactive follow-up, delegation authority, standing approval or new schedule is implied.\n\n${job.prompt}`,
  };
}

function promptText(text: string): string {
  if (!/^"(?:\\.|[^"\\])*"$/s.test(text)) return text;
  try {
    const decoded: unknown = JSON.parse(text);
    return typeof decoded === "string" ? decoded.trim() : text;
  } catch (error) {
    if (error instanceof SyntaxError) return text;
    throw error;
  }
}

class CronPlacementError extends Error {}

function placement({ cwd, model }: CronPlacement, defaultCwd: string) {
  const workspace = cwd === undefined ? defaultCwd
    : typeof cwd === "string" && !/[\r\n\0]/u.test(cwd) && existingWorkspace(cwd);
  if (!workspace) throw new CronPlacementError("Cron cwd must be an existing absolute directory.");
  if (model === undefined) return { cwd: workspace };
  if (!isLaneModel(model) || !acceptsRestrictedModelSelector(model) || model.provider.includes("/")) {
    throw new CronPlacementError("Use one exact OMP model: provider/id.");
  }
  return { cwd: workspace, model: { provider: model.provider, id: model.id } };
}

function promptRegistration(body: string, defaultCwd: string) {
  let cwd: string | undefined;
  let model: LaneModel | undefined;
  while (/^--(?:cwd|model)(?:\s|$)/u.test(body)) {
    const path = /^--cwd\s+"([^"\r\n]+)"(?:\s+|$)/u.exec(body);
    const selector = /^--model\s+([^/\s]+)\/(\S+)(?:\s+|$)/u.exec(body);
    if (path?.[1] && !cwd) {
      cwd = path[1];
      body = body.slice(path[0].length);
    } else if (selector?.[1] && selector[2] && !model) {
      model = { provider: selector[1], id: selector[2] };
      body = body.slice(selector[0].length);
    } else throw new CronPlacementError(usage);
  }
  return { ...placement({ ...(cwd && { cwd }), ...(model && { model }) }, defaultCwd), prompt: promptText(body) };
}

export class CronJobs {
  constructor(private readonly store: StorePort, private readonly config: Config) {}

  private state(): CronState {
    return JSON.parse(this.store.getMeta(jobsKey) ?? '{"jobs":[],"registrations":{}}');
  }

  private source(job: CronJob): InputRecord | null {
    const source = this.store.input(job.sourceId);
    if (job.kind === "pr-intake") {
      return source && source.route.threadId === null && this.originalPrSource(source) ? source : null;
    }
    return source && this.store.getMeta(`user-source:${source.id}`) === "true"
      && authorizeRoute(this.config, source.route) ? source : null;
  }

  private originalMessage(input: InputRecord): boolean {
    return input.messageId === null || !/:edit:\d+[:.]\S+$/.test(input.id)
      && this.store.firstAdmittedMessage(input.route, input.messageId)?.id === input.id;
  }

  private sourceOrder(input: InputRecord): PrPhysicalEvent | null {
    return this.store.getMeta(`user-source:${input.id}`) === "true" && this.originalMessage(input)
      ? prPhysicalEvent(input) : null;
  }

  /** Keep the newest physical stop even if catch-up admits an older stop later. */
  prStopOrder(previousBoundary: string | null, newStop: InputRecord): PrPhysicalEvent | null {
    const order = authorizeRoute(this.config, newStop.route) ? this.sourceOrder(newStop) : null;
    if (order === null || previousBoundary === null) return order;
    const previous = this.stopOrder(previousBoundary);
    if (previous === null || !samePrClock(order, previous)) return null;
    return afterPrMessage(order.platform, order.timestamp, previous.timestamp) ? order : previous;
  }

  private stopOrder(boundary: string): PrPhysicalEvent | null {
    let receipt: unknown;
    try { receipt = JSON.parse(boundary); }
    catch (error) {
      if (error instanceof SyntaxError) return null;
      throw error;
    }
    if (!receipt || typeof receipt !== "object" || !("inputId" in receipt) || typeof receipt.inputId !== "string") return null;
    const input = this.store.input(receipt.inputId);
    return readPrStopOrder(receipt, input && authorizeRoute(this.config, input.route) ? this.sourceOrder(input) : null);
  }

  private stopMessage(boundary: string | null, order: PrPhysicalEvent): string | null {
    const stop = boundary === null ? null : this.stopOrder(boundary);
    return stop && samePrClock(stop, order) ? stop.timestamp : null;
  }

  private originalPrSource(input: InputRecord, submitted = false): boolean {
    const { route } = input;
    const stored = this.store.input(input.id);
    // A voice confirmation can have projected draft text in `text`. It is
    // not a physical owner instruction to open a lane or publish to GitHub.
    return stored !== null && (submitted ? stored.state === "submitted" : stored.state === "pending" || stored.state === "done")
      && routeKey(stored.route) === routeKey(route) && stored.messageId === input.messageId
      && stored.interactionId === input.interactionId && stored.invocationId === input.invocationId
      && route.guildId !== null && route.topicId === undefined
      && authorizeRoute(this.config, route) && this.sourceOrder(stored) !== null;
  }

  /** Metadata survives pause, removal and restarts; these receipts must never reach a model. */
  isPrIntakeRun(input: InputRecord): boolean {
    if (!input.id.startsWith(CRON_RUN_PREFIX)) return false;
    const [id] = input.id.slice(CRON_RUN_PREFIX.length).split(":", 1);
    return this.store.getMeta(prRunKey(input.id)) !== null || this.state().jobs.some(job => job.id === id && job.kind === "pr-intake");
  }

  activePrEnrollment(jobId: string): PrEnrollment | null {
    if (this.store.getMeta("head:restart-fence")) return null;
    const job = this.state().jobs.find(job => job.id === jobId);
    if (job?.kind !== "pr-intake" || job.removed || job.paused
      || job.stopBoundary !== this.store.getMeta("head:stop-boundary")) return null;
    const source = this.source(job);
    return source ? { job, source } : null;
  }

  private prControlSource(inputId: string, allowSlackStatusReply = false, submitted = false): InputRecord | null {
    const source = this.store.input(inputId);
    return source?.target === "main" && (source.route.threadId === null || allowSlackStatusReply && source.route.platform === "slack")
      && source.attachments.length === 0
      && this.store.getMeta(`handoff-source:${inputId}`) === null
      && this.store.getMeta(`activity-source:${inputId}`) === null
      && this.originalPrSource(source, submitted) ? source : null;
  }

  private savedPrMode(job: CronPrJob, parent: Route): PrModeSelection | null {
    const selection = job.prMode;
    if (!selection || typeof selection.sourceId !== "string" || !Object.hasOwn(prModeEffects, selection.mode)) return null;
    const action = this.prControlSource(selection.sourceId, true);
    if (action?.state !== "done" || routeKey({ ...action.route, threadId: null }) !== routeKey(parent)) return null;
    if (action.route.threadId !== null && this.prStatusReply(action)?.[0] !== job.id) return null;
    const receipt = this.store.getMeta(prModeKey(selection.sourceId));
    if (receipt === headModeReceipt(action, job, selection.mode)) return selection;
    if (receipt !== prModeReceipt(job, selection.mode)) return null;
    // Legacy receipts record the resolved mode, not whether it was explicitly commanded.
    const command = originalPrMode(action);
    if (!command) {
      return selection.mode === "review" && originalPrAdd(messengerCommandText(action))?.repository === job.repository ? selection : null;
    }
    return command.mode === selection.mode
      && (command.target === job.id || command.target === job.repository) ? selection : null;
  }

  private prOrder(job: CronPrJob, parent: Route): PrOrder {
    const saved = this.store.getMeta(prOrderKey(job.id));
    if (saved !== null) return JSON.parse(saved);
    // An untouched initial enrollment provides a trustworthy legacy baseline.
    // A legacy pause, removal, or later epoch cannot date prior changes in
    // physical send order: old controllers settled controls in arrival order.
    const enrolled = job.epoch === job.sourceId ? this.prControlSource(job.sourceId) : null;
    const order = enrolled?.state === "done" && routeKey(enrolled.route) === routeKey(parent)
      && originalPrAdd(messengerCommandText(enrolled))?.repository === job.repository ? this.sourceOrder(enrolled)?.timestamp ?? null : null;
    const mode = this.savedPrMode(job, parent);
    const selection = mode && this.prControlSource(mode.sourceId, true);
    return {
      membership: job.removed ? null : order,
      control: job.removed || job.paused ? null : order,
      mode: selection ? this.sourceOrder(selection)?.timestamp ?? null : null,
    };
  }

  private prStatusReply(input: InputRecord): readonly unknown[] | null {
    const { platform } = input.route;
    const replied = platform === "slack" ? input.route.threadId : input.reply?.messageId;
    if (!replied || input.messageId === null) return null;
    const parent = { ...input.route, threadId: null };
    const output = this.store.sentOutputForMessage(parent, replied);
    if (!output || output.remoteId !== replied || routeKey(output.route) !== routeKey(parent)
      || output.id !== `${output.sourceId}:head-control` || !afterPrMessage(platform, input.messageId, prSentOrder(this.store, output))) return null;
    const saved: unknown = JSON.parse(this.store.getMeta(prStatusKey(output.sourceId)) ?? "null");
    return Array.isArray(saved) ? saved : null;
  }

  private repliesToPrStatus(input: InputRecord, job: CronPrJob): boolean {
    const receipt = this.prStatusReply(input);
    return receipt !== null && JSON.stringify(receipt) === prStatusReceipt(this.store, job, this.store.getMeta("head:stop-boundary"));
  }

  /** Read at admission and before each unattended effect; an older revision never regains authority. */
  prPolicy(jobId: string): PrPolicy | null {
    const active = this.activePrEnrollment(jobId);
    if (!active) return null;
    const selection = this.savedPrMode(active.job, active.source.route);
    return selection ? {
      mode: selection.mode, sourceId: selection.sourceId, revision: JSON.stringify([active.job.epoch, selection.sourceId]),
    } : null;
  }

  requireActivePrJob(input: InputRecord, jobId: string, parentRoute?: Route): CronPrJob {
    const scope = parentRoute ?? input.route;
    const parentMatches = parentRoute === undefined || routeKey({ ...input.route, threadId: null }) === routeKey(parentRoute);
    const active = this.activePrEnrollment(jobId);
    if (scope.threadId !== null || !parentMatches || !this.originalPrSource(input) || !active
      || routeKey(active.source.route) !== routeKey(scope)) {
      throw new CronPrScopeError(input.route.platform === "slack" && input.messageId === null
        ? slackPrOriginal : "No active PR intake job with that ID in the authorized parent channel.");
    }
    return active.job;
  }

  followsPrEpoch(input: InputRecord, job: CronPrJob): boolean {
    // The settled add or effective resume opened this epoch. Later controls
    // (including a resume of an already active job) can advance control order.
    const source = this.prControlSource(job.epoch, true);
    if (source?.state !== "done"
      || routeKey({ ...source.route, threadId: null }) !== routeKey({ ...input.route, threadId: null })) return false;
    const event = prPhysicalEvent(input);
    const boundary = prPhysicalEvent(source);
    return event !== null && boundary !== null && afterPrMessage(event.platform, event.timestamp, boundary.timestamp);
  }

  pendingPrRun(input: InputRecord): PrEnrollment | null {
    if (!this.isPrIntakeRun(input) || this.store.getMeta(`user-source:${input.id}`) === "true") return null;
    const [jobId] = input.id.slice(CRON_RUN_PREFIX.length).split(":", 1);
    const live = this.store.input(input.id);
    const active = jobId ? this.activePrEnrollment(jobId) : null;
    return active && live?.state === "pending" && live.target === "main" && active.job.lastRunId === live.id
      && this.store.getMeta(prRunKey(live.id)) === prRunIdentity(active.job)
      && routeKey(live.route) === routeKey(active.source.route) && live.messageId === active.source.messageId
      && live.interactionId === active.source.interactionId && live.invocationId === active.source.invocationId ? active : null;
  }

  private assignment(job: PromptJob) {
    const laneId = cronLaneId(job.id);
    const lane = this.store.lane(laneId);
    return { laneId, cwd: job.cwd ?? lane?.cwd ?? this.config.headCwd, model: lane?.model ?? job.model ?? null };
  }

  private laneHold(job: PromptJob): string | null {
    const id = cronLaneId(job.id);
    if (this.store.getMeta(`lane-quota-hold:${id}`))
      return `Lane ${id} is held for quota. After checking the original run and quota, use /cron resume ${job.id} to keep the same model.`;
    const lane = this.store.lane(id);
    if (!lane || lane.workState === "open") return null;
    return lane.workState === "paused" ? `Lane ${id} is paused. Use lane_resume to resume the lane separately.`
      : `Lane ${id} is ${lane.workState}. Register a new job to use a new lane.`;
  }

  laneForRun(input: InputRecord): { id: string; cwd: string; model?: LaneModel; jobId: string } | null {
    if (!input.id.startsWith(CRON_RUN_PREFIX) || this.isDisabledShellRun(input.id)
      || this.store.getMeta(prRunKey(input.id)) !== null || this.store.getMeta(`user-source:${input.id}`) === "true") return null;
    const [jobId, trigger] = input.id.slice(CRON_RUN_PREFIX.length).split(":", 2);
    if (!jobId || !trigger) return null;
    const job = this.state().jobs.find(job => job.id === jobId);
    if (!job || job.kind === "pr-intake" || job.shell || job.lastRunId !== input.id
      || job.stopBoundary !== this.store.getMeta("head:stop-boundary")) return null;
    const source = this.source(job);
    const live = this.store.input(input.id);
    const id = cronLaneId(job.id);
    // Pause cancels queued receipts atomically. An explicit run while paused is still valid.
    if (!source || !this.originalMessage(source) || live?.state !== "pending" || input.state !== "pending"
      || live.target !== "main" && live.target !== id || live.target !== input.target
      || routeKey(input.route) !== routeKey(live.route) || input.text !== live.text || input.messageId !== live.messageId
      || input.interactionId !== live.interactionId || input.invocationId !== live.invocationId
      || routeKey(live.route) !== routeKey(source.route) || live.messageId !== source.messageId
      || live.interactionId !== source.interactionId || live.invocationId !== source.invocationId) return null;
    return { id, jobId: job.id, cwd: job.cwd ?? this.store.lane(id)?.cwd ?? this.config.headCwd,
      ...(job.model && { model: job.model }) };
  }

  create(input: InputRecord, request: CronCreate, now: number) {
    if (!this.originalMessage(input)) throw new Error("Send a new owner message to create a cron job; edits do not authorize changes.");
    const scheduleText = request.schedule.trim();
    const prompt = request.prompt.trim();
    const state = this.state();
    const sourceKey = registrationKey(input.id);
    // Keep old optionless receipts replayable, independent of later default or filesystem changes.
    const identity = request.cwd === undefined && request.model === undefined ? [scheduleText, prompt]
      : [scheduleText, prompt, request.cwd, request.model?.provider, request.model?.id];
    const fingerprint = createHash("sha256").update(JSON.stringify(identity)).digest("hex");
    const prior = state.registrations[sourceKey];
    if (prior) {
      if (prior.fingerprint !== fingerprint) throw new Error("This request already registered a different job. Ask to edit it in a new message.");
      const job = state.jobs.find(job => job.id === prior.jobId);
      return job ? { id: job.id, status: "already_registered", current: this.status(job),
        ...(job.kind !== "pr-intake" && !job.shell && this.assignment(job)) }
        : { id: prior.jobId, status: "removed" };
    }
    const ownerId = this.store.getMeta(`steering-owner:${input.id}`) ?? input.id;
    if ((this.store.getMeta(latestKey(ownerId)) ?? ownerId) !== input.id || pendingControl(this.store, ownerId)?.request.sourceId === input.id)
      throw new Error("This request was revised or already has a pending change. Use a fresh owner message.");
    const schedule = parseCronSchedule(scheduleText, now);
    if (!schedule || !prompt) throw new Error(`Invalid schedule or missing prompt.\n${usage}`);
    const nextAt = nextCronTime(schedule, now);
    const job: PromptJob = { id: randomUUID(), sourceId: input.id, schedule, prompt, nextAt, ...placement(request, this.config.headCwd),
      paused: false, stopBoundary: this.store.getMeta("head:stop-boundary"), lastRunId: null };
    // The receipt lives in the same write and survives removal of the job.
    const next = { ...state, registrations: { ...state.registrations, [sourceKey]: { jobId: job.id, fingerprint } } };
    this.store.setMeta(jobsKey, jobMetadata(next, job)[jobsKey]);
    return { id: job.id, status: "created", ...this.assignment(job), schedule: describeCronSchedule(schedule), nextAt: new Date(nextAt).toISOString() };
  }

  private timing(job: CronJob, restartHeld = Boolean(this.store.getMeta("head:restart-fence"))) {
    const lastRun = job.lastRunId ? this.store.input(job.lastRunId)?.state ?? "missing" : "none";
    const disabled = job.kind !== "pr-intake" && job.shell === true;
    const held = job.kind !== "pr-intake" && !disabled && this.laneHold(job) !== null;
    const nextAt = disabled || held ? null : job.nextAt;
    const state = disabled ? "disabled" : job.kind === "pr-intake" && job.removed ? "removed"
      : lastRun === "uncertain" || lastRun === "missing" ? "unresolved"
      : job.paused ? "paused" : job.stopBoundary !== this.store.getMeta("head:stop-boundary") ? "head-stopped"
      : held ? "lane-held"
      : job.nextAt === null ? "finished" : restartHeld ? "restart-held" : "scheduled";
    return { nextAt, state, lastRun } as const;
  }

  snapshot(route?: Route, guildId?: string) {
    const scope = route && routeKey(route);
    const restartHeld = Boolean(this.store.getMeta("head:restart-fence"));
    return this.state().jobs.flatMap(job => {
      if (job.kind === "pr-intake" && job.removed) return [];
      const source = this.source(job);
      return source && (scope === undefined || routeKey(source.route) === scope)
        && (guildId === undefined || source.route.platform === "discord" && source.route.guildId === guildId) ? [{
        id: job.id, label: job.kind === "pr-intake" ? job.repository : job.prompt,
        schedule: job.schedule, ...this.timing(job, restartHeld),
      }] : [];
    });
  }

  private status(job: CronJob, proposedMode?: PrIntakeMode): string {
    const { nextAt, state, lastRun: last } = this.timing(job);
    const label = { disabled: "shell disabled", removed: "removed", unresolved: "held (reconcile the original run)", "lane-held": "held by lane",
      paused: "paused", "head-stopped": "held by HEAD stop", "restart-held": "held by HEAD restart", finished: "no next run", scheduled: "scheduled" }[state];
    const intake = job.kind === "pr-intake" ? `; PR intake ${job.repository}` : "";
    let policy = job.kind === "pr-intake" ? `\n${this.prModeStatus(job, proposedMode)}` : "";
    if (job.kind !== "pr-intake" && !job.shell) {
      const { laneId, cwd, model } = this.assignment(job);
      policy = `; OMP lane: ${laneId}; cwd: ${cwd}; model: ${model ? laneModelArgument(model) : "native default pending"}`;
      const hold = this.laneHold(job);
      if (hold) policy += `; ${hold}`;
    }
    return `${job.id} — ${label}${intake}; ${describeCronSchedule(job.schedule)}; next: ${nextAt === null ? "none" : new Date(nextAt).toISOString()}; last: ${last}${job.lastRunId ? ` (${job.lastRunId})` : ""}${policy}`;
  }

  private prModeStatus(job: CronPrJob, proposedMode?: PrIntakeMode): string {
    const source = this.source(job);
    const mode = proposedMode ?? (source ? this.savedPrMode(job, source.route)?.mode : undefined);
    if (!mode) {
      const confirm = job.prMode && source && !job.removed
        ? ` Unverified setting held. Tell HEAD which level to use for ${job.repository}.` : "";
      return `PR intake mode: ${manualPrEffects}.${confirm}`;
    }
    const held = job.paused || job.removed || job.stopBoundary !== this.store.getMeta("head:stop-boundary")
      || Boolean(this.store.getMeta("head:restart-fence"));
    return `PR intake mode: ${mode}${held ? " (inactive)" : ""}; ${prModeEffects[mode]}. ${approvalFallback}`;
  }

  private addPrJob(input: InputRecord, tail: string, now: number): CronUpdate {
    const source = this.prControlSource(input.id, true);
    if (source?.state !== "pending" || routeKey(source.route) !== routeKey(input.route)) {
      return reject(input.route.platform === "slack" && input.messageId === null
        ? slackPrOriginal : "PR intake requires a new authenticated owner request in its parent channel.");
    }
    const request = prAddRequest(tail);
    const written = originalPrAdd(messengerCommandText(source));
    if (!request || !written || written.repository !== request.repository || written.schedule !== request.schedule)
      return reject("Name the repository and recurring interval, or use /cron pr-add with a quoted schedule and OWNER/REPO.");
    return this.enroll(source, request, now);
  }

  private enroll(input: InputRecord, request: { repository: string; schedule: string }, now: number, selected?: PrIntakeMode): CronUpdate {
    const schedule = parseCronSchedule(request.schedule, now);
    if (!schedule || schedule.kind === "once") return reject("PR intake requires a recurring schedule.");
    const mode = selected ?? "review";
    const { repository, schedule: scheduleText } = request;
    const state = this.state();
    const sourceKey = registrationKey(input.id);
    const fingerprint = createHash("sha256").update(JSON.stringify(["pr-intake", scheduleText, repository])).digest("hex");
    const prior = state.registrations[sourceKey];
    const enrollment = state.jobs.find(job => job.kind === "pr-intake" && job.repository === repository);
    if (prior) {
      return prior.fingerprint === fingerprint && enrollment?.id === prior.jobId ? { text: this.status(enrollment) }
        : reject("This owner request already registered a different cron job.");
    }
    const event = prPhysicalEvent(input);
    if (!event) return reject("PR intake requires a verifiable send order.");
    if (this.pendingAfter(repository, event)) return reject(stalePrOrder);
    const { platform, timestamp: order } = event;
    const boundary = this.store.getMeta("head:stop-boundary");
    const stop = this.stopMessage(boundary, event);
    if (stop !== null && !afterPrMessage(platform, order, stop)) return reject(stalePrOrder);
    const parent = { ...input.route, threadId: null };
    if (enrollment?.kind === "pr-intake") {
      const enrolledBy = this.source(enrollment);
      if (!enrolledBy || routeKey(enrolledBy.route) !== routeKey(parent)) {
        return reject("This repository is already reserved by its original parent channel.");
      }
      if (!enrollment.removed) return reject(`This repository is already enrolled as ${enrollment.id}.`);
      const latest = this.prOrder(enrollment, enrolledBy.route).control;
      if (latest !== null && !afterPrMessage(platform, order, latest)) return reject(stalePrOrder);
      if ((latest === null || input.route.threadId !== null) && !this.repliesToPrStatus(input, enrollment))
        return unverifiedPrOrder(platform);
    } else if (input.route.threadId !== null) {
      return reject("Enroll a new PR intake job in the allowed parent channel, not inside a thread.");
    }
    // A removed enrollment is a tombstone: its original route, job identity and
    // prior per-PR receipts must not be reassigned by a fresh /cron pr-add.
    const job: CronPrJob = {
      kind: "pr-intake", id: enrollment?.id ?? randomUUID(), sourceId: enrollment?.sourceId ?? input.id, repository,
      eligibleAfter: now, epoch: input.id, schedule, nextAt: nextCronTime(schedule, now), paused: false,
      removed: false, stopBoundary: stop === null ? null : boundary, lastRunId: enrollment?.lastRunId ?? null,
      prMode: { mode, sourceId: input.id },
    };
    const next = { ...state, registrations: { ...state.registrations, [sourceKey]: { jobId: job.id, fingerprint } } };
    const orderReceipt: PrOrder = { membership: order, control: order, mode: order };
    const command = prCronCommand(platform);
    const held = boundary !== null && job.stopBoundary !== boundary
      ? `\nTo reopen this job after the HEAD stop, send ${command} show ${job.id} and reply to its confirmed status with ${command} resume ${job.id}.`
      : "";
    return { text: `${enrollment ? "Re-enrolled" : "Enrolled"} PR intake. ${this.status(job, mode)}${held}`,
      metadata: { ...jobMetadata(next, job), [prModeKey(input.id)]: selected ? headModeReceipt(input, job, mode) : prModeReceipt(job, mode), [prOrderKey(job.id)]: JSON.stringify(orderReceipt) } };
  }

  private setPrMode(input: InputRecord, argument: string): CronUpdate {
    const source = this.prControlSource(input.id, true);
    if (source?.state !== "pending" || routeKey(source.route) !== routeKey(input.route)) {
      return reject(input.route.platform === "slack" && input.messageId === null
        ? slackPrOriginal : "Ask to change PR automation in the original parent channel using a fresh owner message.");
    }
    const command = parsePrModeControl(argument);
    const written = originalPrMode(source);
    if (!command || !written || command.mode !== written.mode || command.target !== written.target) {
      return reject("Tell HEAD which repository and automation level you want, or use /cron pr-mode JOB_OR_OWNER/REPO review|fix|merge.");
    }
    const event = prPhysicalEvent(source);
    if (!event) return reject("PR intake mode requires an original owner message with a verifiable send order.");
    const state = this.state();
    const matches = this.prModeTargets(state, source, command.target);
    const [job] = matches;
    if (!job || matches.length !== 1) {
      return reject("No unique PR intake job in this parent channel. Specify its job ID or OWNER/REPO.");
    }
    return this.selectMode(source, state, job, command.mode, event, false);
  }

  private selectMode(source: InputRecord, state: CronState, job: CronPrJob, mode: PrIntakeMode, event: PrPhysicalEvent, head: boolean): CronUpdate {
    const order = this.prModeOrder(source, job, event);
    if (order === "stale") return reject(stalePrOrder);
    if (order === "unverified") return unverifiedPrOrder(event.platform);
    const current = this.savedPrMode(job, { ...source.route, threadId: null });
    // Keep the epoch/source pair used by already discovered PRs. A reaffirmation
    // moves only the physical ordering fence, not their effective permissions.
    if (current?.mode === mode) return { text: `PR intake mode unchanged. ${this.status(job)}`,
      metadata: { [prOrderKey(job.id)]: JSON.stringify(order) } };
    const prMode = { mode, sourceId: source.id };
    const receipt = head ? headModeReceipt(source, job, mode) : prModeReceipt(job, mode);
    return { text: `Updated PR intake mode. ${this.status({ ...job, prMode }, mode)}`,
      metadata: modeMetadata(state, job, order, prMode, receipt) };
  }

  private pendingAfter(resource: string, event: PrPhysicalEvent): boolean {
    for (const owner of this.store.inputs("main", "submitted")) {
      const pending = pendingControl(this.store, owner.id);
      if (pending?.resource === resource && pending.request.action !== "show"
        && afterPrMessage(event.platform, pending.messageId, event.timestamp)) return true;
    }
    return false;
  }

  private stableMembership(state: CronState, source: InputRecord, event: PrPhysicalEvent): boolean {
    const parent = { ...source.route, threadId: null };
    return state.jobs.every(job => {
      if (job.kind !== "pr-intake") return true;
      const enrollment = this.store.input(job.sourceId);
      return !!enrollment && (routeKey(enrollment.route) !== routeKey(parent)
        || afterPrMessage(event.platform, event.timestamp, this.prOrder(job, parent).membership));
    });
  }

  private prModeTargets(state: CronState, source: InputRecord, target?: string): CronPrJob[] {
    const parent = routeKey({ ...source.route, threadId: null });
    return state.jobs.filter((job): job is CronPrJob => {
      if (job.kind !== "pr-intake" || job.removed
        || target !== undefined && target !== job.id && target !== job.repository) return false;
      const enrollment = this.source(job);
      return enrollment !== null && routeKey(enrollment.route) === parent;
    });
  }

  private prModeOrder(source: InputRecord, job: CronPrJob, event: PrPhysicalEvent): PrOrder | "stale" | "unverified" {
    const { platform, timestamp: order } = event;
    const latest = this.prOrder(job, { ...source.route, threadId: null });
    const boundary = this.store.getMeta("head:stop-boundary");
    const stop = boundary !== job.stopBoundary ? this.stopMessage(boundary, event) : null;
    if (this.pendingAfter(job.repository, event) || [latest.control, latest.mode, stop].some(previous => previous !== null
      && !afterPrMessage(platform, order, previous))) return "stale";
    const needsProof = latest.control === null || job.prMode !== undefined && latest.mode === null
      || boundary !== job.stopBoundary && stop === null;
    if ((needsProof || source.route.threadId !== null) && !this.repliesToPrStatus(source, job)) return "unverified";
    return { membership: latest.membership ?? (needsProof ? order : null), control: latest.control ?? order, mode: order };
  }

  headPrMode(input: InputRecord, target: string | undefined, mode: PrIntakeMode | undefined, ownerId: string): HeadPrModeResult {
    const source = this.prControlSource(input.id, true, true);
    const event = source && prPhysicalEvent(source);
    if (!source || !event || !source.requestId || source.generation === null || !source.text.trim()
      || source.messageId === null || source.text !== input.text || source.messageId !== input.messageId
      || source.requestId !== input.requestId || source.generation !== input.generation || routeKey(source.route) !== routeKey(input.route)) {
      return { status: "rejected", targets: [], reason: "An original written owner request in the enrolled parent channel is required." };
    }
    const selector = target === undefined ? undefined : prModeTarget(target);
    if (selector === null) return { status: "clarify", targets: [], reason: "Which enrolled repository or job do you mean?" };
    const state = this.state();
    const matches = this.prModeTargets(state, source, selector);
    const parent = { ...source.route, threadId: null };
    if (source.route.threadId !== null && (matches.length !== 1 || !matches[0] || !this.repliesToPrStatus(source, matches[0]))) {
      return { status: "rejected", targets: [], reason: "This thread is not a confirmed current status for that enrollment. Ask in the parent channel." };
    }
    const targets: HeadPrModeResult["targets"] = matches.map(job => ({ jobId: job.id, repository: job.repository,
      mode: this.savedPrMode(job, parent)?.mode ?? "manual", state: this.timing(job).state }));
    const [job] = matches;
    if (!job) return { status: "rejected", targets, reason: "No matching PR intake enrollment in this parent channel." };
    if (mode === undefined) return { status: "read", targets };
    if (matches.length !== 1) return { status: "clarify", targets, reason: "Which enrolled repository or job do you mean?" };
    if (!Object.hasOwn(prModeEffects, mode)) return { status: "rejected", targets, reason: "Unknown PR intake mode." };
    if (this.store.getMeta("head:restart-fence")) return { status: "rejected", targets, reason: "HEAD restart is held." };
    if (selector === undefined && !this.stableMembership(state, source, event))
      return { status: "clarify", targets, reason: "Enrollment changed or its order is unknown. Which repository do you mean?" };
    const order = this.prModeOrder(source, job, event);
    if (order === "stale") return { status: "rejected", targets, reason: "A newer control supersedes this request." };
    if (order === "unverified") {
      this.offerRecovery(source, ownerId, job);
      return { status: "rejected", targets, reason: "Reply directly to the confirmed job status with a fresh request." };
    }
    const reason = this.stage(source, ownerId, { action: "pr-mode", sourceId: source.id, target: job.id, mode,
      implicit: selector === undefined }, job, job.repository);
    return reason ? { status: "rejected", targets, reason } : { status: "pending", targets, requestedMode: mode };
  }

  // Stage only the typed owner choice. Resolve it again under Store.settle's
  // write transaction so timer ticks and concurrent controls are never undone.
  private stage(source: InputRecord, ownerId: string, request: HeadSelection, job: CronJob | undefined, resource: string): string | null {
    const owner = this.store.input(ownerId);
    if (source.state !== "submitted" || !source.messageId || !source.requestId || source.generation === null
      || owner?.state !== "submitted" || !owner.requestId || owner.generation !== source.generation
      || this.store.getMeta(`steering-owner:${source.id}`) !== ownerId || this.store.getMeta("head:restart-fence"))
      return "This control requires an active owner request.";
    if ((this.store.getMeta(latestKey(ownerId)) ?? ownerId) !== source.id)
      return "Use the latest owner correction. An earlier choice cannot override it.";
    if (this.state().registrations[registrationKey(source.id)]) return "This message already registered a job. Use a new owner message to change it.";
    const previous = pendingControl(this.store, ownerId);
    const proposal: PendingControl = { request, resource, expected: this.controlSnapshot(job), ownerRequestId: owner.requestId,
      requestId: source.requestId, generation: source.generation, messageId: source.messageId };
    if (previous && (previous.request.sourceId === source.id || previous.resource !== resource)) {
      return isDeepStrictEqual(previous, proposal) ? null : "A different choice is already pending. Use a fresh owner correction.";
    }
    this.store.setMeta(pendingKey(ownerId), JSON.stringify(proposal));
    return null;
  }

  private controlSnapshot(job?: CronJob): string {
    const boundary = this.store.getMeta("head:stop-boundary");
    if (job?.kind === "pr-intake") return JSON.stringify([prStatusReceipt(this.store, job, boundary), job.schedule]);
    // Refuse an edit if a shortcut changed the same job. Ordinary clock ticks
    // update nextAt and lastRunId independently; neither is a control change.
    return JSON.stringify([boundary, job?.id, job?.sourceId, job?.paused, job?.stopBoundary, job?.schedule, job?.prompt]);
  }

  finishControl(source: InputRecord, pending: PendingControl): CronUpdate {
    const { request, resource } = pending;
    const state = this.state();
    const job = state.jobs.find(item => item.kind === "pr-intake" ? item.repository === resource : item.id === resource);
    if (pending.expected !== this.controlSnapshot(job))
      return reject("대상이나 설정이 변경되어 이전 요청을 적용하지 않았습니다. 현재 설정을 유지합니다.");
    if (request.action === "pr-mode") {
      const event = this.sourceOrder(source);
      if (!event || !this.prControlSource(source.id, true) || job?.kind !== "pr-intake" || job.id !== request.target
        || !this.prModeTargets(state, source, request.target).length
        || request.implicit && !this.stableMembership(state, source, event))
        return reject("등록 대상이 변경되어 PR 자동화 단계를 바꾸지 않았습니다. 저장소를 지정해 주세요.");
      const result = this.selectMode(source, state, job, request.mode, event, true);
      return result.state ? result : { ...result, text: `PR 자동화 · ${job.repository}: ${request.mode} (${this.timing(job).state})` };
    }
    const result = this.managementUpdate(source, request, state, job);
    if (result.state || request.action === "show") return result;
    const label = { "pr-add": "PR 자동화 등록", edit: "예약 수정", pause: "예약 일시정지", resume: "예약 재개",
      run: "실행 대기열에 등록", remove: "예약 해제", list: "예약 조회" }[request.action];
    return { ...result, text: `${label} · ${resource}\n${result.text}` };
  }

  manage(source: InputRecord, ownerId: string, request: CronManage) {
    const { action, target, schedule, prompt, mode } = request;
    const rejected = (reason: string) => ({ status: "rejected", reason });
    if (source.id !== request.sourceId || !this.originalMessage(source) || source.state !== "submitted")
      return rejected("Use a current original owner request.");
    if (action !== "edit" && prompt !== undefined || action !== "pr-add" && mode !== undefined
      || action !== "edit" && action !== "pr-add" && schedule !== undefined || action === "list" && target !== undefined)
      return rejected("Unexpected parameters for this operation.");
    if (action === "list") return { status: "read", jobs: this.snapshot(source.route).map(({ id, label, ...timing }) => ({
      id, label: timing.state === "disabled" ? "Disabled legacy job" : label, ...timing, schedule: describeCronSchedule(timing.schedule),
    })) };
    const state = this.state();
    const selector = target && prModeTarget(target);
    if (!selector) return rejected("Select an exact job ID or PR repository from this conversation.");
    const job = state.jobs.find(item => item.id === selector || item.kind === "pr-intake" && item.repository === selector);
    if (action === "pr-add") {
      if (!normalizeIntakeRepository(selector) || !schedule || mode !== undefined && !Object.hasOwn(prModeEffects, mode))
        return rejected("Specify the PR repository, recurring schedule and an optional automation level.");
    } else if (!job || job.kind === "pr-intake" && job.removed && action !== "show" || !this.inScope(job, source)) {
      return rejected("No matching job in this conversation.");
    }
    if (action === "show" && job) {
      if (job.kind === "pr-intake") {
        this.offerRecovery(source, ownerId, job);
        return { status: "read", id: job.id, summary: this.status(job), offers: describePrIntake(this.store, job, null) };
      }
      return { status: "read", id: job.id, summary: this.status(job), prompt: job.shell ? undefined : job.prompt };
    }
    const choice = { ...request, target: selector };
    const preview = this.managementUpdate(source, choice, state, job);
    if (preview.state) return rejected(preview.text);
    const resource = job?.kind === "pr-intake" ? job.repository : selector;
    const reason = this.stage(source, ownerId, choice, job, resource);
    return reason ? rejected(reason) : { status: "pending", action, target: resource };
  }

  private inScope(job: CronJob, input: InputRecord): boolean {
    const origin = this.source(job);
    return !!origin && (routeKey(origin.route) === routeKey(input.route) || job.kind === "pr-intake"
      && input.route.platform === "slack" && routeKey(origin.route) === routeKey({ ...input.route, threadId: null })
      && this.repliesToPrStatus(input, job));
  }

  private managementUpdate(input: InputRecord, request: CronManage, state: CronState, job?: CronJob): CronUpdate {
    const { action, target, schedule, prompt } = request;
    const now = Date.now();
    if (!this.originalMessage(input) || this.store.getMeta("head:restart-fence")) return reject("Owner control is no longer available.");
    if ((action === "pr-add" || job?.kind === "pr-intake") && !this.prControlSource(input.id, true, input.state === "submitted"))
      return reject("PR automation needs an original written owner message in its enrolled parent.");
    if (action === "show" && job?.kind === "pr-intake" && this.inScope(job, input)) {
      return { text: `${this.status(job)}\n이 상태 메시지에 원하는 변경을 직접 답장해 주세요.`,
        metadata: { [prStatusKey(input.id)]: prStatusReceipt(this.store, job, this.store.getMeta("head:stop-boundary")) } };
    }
    if (action === "pr-add" && target && schedule) {
      return this.enroll(input, { repository: target, schedule: schedule.trim() }, now, request.mode ?? "review");
    }
    if (!job || !this.inScope(job, input) || job.kind === "pr-intake" && job.removed)
      return reject("The job is no longer available in this conversation.");
    if (action === "edit" && job.kind !== "pr-intake") return this.editPrompt(state, job, schedule, prompt, now);
    if (action === "edit" && (!schedule || prompt !== undefined)) return reject("PR jobs accept only a recurring schedule edit.");
    if (!["edit", "pause", "resume", "run", "remove"].includes(action)) return reject("Invalid control.");
    return this.changeJob(input, state, job, this.source(job)!, action, now, true, schedule);
  }

  private editPrompt(state: CronState, job: PromptJob, timing: string | undefined, task: string | undefined, now: number): CronUpdate {
    if (job.shell) return reject(shellDisabled);
    const schedule = timing === undefined ? job.schedule : parseCronSchedule(timing.trim(), now);
    const prompt = task === undefined ? job.prompt : task.trim();
    if (!schedule || !prompt || timing === undefined && task === undefined) return reject("Specify a valid schedule or nonempty task.");
    const next = { ...job, prompt, schedule, nextAt: timing === undefined ? job.nextAt : nextCronTime(schedule, now) };
    return { text: `Updated cron job. ${this.status(next)}`, metadata: jobMetadata(state, next) };
  }

  // A recovery proof must be a real, delivered status, not a model's paraphrase.
  private offerRecovery(source: InputRecord, ownerId: string, job: CronPrJob): void {
    if (source.route.threadId !== null || !this.prControlSource(source.id, false, true)) return;
    const boundary = this.store.getMeta("head:stop-boundary");
    const latest = this.prOrder(job, source.route);
    const event = this.sourceOrder(source);
    if (!event || latest.control !== null && (!job.prMode || latest.mode !== null)
      && (boundary === null || job.stopBoundary === boundary || this.stopMessage(boundary, event) !== null)) return;
    if (!pendingControl(this.store, ownerId))
      this.stage(source, ownerId, { action: "show", sourceId: source.id, target: job.id }, job, job.repository);
  }

  control(input: InputRecord, argument: string, now: number): CronUpdate {
    const [, action = "", tail = ""] = /^(\S+)(?:\s+([\s\S]*))?$/.exec(argument) ?? [];
    if (!action || action === "help" && !tail) return { text: usage };
    const state = this.state();
    const slackRecovery = input.route.platform === "slack" && input.route.threadId !== null
      && ["pause", "resume", "remove", "delete"].includes(action);
    const parent = routeKey({ ...input.route, threadId: null });
    const scoped = state.jobs.flatMap(job => {
      const source = this.source(job);
      return source && (routeKey(source.route) === routeKey(input.route)
        || slackRecovery && job.kind === "pr-intake" && routeKey(source.route) === parent && this.repliesToPrStatus(input, job))
        ? [{ job, source }] : [];
    });
    if (action === "list" && !tail) {
      const current = scoped.filter(({ job }) => job.kind !== "pr-intake" || !job.removed);
      return { text: current.length ? current.map(({ job }) => this.status(job)).join("\n") : "No cron jobs in this conversation." };
    }
    const [, id, details = ""] = /^(\S+)(?:\s+([\s\S]*))?$/.exec(tail) ?? [];
    const found = scoped.find(({ job }) => job.id === id);
    if (action === "show" && found) {
      const { job } = found;
      if (job.kind === "pr-intake") {
        const number = details && /^[1-9]\d*$/.test(details) ? Number(details) : null;
        if (details && (number === null || !Number.isSafeInteger(number))) return reject(usage);
        const summary = `${this.status(job)}\n\n${describePrIntake(this.store, job, number)}`;
        const source = this.prControlSource(input.id);
        const event = source && prPhysicalEvent(source);
        if (number !== null || source?.state !== "pending" || !event
          || routeKey(source.route) !== routeKey(found.source.route)
          || originalCronArgument(source)?.split(/\s+/u).join(" ") !== `show ${job.id}`) return { text: summary };
        const boundary = this.store.getMeta("head:stop-boundary");
        const latest = this.prOrder(job, source.route);
        const stopUnordered = boundary !== null && job.stopBoundary !== boundary && this.stopMessage(boundary, event) === null;
        if (!stopUnordered && latest.control !== null && (!job.prMode || latest.mode !== null)) return { text: summary };
        const command = prCronCommand(event.platform);
        const next = job.removed ? `the explicit ${command} pr-add command for this repository`
          : `${command} resume ${job.id} to reopen it, or another explicit control naming this job`;
        return { text: `To prove this is a new control, reply directly to this status with ${next}.\n\n${summary}`,
          metadata: { [prStatusKey(source.id)]: prStatusReceipt(this.store, job, boundary) } };
      }
      if (!details) return { text: job.shell === true ? this.status(job) : `${this.status(job)}\n\nPrompt:\n${job.prompt}` };
    }
    if (this.store.getMeta("head:restart-fence")) return reject("Gateway and HEAD restart is held. No cron job was changed.");
    if (!this.originalMessage(input)) {
      return reject("Send a new owner message to change a cron job; edits do not authorize changes.");
    }
    if (action === "pr-add") return this.addPrJob(input, tail, now);
    if (action === "pr-mode") return this.setPrMode(input, argument);
    const boundary = this.store.getMeta("head:stop-boundary");
    if (action === "add" || action === "create" || action === "edit") {
      if (action === "edit" && !found) return reject("No cron job with that ID in this conversation.");
      const previous = action === "edit" ? found?.job : undefined;
      if (previous?.kind === "pr-intake") return reject("PR intake jobs cannot be edited as prompt jobs. To change the schedule, remove and re-enroll it here.");
      if (previous?.shell === true || !previous && /^shell(?:\s|$)/u.test(tail)) return reject(shellDisabled);
      const body = previous ? details : tail;
      const pair = /^"([^"\r\n]+)"(?:\s+([\s\S]+))?$/.exec(body);
      if (previous) {
        const prompt = pair ? (pair[2] ? promptText(pair[2]) : undefined)
          : /^prompt\s+/.test(body) ? promptText(body.replace(/^prompt\s+/, "")) : "";
        return this.editPrompt(state, previous, pair?.[1], prompt, now);
      }
      const schedule = pair && parseCronSchedule(pair[1]!.trim(), now);
      const invalid = `Invalid schedule or missing prompt. Recurring intervals must be at least one minute.\n${usage}`;
      if (!schedule) return reject(invalid);
      let job: PromptJob;
      try {
        job = { ...promptRegistration(pair[2] ?? "", this.config.headCwd), id: randomUUID(), sourceId: input.id,
          schedule, nextAt: nextCronTime(schedule, now), paused: false, stopBoundary: boundary, lastRunId: null };
      } catch (error) {
        if (error instanceof CronPlacementError) return reject(error.message);
        throw error;
      }
      if (!job.prompt) return reject(invalid);
      return { text: `Created cron job. ${this.status(job)}`, metadata: jobMetadata(state, job) };
    }
    if (!["show", "pause", "resume", "run", "remove", "delete"].includes(action) || !id || details) return reject(usage);
    if (!found) return reject("No cron job with that ID in this conversation.");
    return this.changeJob(input, state, found.job, found.source, action, now, false);
  }

  private changeJob(input: InputRecord, state: CronState, job: CronJob, source: InputRecord, action: string,
    now: number, head: boolean, timing?: string): CronUpdate {
    const boundary = this.store.getMeta("head:stop-boundary");
    let orderMetadata: Readonly<Record<string, string>> = {};
    if (job.kind === "pr-intake") {
      const prControl = this.prControlSource(input.id, true, head && input.state === "submitted");
      const event = prControl && prPhysicalEvent(prControl);
      if (job.removed || !prControl || !event || !head && (prControl.state !== "pending"
        || originalCronArgument(prControl)?.split(/\s+/u).join(" ") !== `${action} ${job.id}`))
        return reject(input.route.platform === "slack" && input.messageId === null ? slackPrOriginal
          : "PR intake changes require an original owner request with verifiable send order.");
      const { platform, timestamp: order } = event;
      const latest = this.prOrder(job, source.route);
      const heldByStop = action === "resume" && job.stopBoundary !== boundary;
      const stop = heldByStop ? this.stopMessage(boundary, event) : null;
      if (this.pendingAfter(job.repository, event) || [latest.control, latest.mode, stop].some(previous => previous !== null
        && !afterPrMessage(platform, order, previous))) return reject(stalePrOrder);
      if ((latest.control === null || heldByStop && stop === null || input.route.threadId !== null)
        && !this.repliesToPrStatus(prControl, job)) return unverifiedPrOrder(platform);
      const membership = action === "remove" || action === "delete" ? order : latest.membership ?? order;
      orderMetadata = { [prOrderKey(job.id)]: JSON.stringify({ ...latest, control: order, membership }) };
      if (action === "edit") {
        const schedule = timing && parseCronSchedule(timing.trim(), now);
        if (!schedule || schedule.kind === "once") return reject("PR intake requires a recurring schedule.");
        const next = { ...job, schedule, nextAt: nextCronTime(schedule, now) };
        return { text: `Updated PR schedule. ${this.status(next)}`, metadata: { ...jobMetadata(state, next), ...orderMetadata } };
      }
    }
    const last = job.lastRunId ? this.store.input(job.lastRunId) : null;
    const cancelPending = last?.state === "pending" ? { cancelPending: last.id } : {};
    if (action === "remove" || action === "delete" || action === "pause") {
      const remove = action !== "pause";
      const cancellation = cancelPending.cancelPending ? " Its queued run was cancelled." : "";
      const active = last?.state === "submitted" || last?.state === "uncertain" ? " Its submitted or uncertain run was not interrupted." : "";
      const changed = job.kind === "pr-intake" ? { ...job, paused: true, removed: remove } : { ...job, paused: true };
      return { text: `${remove ? "Removed" : "Paused"} cron job ${job.id}.${cancellation}${active}`,
        metadata: { ...jobMetadata(state, changed, remove && job.kind !== "pr-intake"), ...orderMetadata }, ...cancelPending };
    }
    if (job.kind !== "pr-intake" && job.shell === true) return reject(shellDisabled);
    if (last?.state === "uncertain" || job.lastRunId && !last) {
      const resolve = last?.target && last.target !== "main" ? `/resolve --lane ${last.id}` : "/resolve";
      return reject(`The previous cron run ${job.lastRunId} is uncertain. Inspect it and use ${resolve} before running again.`);
    }
    if (action === "resume") {
      const laneId = cronLaneId(job.id);
      const quotaKey = `lane-quota-hold:${laneId}`;
      const quota = job.kind !== "pr-intake" && this.store.getMeta(quotaKey);
      if (quota) {
        const failed = this.store.input(quota);
        if (failed?.target !== laneId || failed.state !== "cancelled" || this.store.getMeta(`lane-quota:${quota}`) !== "true"
          || this.laneBusy(job)) return reject(`Check the original quota failure and resolve outstanding work or approvals on ${laneId} first.`);
      }
      if (!quota && job.nextAt === null && job.stopBoundary === boundary) return reject("This one-shot has no next run. Edit the schedule or use /cron run.");
      const resuming = quota || job.paused || job.stopBoundary !== boundary;
      const nextAt = resuming && job.nextAt !== null ? nextCronTime(job.schedule, now) : job.nextAt;
      const next = job.kind === "pr-intake" && resuming
        ? { ...job, paused: false, stopBoundary: boundary, nextAt, eligibleAfter: now, epoch: input.id }
        : { ...job, paused: false, stopBoundary: boundary, nextAt };
      const stale = job.kind !== "pr-intake" && job.stopBoundary !== boundary ? cancelPending : {};
      if (quota) return {
        text: `Quota hold cleared on ${laneId}. The model is unchanged and the failed run was not replayed. `
          + (nextAt === null ? `Use /cron run ${job.id} for a new run.` : `Next: ${new Date(nextAt).toISOString()}.`),
        metadata: { ...jobMetadata(state, next), [quotaKey]: "" },
      };
      const message = nextAt === null ? `Stop cleared. Use /cron run ${job.id} for another run.` : "Resumed cron job.";
      return { text: `${message} ${this.status(next)}`, metadata: { ...jobMetadata(state, next), ...orderMetadata }, ...stale };
    }
    if (job.kind === "pr-intake" && !this.activePrEnrollment(job.id)) return reject("Resume this PR intake job before running it.");
    if (job.stopBoundary !== boundary) return reject(`Held by HEAD stop. Use /cron resume ${job.id} before running it.`);
    const hold = job.kind !== "pr-intake" && this.laneHold(job);
    if (hold) return reject(hold);
    if (last?.state === "pending" || last?.state === "submitted") return reject(`Cron run ${last.id} is already queued or running.`);
    if (this.laneBusy(job)) return reject(`Cron job ${job.id} has outstanding work or an approval.`);
    const run = cronRun(job, source, input.id, now);
    return { text: `Queued cron run ${run.id}. The schedule is unchanged; queued is not completed.`,
      metadata: { ...jobMetadata(state, this.recordRun(job, run)), ...runMetadata(job, run), ...orderMetadata }, run };
  }

  private laneBusy(job: CronJob): boolean {
    if (job.kind === "pr-intake") return false;
    const lane = cronLaneId(job.id);
    return this.store.approvals(lane).length > 0 || this.store.queueStates(lane).length > 0;
  }

  private recordRun(job: CronJob, run: Inbound): CronJob {
    if (job.kind === "pr-intake") return { ...job, lastRunId: run.id };
    return { ...job, cwd: job.cwd ?? this.assignment(job).cwd, lastRunId: run.id };
  }

  /** Both legacy marker formats were saved with the run and survive job removal. */
  isDisabledShellRun(id: string): boolean {
    return id.startsWith(CRON_RUN_PREFIX) && this.store.getMeta(`cron-shell:${id}`) !== null;
  }

  private scheduled(job: CronJob, boundary: string | null): job is CronJob & { nextAt: number } {
    return job.nextAt !== null && !job.paused && job.stopBoundary === boundary
      && (job.kind === "pr-intake" ? !job.removed : job.shell !== true);
  }

  hasScheduledWork(): boolean {
    const boundary = this.store.getMeta("head:stop-boundary");
    return this.state().jobs.some(job => this.scheduled(job, boundary) && this.source(job) !== null);
  }

  poll(now: number): void {
    if (this.store.getMeta("head:restart-fence")) return;
    let state = this.state();
    const boundary = this.store.getMeta("head:stop-boundary");
    const scheduled = state.jobs.filter((job): job is CronJob & { nextAt: number } =>
      this.scheduled(job, boundary) && job.nextAt <= now);
    for (const job of scheduled.sort((left, right) => left.nextAt - right.nextAt)) {
      const source = this.source(job);
      if (!source || job.kind !== "pr-intake" && this.laneHold(job)) continue;
      const last = job.lastRunId ? this.store.input(job.lastRunId) : null;
      if (last?.state === "uncertain" || job.lastRunId && !last) continue;
      const active = last?.state === "pending" || last?.state === "submitted" || this.laneBusy(job);
      if (active && job.schedule.kind === "once") continue;
      const schedule = job.schedule;
      const nextAt = schedule.kind === "once" ? null : schedule.kind === "interval"
        ? job.nextAt + (Math.floor((now - job.nextAt) / schedule.milliseconds) + 1) * schedule.milliseconds
        : nextCronTime(schedule, now);
      // The durable next time advances atomically with this receipt. Use a
      // unique execution identity even if an explicit edit revisits a clock slot.
      const run = active ? null : cronRun(job, source, randomUUID(), now);
      const next = { ...(run ? this.recordRun(job, run) : job), nextAt };
      state = { ...state, jobs: state.jobs.map(current => current.id === job.id ? next : current) };
      const committed = JSON.stringify(state);
      if (run) this.store.receive(run, "main", { [jobsKey]: committed, ...runMetadata(job, run) });
      else this.store.setMeta(jobsKey, committed);
    }
  }
}
