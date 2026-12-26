import { parseJsonStringArray, tryParseJson } from "@oh-my-pi/pi-utils/json";
import { isRecord } from "@oh-my-pi/pi-utils/type-guards";
import { routeKey, type InputRecord, type Lane, type OutputRecord, type StorePort } from "../contracts";
import { hasExactJsonPropertyCount } from "../pr/pr-github-schema";

export interface CommitmentRequest {
  sourceId: string;
  /** Exact visible promise, not a prompt to execute later. */
  promise: string;
  language?: "ko" | "en";
  trigger: "at" | "lane_finished" | "check_passed" | "next_progress";
  dueAt?: number;
  laneId?: string;
  checkId?: string;
}

export function validateCommitment(request: CommitmentRequest): void {
  const { promise, trigger, dueAt, laneId, checkId } = request;
  if (typeof promise !== "string" || !promise.trim() || promise.length > 1000)
    throw new Error("Provide the exact sentence HEAD will send (1–1000 characters)");
  if (request.language !== undefined && request.language !== "ko" && request.language !== "en")
    throw new Error("Report language must be ko or en");
  if (trigger === "at" ? dueAt === undefined || !Number.isSafeInteger(dueAt) || dueAt <= 0 || dueAt > 8640000000000000 : dueAt !== undefined)
    throw new Error("Only an at commitment takes a dueAt timestamp in epoch milliseconds");
  if (laneId !== undefined && (typeof laneId !== "string" || !laneId.trim())
    || (trigger === "lane_finished" || trigger === "check_passed") && !laneId)
    throw new Error("A managed lane is required for this commitment");
  if (trigger === "check_passed" ? typeof checkId !== "string" || !checkId.trim() : checkId !== undefined)
    throw new Error("Only a check_passed commitment takes a checkId");
  if (!["at", "lane_finished", "check_passed", "next_progress"].includes(trigger))
    throw new Error("Unsupported report trigger");
}

/** Only newly observed native evidence counts; commentary is handled by its own delivery receipt. */
export function evidenceKey(store: StorePort, lane: Lane): string | null {
  const event = lane.observation;
  if (!event?.lastEvidence || event.generation !== lane.generation || event.sessionId !== lane.sessionId) return null;
  const input = store.input(event.inputId);
  if (input?.target !== lane.id || input.generation !== event.generation || input.requestId !== event.requestId) return null;
  return JSON.stringify([event.inputId, event.requestId, event.lastEvidence.at, event.lastEvidence.fingerprint]);
}

export function finalAnswer(output: OutputRecord): boolean {
  return !output.picker && !output.resultAttachment && !!output.text.trim()
    && (output.id === `${output.sourceId}:answer` || output.id === `${output.sourceId}:answer:done`);
}

export function promiseAnswer(store: StorePort, source: InputRecord, output: OutputRecord): boolean {
  if (routeKey(source.route) !== routeKey(output.route) || output.picker || output.resultAttachment) return false;
  const owner = output.sourceId;
  if (source.id === owner) {
    const progress = store.getMeta(`progress-output:${output.id}`);
    return finalAnswer(output) || !!progress && JSON.parse(progress).inputId === source.id;
  }
  // Joined turns share the root answer only with explicit native proof. The
  // transient list is consumed on delivery, so bind while settling the turn.
  if (!finalAnswer(output) || store.getMeta(`steering-owner:${source.id}`) !== owner
    || store.input(owner)?.generation !== source.generation) return false;
  const joined = store.getMeta(`${output.route.platform}-head-followups:${output.id}`);
  if (joined === null) return false;
  const ids = parseJsonStringArray(joined);
  if (!ids) throw new Error("Invalid stored HEAD follow-up IDs");
  return ids.includes(source.id);
}

function ownTurn(store: StorePort, request: CommitmentRequest, input: InputRecord): boolean {
  return input.id === request.sourceId || store.disposition.deferredSource(input)?.id === request.sourceId;
}

