import type { DialogResponse, LaneModel, LocalHostIdentity } from "../contracts";
import type { HostState } from "../omp/host-protocol";
import type { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import type { RpcPromptResultFrame } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import type { SessionStats } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { parseTextSignature } from "@oh-my-pi/pi-ai/providers/openai-shared";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { isUserWrittenPrompt } from "@oh-my-pi/pi-coding-agent/session/messages";
import { PROVIDER_REFUSAL_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/provider-refusal";
import { textContent } from "@oh-my-pi/pi-coding-agent/session/transcript/transcript-entry";
import { asyncJobState } from "@oh-my-pi/pi-coding-agent/session/transcript/tool-execution";
import { asRecord } from "@oh-my-pi/pi-utils/type-guards";
import { answerModelLabel } from "../messaging/answer-model";
import { writtenRequest } from "../omp/native-outcome";
import { laneQuotaExhausted } from "./head-recovery";

export type NativeJournal = Awaited<ReturnType<RpcClient["getEntries"]>>;

export interface RuntimeState extends Pick<HostState, "sessionFile" | "sessionId" | "isSettled" | "isStreaming"
  | "hasOwnedRunningWork" | "pendingUiRequests">,
  Partial<Pick<HostState, "journalCursorVersion" | "replyVoiceVersion" | "workerResultVersion" | "managedSuperkitCommands"
    | "fastMode" | "laneModelRun" | "isCompacting" | "queuedMessageCount" | "modelSettings" | "hostPid"
    | "hasPendingAsyncWork">> {
  model?: HostState["model"] | LaneModel | null;
  /** Exact active identity eligible on the owned lane Host; null is a refusal, omission is legacy. */
  readonly laneModelAvailable?: LaneModel | null;
  thinkingLevel?: string;
  configuredThinkingLevel?: string | null;
  thinkingLevels?: readonly string[];
  contextUsage?: { tokens: number | null; contextWindow: number; percent: number | null } | null;
  settingsScope?: "session" | "persistent";
  mutationHeld?: boolean;
  readonly instanceKey?: string;
  headJobs?: { running: readonly string[]; awaitingOnly: boolean };
  goal?: { enabled?: boolean; mode?: string; goal?: { id?: string; status?: string } } | null;
}
/** The production adapter is HostConnection; tests inject only its transport boundary. */
export interface RuntimeHost {
  readonly localIdentity?: LocalHostIdentity;
  assertPrReviewOnly?(cwd: string): Promise<void>;
  client: Pick<RpcClient, "getModelPicker" | "getAvailableCommands" | "onAvailableCommandsUpdate" | "getEntries"
    | "setSubagentSubscription" | "onSubagentProgress" | "onSubagentLifecycle" | "onSessionEvent" | "onSessionSettled" | "setModel"> & {
    goal(op: "pause"): Promise<unknown>;
    onPromptResult(listener: (result: Pick<RpcPromptResultFrame, "sessionSettled">) => void): () => void;
    getSessionStats(): Promise<Pick<SessionStats, "sessionId" | "tokens" | "toolCalls" | "cost" | "tokensMissingCalls">>;
    getAvailableModels(): Promise<unknown[]>;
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
  return asRecord(value) ?? {};
}
export function successful(value: unknown, operation: string): Record<string, unknown> {
  const envelope = record(value);
  if (envelope.success !== true) throw new Error(`${operation} was not acknowledged by the native host`);
  return record(envelope.data);
}
export function nativeHttpStatus(value: unknown) {
  return typeof value === "number" && Number.isInteger(value) && value >= 400 && value <= 599
    ? { httpStatus: value } : {};
}
export function nativePromptResult(frame: Record<string, unknown>): NativePromptResult {
  const result = { status: String(frame.status), agentInvoked: frame.agentInvoked === true };
  if (frame.status !== "error") return result;
  const error = record(frame.error);
  return { ...result, ...(laneQuotaExhausted(error) ? { quota: true } : {}),
    ...nativeHttpStatus(error.httpStatus),
    ...(typeof error.retryable === "boolean" ? { retryable: error.retryable } : {}) };
}

/** Only the first text block of an operator's native user message can carry the routing envelope. */
export function writtenPromptText(message: Record<string, unknown>): string | undefined {
  const { role, content, synthetic, attribution, timestamp, parentIrc } = message;
  if (role !== "user" || parentIrc || typeof timestamp !== "number"
      || synthetic !== undefined && typeof synthetic !== "boolean"
      || attribution !== undefined && attribution !== "user" && attribution !== "agent") return;
  const text = Array.isArray(content) ? record(content.find(part => record(part).type === "text")).text : content;
  if (typeof text === "string" && isUserWrittenPrompt({ role, content: text, timestamp, synthetic, attribution })) return text;
}

function textSignature(part: unknown): Partial<NonNullable<ReturnType<typeof parseTextSignature>>> {
  const signature = record(part).textSignature;
  return parseTextSignature(typeof signature === "string" ? signature : undefined) ?? {};
}
export function assistantText(value: unknown): string | null {
  const message = record(value);
  if (message.role !== "assistant" || !Array.isArray(message.content)) return null;
  const text = textContent(message.content.filter(part => record(part).type === "text"
    && textSignature(part).phase !== "commentary"
    && (message.stopReason !== "toolUse" || textSignature(part).phase === "final_answer")));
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
  const text = textContent(parts);
  if (!text.trim()) return null;
  const ids = parts.map(part => textSignature(part).id).filter((id): id is string => id !== undefined);
  return { text, identity: typeof message.id === "string" ? message.id : ids.length ? JSON.stringify(ids) : text };
}

export function runningJobId(details: unknown, toolName: unknown): string | undefined {
  if (asyncJobState(details) !== "running") return;
  const job = record(record(details).async);
  if (job.type === toolName && typeof job.jobId === "string") return job.jobId;
}

export function headJobResults(message: { details?: unknown; content?: unknown }): Map<string, string> {
  const batch = new Map<string, string>();
  const jobs = record(message.details).jobs;
  if (!Array.isArray(jobs) || !jobs.length) return batch;
  const content = typeof message.content === "string" ? message.content
    : Array.isArray(message.content) ? textContent(message.content.filter(part => part != null)) : "";
  for (const job of jobs) {
    const { jobId, status } = record(job);
    if (typeof jobId !== "string") { batch.set("", ""); continue; }
    batch.set(jobId, jobs.length === 1 && content.trim() ? content
      : `백그라운드 작업 ${jobId}: ${typeof status === "string" ? status : "결과 도착"}`);
  }
  return batch;
}
