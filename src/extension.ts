import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { configuredPlatforms, hostPaths, loadConfigSnapshot } from "./config/config";
import { loadWakeConfig } from "./config/wake-config";
import { createGatewayMessenger } from "./gateway/gateway-client";
import { Superagent } from "./runtime/controller";
import { Store } from "./storage/store";
import { NativePresetManager } from "./omp/native-presets";
import { publishNativeSession, type HostReadyEvent } from "./omp/native-sessions";
import { isPrReviewLane } from "./pr/pr-intake-review";
import { registerDecisionAsk } from "./lane/decision-tool";
import { registerResultAttach, RESULT_ATTACH_TOOL } from "./messaging/result-attachment";
import { HEAD_ROTATION_GUARD, HEAD_ROTATION_PROBE, HEAD_SLEEP_PROBE_READY, type HeadSleepProbeReadyEvent,
  type RotationGuardEvent, type RotationProbeEvent } from "./runtime/head-rotation";
import { readHeadQuota } from "./runtime/head-quota";
import { MANAGED_ULW_ENV } from "./omp/managed-super";
import { managedSuperkitSkillPaths } from "./omp/superkit-skills";
import { createWorkerMemorySync } from "./omp/worker-memory-notes";
import { registerHeadTools } from "./head-tools";

// Inject the role contract, not the references. Resolve the reference directory
// from this package so a same-name workspace skill cannot change the procedure.
const headInstructions = readFileSync(new URL("../skills/head/SKILL.md", import.meta.url), "utf8");
const headReferenceDirectory = fileURLToPath(new URL("../skills/head/references", import.meta.url));

