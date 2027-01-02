// Adapted from oh-my-pi v18.22.0, v19.8.9 and v19.9.2 rpc-mode.ts (MIT; THIRD_PARTY_NOTICES.md).
// Copyright (c) 2025 Mario Zechner; 2025-2026 Can Bölük; 2026 Stencil Labs, Inc.
import { toolWireSchema } from "@oh-my-pi/pi-ai/utils/schema";
import type { AgentSession, Settings } from "@oh-my-pi/pi-coding-agent";
import { modelPresetsState } from "@oh-my-pi/pi-coding-agent/config/model-presets";
import type { RpcSessionState } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import { cfgContinueShortcuts } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { cfgExtendedContext } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { isDictationAvailable } from "@oh-my-pi/pi-coding-agent/stt/stt-controller";
import { calculateTokensPerSecond } from "@oh-my-pi/pi-coding-agent/utils/token-rate";

// The RPC controller owns loop mode and the pause gate, not AgentSession. The
// stdio owner adds loop and paused from the same process's get_state, loop_updated and paused_changed frames.
export function busySessionState(session: AgentSession, settings: Settings, thinkingLevels: boolean): Omit<RpcSessionState, "loop" | "paused"> {
  const queued = session.getQueuedMessages();
  const overview = session.getAdvisorStatusOverview();
  return {
    model: session.model, thinkingLevel: session.thinkingLevel,
    ...(thinkingLevels ? {
      configuredThinkingLevel: session.configuredThinkingLevel(),
      thinkingLevels: session.getAvailableEffortSelectors(),
    } : {}),
    isStreaming: session.isStreaming, isCompacting: session.isCompacting,
    steeringMode: session.steeringMode, followUpMode: session.followUpMode,
    interruptMode: session.interruptMode, sessionFile: session.sessionFile,
    sessionId: session.sessionId, sessionName: session.sessionName,
    autoCompactionEnabled: session.autoCompactionEnabled,
    queuedMessageCount: session.queuedMessageCount, hasPendingAsyncWork: session.wakeSources !== undefined,
    // An observation during a pending command cannot authorize disposal.
    isSettled: false,
    queuedMessages: { steering: [...queued.steering], followUp: [...queued.followUp], liveSteered: queued.liveSteered },
    todoPhases: session.getTodoPhases(), fastModeEnabled: session.isFastModeEnabled(),
    planModeEnabled: session.getPlanModeState()?.enabled === true,
    tokensPerSecond: calculateTokensPerSecond(session.messages, session.isStreaming),
    fastModeActive: session.isFastModeActive(), fastModeSupported: session.isFastModeSupported(),
    extendedContextEnabled: cfgExtendedContext.get(settings),
    // The standalone CLI exposes the prelude name, but does not bundle eval/mentionable-preludes for extensions.
    computerActive: session.getEvalPreludes().some(prelude => prelude.name === "computer"),
    dictationAvailable: isDictationAvailable(settings, session.modelRegistry, session.model?.provider),
    slowModeSupported: session.isSlowModeSupported(),
    slowModeEnabled: session.isSlowModeEnabled(), slowModeScope: session.getSlowModeScope(),
    usageLimit: session.getUsageLimitState(), messageCount: session.messages.length,
    advisorEnabled: overview.configured,
    advisors: overview.configured ? overview.advisors.map(({ name, status, model, reviewing }) => ({ name, status, model, reviewing })) : [],
    systemPrompt: session.systemPrompt,
    dumpTools: session.agent.state.tools.map(tool => ({
      name: tool.name, description: tool.description, parameters: toolWireSchema(tool), examples: tool.examples,
    })),
    contextUsage: session.getContextUsage(),
    modelPresets: modelPresetsState(settings),
    compactionBoundaries: session.compactionBoundaries,
    goal: session.getGoalModeState() ?? null,
    continueShortcuts: [...cfgContinueShortcuts.get(settings)],
  };
}
