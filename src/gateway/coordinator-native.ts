import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { asRecord } from "@oh-my-pi/pi-utils/type-guards";
import type { Config } from "../config/config";
import type { LaneModel, StorePort } from "../contracts";
import { modelIdentityKey } from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/model-browser";
import { codingModels, isLaneModel, sameLaneModel } from "../lane/lane-models";
import type { HeadServiceOperation } from "../omp/head-services";
import { parseNativeLaunch } from "../omp/native-launch-profile";
import type { NativeModel, NativePresetChoices, NativePresetManager } from "../omp/native-presets";
import type { createWorkerMemorySync } from "../omp/worker-memory-notes";
import type { AgyMemory } from "../omp/agy-memory";
import type { createLaneJudge } from "../omp/lane-judge";

export interface CoordinatorNativeHead {
  readonly sessionId: string;
  readonly epoch: number;
  service(operation: HeadServiceOperation, args?: Record<string, unknown>): Promise<unknown>;
}

export interface CoordinatorNativeOptions {
  head(): CoordinatorNativeHead | null;
}

export interface CoordinatorNative {
  readonly presets: NativePresetManager;
  readonly agyMemory: AgyMemory;
  readonly judgeLanePreset: ReturnType<typeof createLaneJudge>["judgeLanePreset"];
  availableModels(): Promise<NativeModel[]>;
  inspectModels(selectors?: readonly string[]): Promise<unknown>;
  initializePresets(choices: NativePresetChoices): ReturnType<NativePresetManager["initialize"]>;
  readonly syncWorkerMemory: ReturnType<typeof createWorkerMemorySync>;
  refreshModels(): Promise<void>;
  close(): Promise<void>;
}

interface NativeHeadModels {
  current: LaneModel | null;
  models: NativeModel[];
  resolutions?: { selector: string; model: LaneModel | null }[];
}

function isNativeModel(value: unknown): value is NativeModel {
  const model = asRecord(value);
  const cost = asRecord(model?.cost);
  return !!model && isLaneModel(model) && typeof asRecord(model.identity)?.class === "string"
    && typeof model.name === "string" && typeof model.api === "string" && typeof model.baseUrl === "string"
    && typeof model.reasoning === "boolean" && Array.isArray(model.input)
    && model.input.every(kind => kind === "text" || kind === "image" || kind === "audio")
    && typeof cost?.input === "number" && typeof cost.output === "number"
    && typeof cost.cacheRead === "number" && typeof cost.cacheWrite === "number"
    && (model.contextWindow === null || typeof model.contextWindow === "number")
    && (model.maxTokens === null || typeof model.maxTokens === "number");
}

function isModelResolution(value: unknown): value is { selector: string; model: LaneModel | null } {
  const item = asRecord(value);
  return typeof item?.selector === "string" && (item.model === null || isLaneModel(item.model));
}

