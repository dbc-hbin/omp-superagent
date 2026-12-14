import type { FastModeState } from "../omp/host-protocol";
import { isLaneModel, laneModelArgument } from "../lane/lane-models";
import type { RuntimeState } from "./native-frames";

export const fastModes = ["off", "on", "ultra"] as const satisfies readonly FastModeState["mode"][];

export function fastModeStatus({ mode, active }: FastModeState): string {
  return `Fast mode: ${mode}; native fast tier ${active ? "active" : "inactive"} for the current model.`;
}

export function headStatus(state: RuntimeState): string {
  const model = isLaneModel(state.model) ? JSON.stringify(laneModelArgument(state.model)) : "unavailable";
  const effective = isEffortLevel(state.thinkingLevel)
    ? state.thinkingLevel : state.thinkingLevel === undefined ? "model default" : "unavailable";
  const configured = state.configuredThinkingLevel;
  const effort = configured == null || configured === state.thinkingLevel ? effective
    : `${isEffortLevel(configured) ? configured : "unavailable"} (effective: ${effective})`;
  return `model: ${model}; effort: ${effort}`;
}

export function isEffortLevel(level: unknown): level is string {
  return typeof level === "string" && /^[a-z][a-z0-9_-]{0,63}$/.test(level);
}

export function selectableEfforts(levels: unknown): string[] {
  if (!Array.isArray(levels) || !levels.every(isEffortLevel)) {
    throw new Error("Native selectable effort levels are unavailable");
  }
  return [...new Set(levels)];
}

export function contextStatus(state: RuntimeState): string {
  const usage = state.contextUsage;
  return `Native context: tokens ${metric(usage?.tokens)} / window ${metric(usage?.contextWindow)}; used ${metric(usage?.percent)}%.`;
}

function metric(value: unknown): string {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? String(value) : "unknown";
}

export function nativeStatus(state: RuntimeState): string {
  const flag = (value: boolean | undefined) => value === undefined ? "unknown" : String(value);
  return `${headStatus(state)}; settled: ${flag(state.isSettled)}; streaming: ${flag(state.isStreaming)}; compacting: ${flag(state.isCompacting)}; native queued: ${metric(state.queuedMessageCount)}; pending async: ${flag(state.hasPendingAsyncWork)}; owned running work: ${flag(state.hasOwnedRunningWork)}; goal enabled: ${state.goal === null ? "false" : flag(state.goal?.enabled)}; native approvals: ${Array.isArray(state.pendingUiRequests) ? state.pendingUiRequests.length : "unknown"}`;
}
