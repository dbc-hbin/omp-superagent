import { jsonDigest } from "../contracts";
import { classifyMessage, Flag, is, isUsageLimit } from "@oh-my-pi/pi-ai/error";
import { EVAL_STATE_CONTEXT_TYPE } from "@oh-my-pi/pi-coding-agent/eval/state";
import { SESSION_ACTIVATION_CUSTOM_TYPE, SESSION_EXIT_CUSTOM_TYPE, toolExecutionStartTimes } from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import { PROVIDER_REFUSAL_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/provider-refusal";
import { isUserRequestEntry } from "@oh-my-pi/pi-coding-agent/session/transcript/transcript-entry";
import type { NativeRequestOwner } from "../omp/native-outcome";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { nativeRequestScope, nativeTerminalOutcome } from "../omp/native-outcome";

export interface HeadQuotaFailure {
  readonly model: { readonly provider: "openai-codex"; readonly id: string };
  readonly failedAt: number;
}

const object = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" ? value as Record<string, unknown> : {};

/** Native provider classification owns quota formats and transient-capacity exclusions. */
export function laneQuotaExhausted(error: unknown): boolean {
  const failure = object(error);
  if (failure.role !== undefined && (failure.role !== "assistant" || failure.stopReason !== "error")) return false;
  return failure.role === "assistant"
    ? is(classifyMessage({ ...failure }), Flag.UsageLimit)
    : isUsageLimit({ ...failure, status: failure.httpStatus ?? failure.status });
}

/** Recover a native terminal outcome only inside the original admitted request's branch. */
export function settledLaneReceipt(branch: readonly SessionEntry[], owner: NativeRequestOwner & {
  readonly sessionId: string; readonly sessionFile: string; readonly hostPid: number;
}) {
  if (!Number.isSafeInteger(owner.hostPid) || owner.hostPid <= 0) return null;
  const scope = nativeRequestScope(branch, owner);
  const outcome = scope && nativeTerminalOutcome(scope);
  return outcome ? {
    frame: { id: owner.requestId, status: outcome.status, agentInvoked: true, sessionSettled: true,
      ...(outcome.error && { error: outcome.error }) },
    ...(outcome.assistant && { assistant: outcome.assistant }),
  } : null;
}

function usedServerTools(usage: unknown): boolean {
  return Object.values(object(object(usage).server)).some(count => typeof count === "number" && count > 0);
}

function passiveAssistantOutput({ content, providerPayload, usage }: Record<string, unknown>): boolean {
  return providerPayload === undefined && !usedServerTools(usage) && Array.isArray(content) && content.every(part => {
    const block = object(part);
    switch (block.type) {
      case "text": return typeof block.text === "string";
      case "thinking": return typeof block.thinking === "string";
      case "redactedThinking": return typeof block.data === "string";
      case "fallback": return typeof object(block.from).model === "string" && typeof object(block.to).model === "string";
      default: return false;
    }
  });
}

export type RecoveryJournalOwner = NativeRequestOwner & {
  readonly sessionId: string;
  readonly sessionFile: string;
};

/** OMP's branch and pending-tool readers supply the execution outcome; delivery remains source-bound. */
export function headRecoveryEvidence(branch: readonly SessionEntry[], owner: RecoveryJournalOwner) {
  const scope = nativeRequestScope(branch, owner);
  const outcome = scope && nativeTerminalOutcome(scope);
  if (!scope || !outcome) return null;
  const terminal = scope.find(entry => entry.id === outcome.entryId);
  const boundary = scope.at(-1);
  if (!terminal || !boundary) return null;
  const assistants = scope.flatMap(entry => entry.type === "message" && entry.message.role === "assistant" ? [entry] : []);
  const error = outcome.error ?? {};
  const noToolEffect = !toolExecutionStartTimes(scope).size
    && scope.every(entry => {
      if (entry.type === "model_usage") return !usedServerTools(entry.usage);
      if (isUserRequestEntry(entry)) return true;
      if (entry.type === "message") return entry.message.role === "assistant"
        && entry.message.stopReason === "error" && passiveAssistantOutput(object(entry.message));
      if (entry.type === "custom_message") return entry.customType === EVAL_STATE_CONTEXT_TYPE;
      if (entry.type !== "custom") return ["model_change", "thinking_level_change", "service_tier_change", "session_info", "label"].includes(entry.type);
      if (entry.customType === PROVIDER_REFUSAL_CUSTOM_TYPE) return passiveAssistantOutput(object(entry.data));
      if (entry.customType === SESSION_ACTIVATION_CUSTOM_TYPE) return true;
      if (entry.customType !== SESSION_EXIT_CUSTOM_TYPE) return false;
      const pending = object(entry.data).pendingToolCalls;
      return pending === undefined || Array.isArray(pending) && !pending.length;
    });
  const settledToolFreeError = outcome.status === "error" && noToolEffect;
  const quotaLike = laneQuotaExhausted(error) || assistants.some(entry => laneQuotaExhausted(entry.message));
  const failedAt = Date.parse(outcome.timestamp);
  const quotaFailure: HeadQuotaFailure | null = settledToolFreeError && quotaLike
    && error.provider === "openai-codex" && typeof error.model === "string" && Number.isFinite(failedAt)
    && terminal.type === "message" && assistants.every(entry => entry.message.role === "assistant"
      && entry.message.provider === error.provider && entry.message.model === error.model && !entry.message.content.length)
    ? { failedAt, model: { provider: "openai-codex", id: error.model } } : null;
  const toolFreeFailure = settledToolFreeError && !quotaLike;
  return {
    scope, assistant: outcome.assistant,
    outcome: outcome.status === "completed" ? "done" as const : outcome.status === "aborted" ? "cancelled" as const : null,
    settledToolFreeError, toolFreeFailure, quotaFailure,
    conversationLocalFailure: toolFreeFailure && terminal.type === "custom" && terminal.customType === PROVIDER_REFUSAL_CUSTOM_TYPE,
    boundary: boundary.id,
    fingerprint: jsonDigest(scope),
  };
}
