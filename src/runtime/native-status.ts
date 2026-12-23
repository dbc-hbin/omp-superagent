import type { FastModeState } from "../omp/host-protocol";
import { formatModelString } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { isChatModel, isLaneModel } from "../lane/lane-models";
import { formatModelRoleAlias } from "@oh-my-pi/pi-coding-agent/config/model-roles";
import { modelIdentityKey } from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/model-browser";
import { formatPercent } from "@oh-my-pi/pi-utils/format";
import type { UsageUpdate } from "@agentclientprotocol/sdk";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent";
import { supportedModelSpeeds } from "@oh-my-pi/pi-coding-agent/config/service-tier";
import type { RpcSubagentLifecycleFrame, RpcSubagentProgressFrame } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import type { RuntimeHost, RuntimeState } from "./native-frames";

export const fastModes = ["off", "on", "ultra"] as const satisfies readonly FastModeState["mode"][];

export function fastModeOptions({ model, fastMode }: RuntimeState) {
  const speeds = model && "api" in model ? supportedModelSpeeds(model) : [];
  return fastModes.filter(mode => mode === "off" ? fastMode?.mode !== "off" || speeds.includes("std")
    : speeds.includes(mode === "on" ? "fast" : "ultrafast"));
}

export function fastModeStatus({ mode, active }: FastModeState): string {
  return `Fast mode: ${mode}; native fast tier ${active ? "active" : "inactive"} for the current model.`;
}

