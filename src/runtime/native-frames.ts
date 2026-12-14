import type { DialogResponse, LaneModel, LanePresetSnapshot, LocalHostIdentity } from "../contracts";
import type { FastModeState } from "../omp/host-protocol";
import { parseTextSignature } from "@oh-my-pi/pi-ai/providers/openai-shared";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { PROVIDER_REFUSAL_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/provider-refusal";
import { answerModelLabel } from "../messaging/answer-model";
import { nativeRequestScope, nativeTerminalOutcome, writtenRequest, type NativeRequestOwner } from "../omp/native-outcome";
import { headRecoveryEvidence, laneQuotaExhausted, type RecoveryJournalOwner } from "./head-recovery";

export interface RuntimeState {
  sessionFile?: string;
  sessionId: string;
  readonly journalCursorVersion?: 1;
  readonly replyVoiceVersion?: 1 | 2;
  readonly workerResultVersion?: 1;
  readonly managedSuperkitCommands?: readonly string[];
  readonly fastMode?: FastModeState;
  model?: LaneModel | null;
  /** Exact active identity eligible on the owned lane Host; null is a refusal, omission is legacy. */
  readonly laneModelAvailable?: LaneModel | null;
  /** Present on lane Hosts that accept a continuation only on this native run. */
  readonly laneModelRun?: number;
  thinkingLevel?: string;
  configuredThinkingLevel?: string | null;
  thinkingLevels?: readonly string[];
  isCompacting?: boolean;
  queuedMessageCount?: number;
  contextUsage?: { tokens: number | null; contextWindow: number; percent: number | null } | null;
  settingsScope?: "session" | "persistent";
  modelSettings?: LanePresetSnapshot;
  mutationHeld?: boolean;
  hostPid?: number;
  readonly instanceKey?: string;
  isSettled: boolean;
  isStreaming: boolean;
  hasPendingAsyncWork?: boolean;
  hasOwnedRunningWork?: boolean;
  headJobs?: { running: readonly string[]; awaitingOnly: boolean };
  pendingUiRequests?: Record<string, unknown>[];
  goal?: { enabled?: boolean; mode?: string; goal?: { id?: string; status?: string } } | null;
}
/** The production adapter is HostConnection; tests inject only its transport boundary. */
export interface RuntimeHost {
  readonly localIdentity?: LocalHostIdentity;
  assertPrReviewOnly?(cwd: string): Promise<void>;
  client: {
    getState(): Promise<RuntimeState>;
    abortAndRestoreQueue(): Promise<unknown>;
    getSubagents(): Promise<Array<{ id: string }>>;
    cancelSubagent(id: string): Promise<unknown>;
  };
  exited: Promise<unknown>;
  request(command: Record<string, unknown>, id?: string): Promise<unknown>;
  uiResponse(id: string, response: DialogResponse): void;
  onFrame(listener: (frame: Record<string, unknown>) => void): () => void;
  close(): Promise<void>;
}

export interface NativePromptResult {
  readonly status: string;
  readonly agentInvoked: boolean;
  readonly goalResume?: true;
  readonly quota?: true;
  readonly httpStatus?: number;
  readonly retryable?: boolean;
}

export function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" ? value as Record<string, unknown> : {};
}
export function successful(value: unknown, operation: string): Record<string, unknown> {
  const envelope = record(value);
  if (envelope.success !== true) throw new Error(`${operation} was not acknowledged by the native host`);
  return record(envelope.data);
}
export function recoveryEvidenceFromReply(response: unknown, owner: RecoveryJournalOwner, operation: string) {
  const { entries } = successful(response, operation);
  return Array.isArray(entries) ? headRecoveryEvidence(entries, owner) : null;
}
export function nativePromptResult(frame: Record<string, unknown>): NativePromptResult {
  const result = { status: String(frame.status), agentInvoked: frame.agentInvoked === true };
  if (frame.status !== "error") return result;
  const error = record(frame.error);
  return { ...result, ...(laneQuotaExhausted(error) ? { quota: true } : {}),
    ...(typeof error.httpStatus === "number" && Number.isInteger(error.httpStatus) && error.httpStatus >= 400 && error.httpStatus <= 599
      ? { httpStatus: error.httpStatus } : {}),
    ...(typeof error.retryable === "boolean" ? { retryable: error.retryable } : {}) };
}