export default function superagentExtension(pi: ExtensionAPI): void {
  const role = process.env.OMP_SUPERAGENT_ROLE;
  if (role !== "head") return;
  const superkitPath = process.env[MANAGED_ULW_ENV];
  registerDecisionAsk(pi);
  // Subagents inherit environment but must not acquire the head's controller.
  let runtime: Superagent | undefined;
  let loading: Promise<void> | undefined;
  const hostShutdown = new AbortController();
  let closed = false;
  let startupError: unknown;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopHostReady: (() => void) | undefined;
  const stopSleepProbeReady = pi.events.on(HEAD_SLEEP_PROBE_READY, value => {
    const { respond } = value as HeadSleepProbeReadyEvent;
    respond(runtime?.canProbeHeadSleep() ?? false);
  });
  const stopRotationProbe = pi.events.on(HEAD_ROTATION_PROBE, value => {
    const { mode, state, respond } = value as RotationProbeEvent;
    respond(runtime?.attestHeadRotation(state, mode) ?? Promise.resolve(null));
  });
  const stopRotationGuard = pi.events.on(HEAD_ROTATION_GUARD, value => {
    const { id, mode, state, respond } = value as RotationGuardEvent;
    respond(runtime?.guardHeadRotation(id, state, mode) ?? false);
  });
  let presets: Promise<NativePresetManager> | undefined;
  const requireRuntime = (ctx: ExtensionContext) => {
    if (ctx.agent.kind !== "main") throw new Error("Lane management is restricted to the main superagent head");
    if (!runtime) throw new Error(startupError ? `Superagent startup failed: ${String(startupError)}` : "Superagent is starting; retry once startup completes");
    return runtime;
  };
  registerResultAttach(pi, intent => {
    if (!runtime) throw new Error("The head controller is unavailable for result delivery");
    return runtime.requestResultAttachment(intent);
  });
  const nativePresets = (ctx: ExtensionContext): Promise<NativePresetManager> => {
    requireRuntime(ctx);
    return presets ??= Settings.loadReadOnly({ cwd: ctx.cwd }).then(settings => new NativePresetManager(
      settings,
      async () => {
        const allowed = await requireRuntime(ctx).availableModels();
        const identities = new Set(allowed.map(model => JSON.stringify([model.provider, model.id])));
        return ctx.models.list().filter(model => identities.has(JSON.stringify([model.provider, model.id])));
      },
      provider => ctx.modelRegistry.hasConcreteAuth(provider),
    ));
  };
  const managerTools = registerHeadTools(pi, requireRuntime, nativePresets);
  managerTools.add(RESULT_ATTACH_TOOL);
  pi.on("before_agent_start", async (event, ctx) => {
    if (ctx.agent.kind !== "main") return;
    return { systemPrompt: [
      ...event.systemPrompt,
      headInstructions,
      `Packaged HEAD reference directory: ${JSON.stringify(headReferenceDirectory)}`,
      ...(superkitPath ? [managedSuperkitSkillPaths(pi, superkitPath)] : []),
    ] };
  });

  pi.on("session_start", async (_event, ctx) => {
    if (ctx.agent.kind === "main") return;
    // Subtract only our authority; never restore a default list or activate a
    // native tool that the operator removed from this particular task session.
    const active = pi.getActiveTools();
    const scoped = active.filter(name => !managerTools.has(name));
    if (scoped.length !== active.length) await pi.setActiveTools(scoped);
  });
  pi.on("tool_call", (event, ctx) => {
    if (runtime?.laneDecisionReviewActive() && (ctx.agent.kind !== "main" || event.toolName !== "lane_review_decision"))
      return { block: true, reason: "A lane question permits only answering or escalating its original decision" };
    if (event.toolName === "soul_update") {
      try { requireRuntime(ctx).authorizeSoulUpdate(event.input, ctx.sessionManager.getSessionId()); }
      catch (error) {
        if (!(error instanceof Error)) throw error;
        return { block: true, reason: error.message };
      }
    }
    if (runtime?.prObservationActive())
      return { block: true, reason: "PR observation turns cannot use tools; summarize the observed evidence only" };
    if (ctx.agent.kind === "main" && runtime?.laneRecoveryObservationOnly())
      return { block: true, reason: "No current owner authority for this lane failure; report the observed result only" };
    if (ctx.agent.kind === "main" && runtime?.laneRecoveryActive() && managerTools.has(event.toolName)) {
      switch (event.toolName) {
        case "lane_models": case "lane_inspect": case "thread_inspect": case "discord_context": case "discord_purpose_list":
        case "slack_context": case "slack_purpose_list":
        case "decision_list": case "decision_inspect": case "pr_watch_list":
        // The runtime validates their exact report source, target and current authority.
        case "lane_message": case "lane_set_model":
          break;
        case "lane_watch": case "messenger_presence":
          if (event.input.action === "status") break;
          return { block: true, reason: "Lane recovery cannot authorize this manager mutation" };
        default:
          return { block: true, reason: "Lane recovery cannot authorize this manager mutation" };
      }
    }
    if (event.toolName === "lane_watch" && ctx.agent.kind !== "main")
      return { block: true, reason: "Lane watches are restricted to the main superagent head" };
    if (["cron_create", "decision_list", "decision_inspect", "decision_withdraw"].includes(event.toolName) && ctx.agent.kind !== "main")
      return { block: true, reason: "Lane management is restricted to the main superagent head" };
  });
  pi.on("session_start", async (_event, ctx) => {
    if (ctx.agent.kind !== "main" || loading || closed) return;
    const configPath = process.env.OMP_SUPERAGENT_CONFIG;
    if (!configPath || !process.env.OMP_SUPERAGENT_HOST_SOCKET)
      throw new Error("Start this extension with omp-sa start and its owned stock OMP host");
    // Native startup precedes the private pipe owner's socket readiness.
    // Activate only after that exact owner has materialized and verified us.
    stopHostReady = pi.events.on("superagent:host-ready", value => {
      if (timer || loading || closed) return;
      timer = setTimeout(() => {
      loading = (async () => {
        const { nativeProfile, waking } = value as HostReadyEvent;
        if (!nativeProfile) throw new Error("HEAD did not identify its native session storage");
        const restartHash = process.env.OMP_SUPERAGENT_RESTART_CONFIG_SHA256;
        if (waking && !restartHash) throw new Error("HEAD wake is missing its reserved configuration");
        const snapshot = waking && restartHash
          ? { config: await loadWakeConfig(configPath, restartHash, hostShutdown.signal), sourceHash: restartHash }
          : await loadConfigSnapshot(configPath);
        if (restartHash !== undefined && restartHash !== snapshot.sourceHash)
          throw new Error("Gateway configuration changed before replacement HEAD initialization");
        const { config } = snapshot;
        delete process.env.OMP_SUPERAGENT_RESTART_CONFIG_SHA256;
        const store = new Store(join(config.stateDir, "coordination.sqlite"));
        let messenger: ReturnType<typeof createGatewayMessenger>;
        try {
          for (const lane of store.lanes()) {
            if (lane.remote || !lane.sessionId || isPrReviewLane(store, lane.id)) continue;
            const { sessionFile } = hostPaths(config, lane.id);
            if (lane.sessionFile !== sessionFile) throw new Error("Refusing to publish a lane outside its managed session path");
            await publishNativeSession(sessionFile, lane.cwd, lane.sessionId, nativeProfile);
          }
          messenger = createGatewayMessenger(config, hostShutdown.signal);
        } catch (error) {
          store.close();
          throw error;
        }
        const candidate = new Superagent(config, store, messenger, fileURLToPath(new URL("./lane-extension.ts", import.meta.url)), error => {
          pi.logger.error(`Superagent: ${error instanceof Error ? error.message : String(error)}`);
        }, {
          topicMemory: ctx.memory,
          syncWorkerMemory: createWorkerMemorySync(pi, ctx, store),
          readHeadQuota: (failure, sessionId, signal) => {
            const session = pi.pi.AgentRegistry.global().get(pi.pi.MAIN_AGENT_ID)?.session;
            return session instanceof pi.pi.AgentSession && session.sessionId === sessionId
              ? readHeadQuota(session, failure, signal) : Promise.resolve(false);
          },
          resolvePreset: async (name, thinkingContext) => (await nativePresets(ctx)).resolve(name, thinkingContext),
          inspectPresets: async () => (await nativePresets(ctx)).inspect(),
          syncPresetRoles: async canWrite => (await nativePresets(ctx)).syncRoles(store, canWrite, () => ctx.modelRegistry.refresh("offline")),
          presetRolePaths: async () => (await nativePresets(ctx)).watchedPaths(),
          persistPreset: async selection => (await nativePresets(ctx)).persistSelection(selection),
          reapHeadJobs: async ({ sessionId, sessionFile }) => {
            const root = pi.pi.AgentRegistry.global().get(pi.pi.MAIN_AGENT_ID);
            const session = root?.session;
            if (ctx.agent.id !== root?.id || !(session instanceof pi.pi.AgentSession)
              || session.sessionManager.getSessionId() !== sessionId || session.sessionManager.getSessionFile() !== sessionFile)
              throw new Error("Native HEAD job ownership changed before restart");
            const manager = session.asyncJobManager;
            if (typeof manager?.cancelAndReapOwnerJobs !== "function") {
              // Stock builds without owner-scoped reaping may still restart
              // an idle session. Never substitute a global async-job manager.
              return !session.getAsyncJobSnapshot({ recentLimit: 0 })?.running.length;
            }
            // Match stock OMP's Task abort cleanup grace. On timeout keep the
            // original Host fenced; do not treat cancellation as process exit.
            return (await manager.cancelAndReapOwnerJobs(root.id, Date.now() + 10_000)).settled;
          },
          requestRestart: request => messenger.requestRestart(request),
        });
        try {
          runtime = candidate;
          await candidate.start();
          if (closed) { await candidate.stop(); return; }
          ctx.ui.setStatus("superagent", `Gateway: ${configuredPlatforms(config).join(", ")}; preset readiness: omp-sa status`);
        } catch (error) {
          runtime = undefined;
          await candidate.stop().catch(() => {});
          throw error;
        }
      })().catch(error => {
        if (closed) return;
        startupError = error;
        pi.logger.error(`Superagent startup failed: ${error instanceof Error ? error.message : String(error)}`);
        ctx.ui.setStatus("superagent", "startup failed; see host log");
      });
      }, 0);
    });
  });
  pi.on("session_shutdown", async () => {
    closed = true;
    hostShutdown.abort();
    stopHostReady?.();
    stopRotationProbe();
    stopRotationGuard();
    stopSleepProbeReady();
    if (timer) clearTimeout(timer);
    await loading;
    await runtime?.stop();
  });
}
