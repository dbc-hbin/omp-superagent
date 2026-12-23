import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { errorMessage, toError } from "@oh-my-pi/pi-utils/type-guards";
import { hostPaths, loadConfigSnapshot } from "./config/config";
import { parseNativeLaunch } from "./omp/native-launch-profile";
import { readAgyUsage } from "./engines/agy-usage";
import { AgySession } from "./engines/agy";
import { managedAgyLaunch, managedAgyStatus } from "./omp/managed-super";
import type { Store as CoordinatorStore } from "./storage/store";
import type { Superagent as Coordinator } from "./runtime/controller";
import type { MemoryRuntimeContext } from "@oh-my-pi/pi-coding-agent/memory-backend";

const arguments_ = process.argv.slice(2);
if (arguments_.length !== 2 || arguments_[0] !== "--config") throw new Error("Usage: coordinator --config <absolute config>");
const configPath = arguments_[1];
const parent = Number(process.env.OMP_SUPERAGENT_COORDINATOR_PARENT_PID);
if (!Number.isSafeInteger(parent) || parent < 1 || parent !== process.ppid || !process.env.OMP_SUPERAGENT_GATEWAY_TOKEN)
  throw new Error("Only the owning Gateway may start the coordinator");
const shutdown = new AbortController();
const finished = Promise.withResolvers<void>();
const startupFinished = Promise.withResolvers<void>();
let runtime: Coordinator | undefined;
function requireRuntime(): Coordinator {
  if (!runtime) throw new Error("Coordinator is starting");
  return runtime;
}
let unownedStore: CoordinatorStore | undefined;
let runtimeStopping: Promise<void> | undefined;
let stopping: Promise<void> | undefined;
let closeTools: (() => Promise<void>) | undefined;
let closeNative: (() => Promise<void>) | undefined;
const report = (error: unknown) => console.error("Coordinator:", errorMessage(error));
const stopRuntime = (updatingAgy = false) => runtime ? runtimeStopping ??= runtime.stop(updatingAgy) : Promise.resolve();
const stop = () => stopping ??= (async () => {
  shutdown.abort();
  await startupFinished.promise;
  const results = await Promise.allSettled([stopRuntime()]);
  results.push(...await Promise.allSettled([
    Promise.resolve().then(() => closeTools?.()),
    Promise.resolve().then(() => closeNative?.()),
    Promise.resolve().then(() => unownedStore?.close()),
  ]));
  for (const result of results) if (result.status === "rejected") { report(result.reason); process.exitCode = 1; }
  process.stdin.pause();
  finished.resolve();
})();
process.stdin.on("end", () => { void stop(); });
process.stdin.on("error", () => { void stop(); });
process.stdin.resume();
process.on("SIGTERM", () => { void stop(); });
process.on("SIGINT", () => { void stop(); });