export function restartPromptOutcome(entries: unknown[], owner: NativeRequestOwner): NativePromptResult | undefined {
  const scope = nativeRequestScope(entries, owner);
  const outcome = scope && nativeTerminalOutcome(scope);
  return outcome ? nativePromptResult({ ...outcome, agentInvoked: true }) : undefined;
}

function textSignature(part: unknown): Partial<NonNullable<ReturnType<typeof parseTextSignature>>> {
  const signature = record(part).textSignature;
  return parseTextSignature(typeof signature === "string" ? signature : undefined) ?? {};
}
export function assistantText(value: unknown): string | null {
  const message = record(value);
  if (message.role !== "assistant" || !Array.isArray(message.content)) return null;
  const text = message.content.filter(part => record(part).type === "text"
    && textSignature(part).phase !== "commentary"
    && (message.stopReason !== "toolUse" || textSignature(part).phase === "final_answer"))
    .map(part => String(record(part).text ?? "")).join("");
  return text.trim() ? text : null;
}

export function assistantAnswerModel(value: unknown, thinkingLevel?: string): string | undefined {
  const message = record(value);
  const model = message.upstreamModel ?? message.model;
  if (message.role !== "assistant" || typeof message.provider !== "string" || typeof model !== "string") return;
  return answerModelLabel("omp", { provider: message.provider, id: model }, thinkingLevel);
}

/** Read the effective effort at this journal prefix; a native clear replaces the seed. */
export function nativeThinkingLevel(entries: readonly SessionEntry[], initial?: string): string | undefined {
  const change = entries.findLast(entry => entry.type === "thinking_level_change");
  return change ? typeof change.thinkingLevel === "string" ? change.thinkingLevel : undefined : initial;
}

/** Carry the latest reply through native TODO/thinking tails, never across a request or failed turn. */
export function nativeReply(entries: readonly SessionEntry[], thinkingLevel?: string): { text: string; answerModel?: string } | null {
  let reply: ReturnType<typeof nativeReply> = null;
  for (const entry of entries) {
    if (entry.type === "thinking_level_change") {
      thinkingLevel = typeof entry.thinkingLevel === "string" ? entry.thinkingLevel : undefined;
      continue;
    }
    if (writtenRequest(entry) || entry.type === "custom" && entry.customType === PROVIDER_REFUSAL_CUSTOM_TYPE) {
      reply = null;
      continue;
    }
    if (entry.type !== "message" || entry.message.role !== "assistant") continue;
    if (entry.message.stopReason === "error" || entry.message.stopReason === "aborted") {
      reply = null;
      continue;
    }
    const text = assistantText(entry.message);
    if (text !== null) reply = { text, answerModel: assistantAnswerModel(entry.message, thinkingLevel) };
  }
  return reply;
}

export function assistantProgress(value: unknown): { text: string; identity: string } | null {
  const message = record(value);
  if (message.role !== "assistant" || !Array.isArray(message.content)
    || !["stop", "length", "toolUse"].includes(String(message.stopReason))) return null;
  const parts = message.content.filter(part => record(part).type === "text"
    && (textSignature(part).phase === "commentary"
      || message.stopReason === "toolUse" && textSignature(part).phase !== "final_answer"));
  const text = parts.map(part => String(record(part).text ?? "")).join("");
  if (!text.trim()) return null;
  const ids = parts.map(part => textSignature(part).id).filter((id): id is string => id !== undefined);
  return { text, identity: typeof message.id === "string" ? message.id : ids.length ? JSON.stringify(ids) : text };
}

export function headJobResults(message: Record<string, unknown>): Map<string, string> {
  const batch = new Map<string, string>();
  const jobs = record(message.details).jobs;
  if (!Array.isArray(jobs) || !jobs.length) return batch;
  const content = typeof message.content === "string" ? message.content
    : Array.isArray(message.content) ? message.content.filter(part => record(part).type === "text")
      .map(part => String(record(part).text ?? "")).join("") : "";
  for (const job of jobs) {
    const { jobId, status } = record(job);
    if (typeof jobId !== "string") { batch.set("", ""); continue; }
    batch.set(jobId, jobs.length === 1 && content.trim() ? content
      : `백그라운드 작업 ${jobId}: ${typeof status === "string" ? status : "결과 도착"}`);
  }
  return batch;
}