export function headStatus(state: RuntimeState): string {
  const model = isLaneModel(state.model) ? JSON.stringify(formatModelString(state.model)) : "unavailable";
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

export async function headModelOptions(client: RuntimeHost["client"], query: string) {
  // The SDK ranks quick roles against the whole registry. Only the enabled
  // catalogue can establish that set_model accepts the exact pair.
  const [{ rows, recent }, catalog] = await Promise.all([
    client.getModelPicker(query, Number.MAX_SAFE_INTEGER), client.getAvailableModels(),
  ]);
  const enabled = new Set(catalog.filter(isChatModel).map(modelIdentityKey));
  const options = rows.flatMap((model, index) => {
    if (!isLaneModel(model)) return [];
    // set_model addresses a pair, not a routing pin. Quick roles are distinct.
    const key = modelIdentityKey(model);
    if (model.role ? !enabled.has(key) : !enabled.delete(key)) return [];
    const roles = model.role ? [model.role] : model.roles?.map(item => item.role) ?? [];
    const hint = [
      model.overContext && "컨텍스트 초과",
      index < recent && "최근",
      ...roles.map(formatModelRoleAlias),
      model.thinkingLevel,
    ].filter(Boolean).join(" · ");
    return [{ ...model, hint, selector: formatModelString(model) }];
  });
  return { catalog, options };
}

export function selectableEfforts(levels: unknown): string[] {
  if (!Array.isArray(levels) || !levels.every(isEffortLevel)) {
    throw new Error("Native selectable effort levels are unavailable");
  }
  return [...new Set(levels)];
}

export function contextStatus(state: RuntimeState): string {
  const usage = state.contextUsage;
  const used = validMetric(usage?.percent) ? formatPercent(usage.percent / 100) : "unknown";
  return `Native context: tokens ${metric(usage?.tokens)} / window ${metric(usage?.contextWindow)}; used ${used}.`;
}

function validMetric(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function metric(value: unknown): string {
  return validMetric(value) ? String(value) : "unknown";
}

export function sessionUsage(stats: Awaited<ReturnType<RuntimeHost["client"]["getSessionStats"]>>): string {
  const { tokens, toolCalls, cost, tokensMissingCalls } = stats;
  const incomplete = tokensMissingCalls ? ` · 토큰 미보고 ${metric(tokensMissingCalls)}회로 일부 누락` : "";
  return `공유 HEAD의 현재 대화 구간(압축 후 줄어들 수 있음) · 입력 ${metric(tokens.input)} · 출력 ${metric(tokens.output)} · 추론 ${metric(tokens.reasoning)}`
    + ` · 캐시 읽기 ${metric(tokens.cacheRead)} / 쓰기 ${metric(tokens.cacheWrite)} · 도구 ${metric(toolCalls)}회`
    + ` · 추정 비용 ${metric(cost)} USD${incomplete}`;
}

export function agyUsage(usage: UsageUpdate | undefined): string {
  if (!usage) return "ACP 사용량 미수신";
  const { used, size, cost } = usage;
  const unit = cost && /^[a-zA-Z]{1,16}$/.test(cost.currency) ? cost.currency : null;
  return `컨텍스트 ${metric(used)} / ${size > 0 ? metric(size) : "unknown"} 토큰`
    + (cost && unit ? ` · 세션 누적 비용 ${metric(cost.amount)} ${unit}` : "");
}

/** Display only. SDK settlement and admission never depend on these notices. */
export class NativeActivity {
  private retry?: { readonly attempt: number; readonly max: number; readonly until: number };
  private compacting = false;
  private last?: string;
  private child?: string;

  // Only display public counters, never the assignment, arguments or output.
  subagent(event: RpcSubagentLifecycleFrame["payload"] | RpcSubagentProgressFrame["payload"]) {
    const progress = "progress" in event ? event.progress : undefined;
    const status = "status" in event ? event.status : progress?.status;
    const label = status === "started" ? "시작" : status === "pending" ? "대기"
      : status === "running" ? `실행 중 · 도구 ${metric(progress?.toolCount)}회 · 모델 요청 ${metric(progress?.requests)}회`
      : status === "completed" ? "완료" : status === "failed" ? "실패" : status === "aborted" ? "중단" : null;
    if (label) this.child = `최근 하위 작업: ${label}`;
  }

  settled() {
    this.retry = undefined;
    this.compacting = false;
    this.child = undefined;
  }

  reset() {
    this.settled();
    this.last = undefined;
  }

  observe(frame: AgentSessionEvent): void {
    switch (frame.type) {
      case "auto_retry_start": {
        const { attempt, maxAttempts, delayMs } = frame;
        if (typeof attempt === "number" && typeof maxAttempts === "number" && typeof delayMs === "number")
          this.retry = { attempt, max: maxAttempts, until: performance.now() + delayMs };
        break;
      }
      case "auto_retry_end":
        this.retry = undefined;
        this.last = frame.success ? "자동 재시도 성공" : "자동 재시도 실패";
        break;
      case "auto_compaction_start":
      case "manual_compaction_start":
        this.compacting = true;
        break;
      case "auto_compaction_end":
      case "manual_compaction_end":
        this.compacting = false;
        this.last = frame.skipped ? "컨텍스트 정리 생략" : frame.aborted ? "컨텍스트 정리 중단"
          : frame.errorMessage ? "컨텍스트 정리 실패" : "컨텍스트 정리 완료";
        break;
      case "retry_fallback_applied":
        this.last = "대체 모델로 전환";
        break;
    }
  }

  get current(): string | undefined {
    if (this.compacting) return "컨텍스트 정리 중";
    if (!this.retry) return;
    const { attempt, max, until } = this.retry;
    const seconds = Math.ceil((until - performance.now()) / 1000);
    return `자동 재시도 ${attempt}/${max} · ${seconds > 0 ? `${seconds}초 후` : "진행 중"}`;
  }

  get progress() { return this.child; }
  get summary() { return [this.current ?? this.last, this.child].filter(Boolean).join("; "); }
}

export function nativeStatus(state: RuntimeState, activity?: NativeActivity): string {
  const flag = (value: boolean | undefined) => value === undefined ? "unknown" : String(value);
  const detail = activity?.summary;
  return `${headStatus(state)}${detail ? `; ${detail}` : ""}; settled: ${state.isSettled}; streaming: ${state.isStreaming}; compacting: ${flag(state.isCompacting)}; native queued: ${metric(state.queuedMessageCount)}; pending async: ${flag(state.hasPendingAsyncWork)}; owned running work: ${state.hasOwnedRunningWork}; goal enabled: ${state.goal === null ? "false" : flag(state.goal?.enabled)}; native approvals: ${state.pendingUiRequests.length}`;
}
