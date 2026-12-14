import { realpathSync } from "node:fs";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import type { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { lookup as lookupSetting } from "@oh-my-pi/pi-coding-agent/config/registry";
import { PR_REVIEW_SYSTEM_PROMPT } from "../omp/host-protocol";
import { isPrReviewInferenceModel } from "./pr-review-models";

const stockAutoresearchTools = ["init_experiment", "run_experiment", "log_experiment", "update_notes"] as const;
// An empty built-in selection can still leave native registrations: write on
// stock 19.0 and resolution devices on 19.1+. They must never be executable.
const stockInactiveTools = new Set(["write", "resolve", "reject", "propose"]);
const reviewSettingValues = {
  "memory.backend": "off", "goal.enabled": false, "plan.enabled": false, "compaction.enabled": false,
  "advisor.enabled": false, "autolearn.enabled": false, "speechgen.enabled": false, externalThinking: false,
  "skills.enabled": false, "skills.enableSkillCommands": false, "mcp.enableProjectConfig": false,
  "marketplace.autoUpdate": "off", "magicKeywords.enabled": false, "prewalk.enabled": false,
  "prewalk.auto": "off", "spotlight.experiment.enabled": false, "providers.cacheWarming": "off", "telemetry.otlpExportEnabled": false,
  "dev.autoqa": false,
} as const;

export class ReviewIsolationError extends Error {}

export function createStaticReview(pi: ExtensionAPI, extensionFile: string, workerAttempt: string | undefined) {
  type NativeSession = InstanceType<typeof pi.pi.AgentSession>;
  let reviewStream: NativeSession["agent"]["streamFn"] | undefined;
  const reviewPolicy = (session: NativeSession, cwd: string) => {
    const model = session.model;
    if (!model || !isPrReviewInferenceModel(model))
      throw new ReviewIsolationError("Static PR review requires a known tool-less inference API, not an external agent harness");
    if (workerAttempt || realpathSync(session.sessionManager.getCwd()) !== cwd)
      throw new ReviewIsolationError("Static PR review workspace identity is unavailable");
    if (!reviewStream || session.agent.streamFn !== reviewStream)
      throw new ReviewIsolationError("Static PR review provider dispatch guard is unavailable");
    const enabled = session.getEnabledToolNames();
    if (!Array.isArray(enabled) || enabled.length)
      throw new ReviewIsolationError("Static PR review cannot establish an empty native enabled tool set");
    const mounted = session.getMountedToolCommandNames();
    if (!Array.isArray(mounted) || mounted.length)
      throw new ReviewIsolationError("Static PR review cannot establish an empty native device tool set");
    if (!Array.isArray(session.agent.state.tools) || session.agent.state.tools.length ||
        !Array.isArray(session.skills) || session.skills.length || session.autoCompactionEnabled !== false ||
        session.getGoalModeState()?.enabled || session.getPlanModeState()?.enabled)
      throw new ReviewIsolationError("Static PR review found native tools, skills, or autonomous execution enabled");
    return { version: 1, cwd, modelApi: model.api };
  };
  const armReview = async (session: NativeSession, cwd: string, settings: Settings) => {
    if (typeof session.agent.streamFn !== "function") throw new ReviewIsolationError("Native provider dispatch guard is unavailable");
    const runner = session.extensionRunner;
    const self = realpathSync(extensionFile);
    if (!runner || session.hasPendingDeferredExtensions)
      throw new ReviewIsolationError("Native extension inventory is unavailable in static PR review");
    const extensions = runner.getLoadedExtensions();
    const other = extensions.filter(extension => extension.resolvedPath !== self);
    // Stock SDKs may register their internal autoresearch factory and its
    // default-inactive tools even with an empty selection. No ambient extension or
    // arbitrary inline factory may be active in a review session.
    if (!extensions.some(extension => extension.resolvedPath === self && runner.isExtensionActive(extension.path))
        || other.some(extension => !/^<inline-\d+>$/.test(extension.resolvedPath)
          || extension.commands.size !== 1 || !extension.commands.has("autoresearch")
          || extension.tools.size !== stockAutoresearchTools.length
          || !stockAutoresearchTools.every(name => extension.tools.has(name)))
        || other.length > 1 || pi.getAllTools().some(tool =>
          !(tool.sourceInfo?.source === "extension" && stockAutoresearchTools.some(name => name === tool.name))
          && !(tool.sourceInfo?.source === "builtin" && stockInactiveTools.has(tool.name)))) {
      throw new ReviewIsolationError("Unexpected native extension or registered tool in static PR review");
    }
    for (const [id, expected] of Object.entries(reviewSettingValues)) {
      const handle = lookupSetting(id);
      if (!handle || !Object.is(handle.get(settings), expected)) throw new ReviewIsolationError(`Static PR review cannot enforce ${id}`);
    }
    const dispatch = session.agent.streamFn;
    reviewStream = (model, input, options) => {
      reviewPolicy(session, cwd);
      // The actual candidate can differ from the selection on provider retry.
      // Reject it before native dispatch, rather than trusting provider naming.
      if (!isPrReviewInferenceModel(model) || input.tools?.length || input.inactiveTools?.length)
        throw new Error("Static PR review refused a tool-capable provider request");
      const checkedPayload: NonNullable<NonNullable<typeof options>["onPayload"]> = async (payload, current, signal) => {
        const replacement = await options?.onPayload?.(payload, current, signal);
        const outgoing = replacement ?? payload;
        if (!isPrReviewInferenceModel(current ?? model) || !outgoing || typeof outgoing !== "object"
            || ["tools", "functions", "mcp_servers"].some(key => {
              const value = Object.getOwnPropertyDescriptor(outgoing, key)?.value;
              return value !== undefined && (!Array.isArray(value) || value.length !== 0);
            }))
          throw new Error("Static PR review refused non-tool-free provider payload");
        return replacement;
      };
      return dispatch(model, { ...input, systemPrompt: [PR_REVIEW_SYSTEM_PROMPT] }, { ...options, onPayload: checkedPayload });
    };
    session.agent.streamFn = reviewStream;
    await session.setActiveToolPresentation([], []);
    reviewPolicy(session, cwd);
  };
  return { inspect: reviewPolicy, arm: armReview };
}