/** A report can speak for its own request, or for the exact lane being watched. */
export function reportSource(store: StorePort, request: CommitmentRequest, input: InputRecord): boolean {
  if (input.target !== "main" || input.discordPeerBotId) return false;
  if (ownTurn(store, request, input)) return true;
  if (!input.id.startsWith("report:")) return false;
  const run = store.input(input.id.slice("report:".length).replace(/:done$/, ""));
  if (!run?.target || run.target === "main" || run.state !== "done" || !run.requestId
    || store.getMeta(`dispatch-failed:${run.id}`) || store.latestLaneRun(run.target)?.id !== run.id
    || store.lane(run.target)?.generation !== run.generation) return false;
  const owner = store.ownerSource(run.id);
  return !!owner && !owner.discordPeerBotId && owner.state !== "cancelled" && owner.state !== "uncertain"
    && store.ownerSource(input.id)?.id === owner.id
    && (request.laneId ? run.target === request.laneId : owner.id === request.sourceId);
}

/** Only next_progress is satisfied by a new observation without a HEAD declaration. */
export function progressReport(store: StorePort, request: CommitmentRequest, output: OutputRecord): boolean {
  if (!output.text.trim() || output.picker || output.resultAttachment) return false;
  const id = output.sourceId;
  const progress = store.getMeta(`progress-output:${output.id}`);
  if (progress) {
    const { inputId } = JSON.parse(progress) as { inputId: string };
    const turn = store.input(inputId);
    return request.laneId ? turn?.target === request.laneId : !!turn && id === inputId && ownTurn(store, request, turn);
  }
  const input = store.input(id);
  if (input?.state !== "done") return false;
  if (ownTurn(store, request, input)) return !request.laneId && (finalAnswer(output) || output.id.startsWith(`${id}:job-result:`));
  if (!finalAnswer(output)) return false;
  if (id.startsWith("pr-observation:")) {
    const origin = store.getMeta(`activity-source:${id}`);
    const turn = origin && store.input(origin);
    return !request.laneId && !!turn && ownTurn(store, request, turn) && !!store.getMeta(`pr-observation:${id}`);
  }
  return reportSource(store, request, input);
}

export function reviewDecision(text?: string): { delivered: string } | { report: string } | null {
  if (!text) return null;
  const value = tryParseJson(text);
  if (!isRecord(value) || !hasExactJsonPropertyCount(text, 1)) return null;
  if ("delivered" in value && typeof value.delivered === "string" && value.delivered.trim())
    return { delivered: value.delivered };
  if ("report" in value && typeof value.report === "string" && value.report.trim())
    return { report: value.report.trim() };
  return null;
}

/** Fixed readback only. Do not relay lane claims, re-run work, or treat a check as task acceptance. */
export function statusText(_source: InputRecord, lane: Lane | null, request: CommitmentRequest): string {
  const ko = request.language === "ko";
  const prefix = lane ? (ko ? `레인 ${lane.id}: ` : `Lane ${lane.id}: `) : "";
  if (request.trigger === "check_passed") return prefix + (ko ? `검사 ${request.checkId} 통과가 확인되었습니다.` : `Check ${request.checkId} passed.`);
  if (lane?.workState === "completed") return prefix + (ko ? "완료로 기록되었습니다." : "Recorded as completed.");
  if (request.trigger === "next_progress") return prefix + (ko
    ? "새 진행 근거가 기록되었습니다. 완료 확인은 아직입니다."
    : "New progress evidence was recorded. Completion is not confirmed.");
  if (lane?.workState === "paused") return prefix + (ko ? "현재 일시정지 상태입니다." : "Currently paused.");
  if (lane?.runtimeState === "interrupted") return prefix + (ko
    ? "실행이 중단된 상태로 기록되어 결과를 확인할 수 없습니다."
    : "Execution was interrupted; the outcome is unconfirmed.");
  if (lane?.observation?.waiting) return prefix + (ko
    ? "마지막 보고는 대기 상태입니다. 아직 완료가 확인되지 않았습니다."
    : "The last observation reported a wait. Completion is not confirmed.");
  return prefix + (ko ? "약속한 보고 시간입니다. 아직 이 요청의 최종 결과가 확인되지 않았습니다."
    : "Scheduled update: no confirmed final result for this request yet.");
}