try {
  const { config, sourceHash } = await loadConfigSnapshot(configPath);
  if (sourceHash !== process.env.OMP_SUPERAGENT_COORDINATOR_CONFIG_SHA256)
    throw new Error("Gateway configuration changed before coordinator startup");
  shutdown.signal.throwIfAborted();
  await parseNativeLaunch([...config.command.slice(1), "--cwd", config.headCwd]);
  const [{ Store }, { createCoordinatorNative }, { createGatewayMessenger }, { startCoordinatorTools },
    { Superagent }, { HostConnection }, { DeliveryError }] = await Promise.all([
    import("./storage/store"), import("./gateway/coordinator-native"), import("./gateway/gateway-client"),
    import("./gateway/coordinator-tools"), import("./runtime/controller"), import("./omp/host"), import("./messaging/delivery"),
  ]);
  shutdown.signal.throwIfAborted();
  const store = unownedStore = new Store(join(config.stateDir, "coordination.sqlite"));
  const native = await createCoordinatorNative(config, store, {
    head: () => {
      const owner = runtime;
      if (!owner) return null;
      const binding = owner.getHeadBinding();
      return binding?.engine === "omp" ? { sessionId: binding.sessionId, epoch: binding.epoch,
        service: (operation, args) => owner.nativeHeadService(operation, args) } : null;
    },
  });
  closeNative = () => native.close();
  shutdown.signal.throwIfAborted();
  const messenger = createGatewayMessenger(config, shutdown.signal);
  const bridge = await startCoordinatorTools(config, {
    runtime: () => runtime,
    currentHead: () => runtime?.getHeadBinding() ?? null,
    currentAgy: target => runtime?.getAgyMemoryBinding(target) ?? null,
    memory: (binding, operation, params) => requireRuntime().agyMemoryTool(binding, operation, params),
    nativeServices: binding => ({
      sessionId: binding.sessionId,
      inspectModels: (selectors, engine) => engine === "agy" ? Promise.resolve(requireRuntime().inspectAgyModels()) : native.inspectModels(selectors),
      initializePresets: choices => native.initializePresets(choices),
    }),
    authorize: (name, input, sessionId, kind) => {
      requireRuntime().authorizeHeadTool(name, input !== null && typeof input === "object" && !Array.isArray(input)
        ? input as Record<string, unknown> : {}, sessionId, kind);
    },
    health: () => runtime ? { ...runtime.coordinatorHealth(), agySuperkit: managedAgyStatus() }
      : { ready: false, engine: "omp", busy: false },
    shutdown: async request => {
      const updatingAgy = Object.keys(request).length > 0;
      if (updatingAgy) {
        if (!runtime || runtimeStopping) throw new DeliveryError("Coordinator is unavailable for update", "rejected");
        runtime.assertAgyUpdateShutdown(request);
      } else if (runtime?.coordinatorHealth(false).busy) throw new DeliveryError("Coordinator is busy or holds uncertain work", "rejected");
      // Let the HTTP response finish before closing its server.
      try { await stopRuntime(updatingAgy); }
      finally { setTimeout(() => { void stop(); }, 0); }
    },
  });
  closeTools = bridge.close;
  shutdown.signal.throwIfAborted();
  const agyEnvironment = (id: string) => {
    const env = coordinator.childEnvironment(id);
    for (const name of Object.keys(env)) if (name.startsWith("OMP_SUPERAGENT_")) delete env[name];
    return env;
  };
  let initialAttachment = true;
  const coordinator: Coordinator = new Superagent(config, store, messenger, fileURLToPath(new URL("./lane-extension.ts", import.meta.url)), report, {
    connect: async path => {
      const initialHead = initialAttachment && path === hostPaths(config, "main").socketPath;
      const deadline = Date.now() + 30_000;
      for (;;) {
        shutdown.signal.throwIfAborted();
        try {
          const connection = await HostConnection.connectManaged(path);
          if (initialHead) initialAttachment = false;
          return connection;
        } catch (error) {
          if (!initialHead || Date.now() >= deadline || !(error instanceof Error) || !("code" in error)
            || !["ENOENT", "ECONNREFUSED"].includes(String(error.code))) throw error;
          await delay(100, undefined, { signal: shutdown.signal });
        }
      }
    },
    readAgyUsage: compact => readAgyUsage(config.headCwd, agyEnvironment("main"), compact ? "dashboard" : false),
    agyOptions: async (id, _epoch, signal) => ({
      ...await managedAgyLaunch(AbortSignal.any([shutdown.signal, signal])), env: agyEnvironment(id),
    }),
    openAgy: async ({ managedSuperkitPath, ...options }, id, epoch) => {
      shutdown.signal.throwIfAborted();
      if (process.ppid !== parent || process.stdin.readableEnded || process.stdin.destroyed)
        throw new Error("Gateway ownership ended before AGY startup");
      bridge.revokeAgyMcp(id);
      try { return await AgySession.open({ ...options, mcpServers: [bridge.agyMcp(id, epoch, managedSuperkitPath)] }); }
      catch (error) { bridge.revokeAgyMcp(id); throw error; }
    },
    switchHeadEngine: engine => messenger.switchHeadEngine(engine),
    headReady: () => messenger.reannounceReady(),
    requestRestart: request => messenger.requestRestart(request),
    ompModels: () => native.availableModels(),
    resolvePreset: (name, thinkingContext) => native.presets.resolve(name, thinkingContext),
    inspectPresets: () => native.presets.inspect(),
    judgeLanePreset: native.judgeLanePreset,
    syncPresetRoles: canWrite => native.presets.syncRoles(store, canWrite, () => native.refreshModels()),
    presetRolePaths: () => native.presets.watchedPaths(),
    persistPreset: selection => native.presets.persistSelection(selection),
    persistDefaultModel: model => native.presets.persistDefaultModel(model),
    syncWorkerMemory: native.syncWorkerMemory,
    agyMemory: native.agyMemory,
    topicMemory: {
      status: async () => coordinator.headEngine() === "agy" ? native.agyMemory.status()
        : await coordinator.nativeHeadService("memory_status") as Awaited<ReturnType<MemoryRuntimeContext["status"]>>,
      search: async query => coordinator.headEngine() === "agy" ? native.agyMemory.search(query)
        : await coordinator.nativeHeadService("memory_search", { query }) as Awaited<ReturnType<MemoryRuntimeContext["search"]>>,
    },
    readHeadQuota: async (failure, sessionId, signal) => {
      signal.throwIfAborted();
      if (coordinator.getHeadBinding()?.sessionId !== sessionId) return false;
      return await coordinator.nativeHeadService("read_quota", { failure }) === true;
    },
    reapHeadJobs: async ({ sessionId, sessionFile }) => {
      if (coordinator.getHeadBinding()?.sessionId !== sessionId) throw new Error("Native HEAD ownership changed");
      return await coordinator.nativeHeadService("reap_jobs", { sessionFile }) === true;
    },
  });
  runtime = coordinator;
  unownedStore = undefined;
  await coordinator.start();
  startupFinished.resolve();
  await finished.promise;
} catch (error) {
  startupFinished.resolve();
  report(toError(error));
  process.exitCode = 1;
  await stop();
}