/** Own native settings and catalog access without starting a second OMP conversation. */
export async function createCoordinatorNative(config: Config, store: Pick<StorePort, "getMeta" | "setMeta">,
  options: CoordinatorNativeOptions): Promise<CoordinatorNative> {
  // Native profile selection must precede settings/discovery imports that load dotenv.
  const launch = await parseNativeLaunch([...config.command.slice(1), "--cwd", config.headCwd]);
  const [{ Settings }, { cfgNoJudge, cfgOffline }, { ModelRegistry }, { discoverSessionAuthStorage }, resolver,
    { NativePresetManager }, { createWorkerMemorySync }, { createAgyMemory }, { createLaneJudge }, { isValidModelPresetName }] = await Promise.all([
    import("@oh-my-pi/pi-coding-agent/config/settings"),
    import("@oh-my-pi/pi-coding-agent/config/auxiliary-model-policy"),
    import("@oh-my-pi/pi-coding-agent/config/model-registry"),
    import("@oh-my-pi/pi-coding-agent/session/auth-broker-config"),
    import("@oh-my-pi/pi-coding-agent/config/model-resolver"),
    import("../omp/native-presets"), import("../omp/worker-memory-notes"), import("../omp/agy-memory"), import("../omp/lane-judge"),
    import("@oh-my-pi/pi-coding-agent/config/model-presets"),
  ]);
  const settings = await Settings.loadReadOnly({ cwd: config.headCwd, agentDir: launch.launchAgentDir, configFiles: launch.config });
  if (launch.offline) cfgOffline.override(settings, true);
  if (launch.noJudge) cfgNoJudge.override(settings, true);
  const auth = await discoverSessionAuthStorage(launch.launchAgentDir, { settings, cwd: config.headCwd });
  let closed = false;
  const assertOpen = () => { if (closed) throw new Error("Coordinator native services are closed"); };
  const owns = (head: CoordinatorNativeHead) => {
    const active = options.head();
    return !closed && active?.sessionId === head.sessionId && active.epoch === head.epoch;
  };
  try {
    const registry = new ModelRegistry(auth, join(launch.launchAgentDir, "models.yml"), { settings });
    const memorySession = "superagent-memory-" + createHash("sha256").update(config.stateDir).digest("hex").slice(0, 24);
    const agyMemory = createAgyMemory(settings, launch.launchAgentDir, () => registry.hasConcreteAuth("openrouter")
      ? registry.resolver("openrouter", { sessionId: memorySession }) : undefined);
    const refreshModels = async () => {
      assertOpen();
      await registry.refresh("offline");
      assertOpen();
    };
    await refreshModels();
    const modelSnapshot = async (selectors?: readonly string[]): Promise<NativeHeadModels> => {
      assertOpen();
      const head = options.head();
      if (!head) {
        const models = registry.getAvailable();
        return { current: null, models, ...(selectors ? { resolutions: selectors.map(selector => ({
          selector, model: resolver.resolveModelRoleValue(selector, models, {
            settings, matchPreferences: resolver.getModelMatchPreferences(settings),
          }).model ?? null,
        })) } : {}) };
      }
      const snapshot = asRecord(await head.service("models", selectors ? { selectors } : {}));
      if (!owns(head)) throw new Error("Native HEAD ownership changed while reading models");
      if (typeof snapshot?.agentDir !== "string" || resolve(snapshot.agentDir) !== resolve(launch.launchAgentDir)
        || typeof snapshot.cwd !== "string" || resolve(snapshot.cwd) !== resolve(config.headCwd))
        throw new Error("Native HEAD models belong to a different settings scope");
      const { current, models, resolutions } = snapshot;
      if (!Array.isArray(models) || !models.every(isNativeModel)
        || current !== null && !isLaneModel(current)
        || resolutions !== undefined && (!Array.isArray(resolutions) || !resolutions.every(isModelResolution)))
        throw new Error("Native HEAD returned an invalid model catalog");
      return { current, models, resolutions };
    };
    const availableModels = async () => (await modelSnapshot()).models;
    const presets = new NativePresetManager(settings, availableModels, provider => registry.hasConcreteAuth(provider));
    const laneJudge = createLaneJudge({ settings, registry }, launch.models);
    const inspectModels = async (selectors?: readonly string[]) => {
      const head = options.head();
      const snapshot = await modelSnapshot(selectors?.filter(selector => !selector.startsWith("preset:")));
      const available = codingModels(snapshot.models);
      const inspection = await presets.inspect(snapshot.models);
      const resolutions = selectors?.map(selector => {
        if (selector.startsWith("preset:")) {
          const name = selector.slice("preset:".length);
          if (!isValidModelPresetName(name)) return { selector, model: null, error: "Invalid native preset name" };
          const preset = inspection.presets.find(item => item.name === name);
          if (!preset?.resolvedDefault) return { selector, model: null, error: preset?.status === "valid"
            ? preset.reason : `Native preset "${name}" is ${preset?.status === "invalid" ? "invalid" : "missing"}` };
          return { selector, preset: name, model: available.find(candidate => sameLaneModel(candidate, preset.resolvedDefault)) ?? null };
        }
        const resolved = snapshot.resolutions?.find(item => item.selector === selector)?.model;
        return { selector, model: available.find(candidate => sameLaneModel(candidate, resolved)) ?? null };
      });
      if (head ? !owns(head) : closed || options.head() !== null)
        throw new Error("Native HEAD ownership changed while resolving model choices");
      return {
        current: snapshot.current ? { provider: snapshot.current.provider, id: snapshot.current.id } : null,
        candidates: resolutions ? [...new Map(resolutions.flatMap(item => item.model
          ? [[modelIdentityKey(item.model), item.model] as const] : [])).values()] : available,
        nativePresets: inspection, ...(resolutions ? { resolutions } : {}),
        guidance: "Catalog fields describe capabilities and prices, not measured performance, quota, or authority to spend.",
      };
    };
    const syncWorkerMemory = createWorkerMemorySync(store, async () => {
      const head = options.head();
      if (closed || !head) return null;
      const status = asRecord(await head.service("memory_status"));
      if (!owns(head) || status?.backend !== "mnemopi" || status.active !== true || status.writable !== true) return null;
      return {
        current: () => owns(head),
        async remember(text, metadata) {
          if (!owns(head)) throw new Error("Native HEAD ownership changed before memory transfer");
          const result = asRecord(await head.service("memory_remember", { text, metadata }));
          if (!owns(head) || typeof result?.memoryId !== "string" || !result.memoryId)
            throw new Error("Native memory transfer acknowledgement is unavailable");
          return result.memoryId;
        },
      };
    });
    return {
      presets, agyMemory, availableModels, inspectModels, refreshModels, syncWorkerMemory,
      judgeLanePreset: laneJudge.judgeLanePreset,
      initializePresets: choices => { assertOpen(); return presets.initialize(choices, store); },
      async close() {
        closed = true;
        try { await laneJudge.close(); await agyMemory.close(); } finally { auth.close(); }
      },
    };
  } catch (error) { auth.close(); throw error; }
}
