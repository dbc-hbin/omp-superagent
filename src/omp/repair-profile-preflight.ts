import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type * as NativeOverlays from "@oh-my-pi/pi-coding-agent/config/config-overlays";
import type * as NativeDirs from "@oh-my-pi/pi-utils/dirs";
import type * as NativePaths from "@oh-my-pi/pi-utils/path";

// Embedded in Gateway. Bun starts without caller env, bunfig, plugins or
// project cwd before it evaluates this script and loads installed modules.
const { installation, workspace, selectors, profile, files, limit } = await Bun.stdin.json() as {
  installation: string; workspace: string; selectors: Record<string, string>;
  profile: string | null; files: string[]; limit: number;
};
const staging = realpathSync(process.cwd());
Object.assign(process.env, selectors);
process.env.PI_NATIVES_DIR = join(staging, "natives");
// PI_CONFIG_DIR is HOME-relative in stock; explicit config overlays have
// their own original-cwd resolver. These directory selectors, however, would
// otherwise resolve against this private bootstrap's different cwd.
function rejectRelativeDirectories() {
  for (const key of ["PI_CODING_AGENT_DIR", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"]) {
    const value = process.env[key];
    if (value && !isAbsolute(value)) throw new Error("Owner profile directory selectors must be absolute for repair");
  }
}
rejectRelativeDirectories();
const load = (name: string) => import(pathToFileURL(Bun.resolveSync(name, installation)).href);
const { isEnoent } = await load("@oh-my-pi/pi-utils/fs-error") as typeof import("@oh-my-pi/pi-utils/fs-error");
const dirs = await load("@oh-my-pi/pi-utils/dirs") as typeof NativeDirs;
dirs.setProfile(profile ?? dirs.resolveProfileEnv(process.env.OMP_PROFILE, process.env.PI_PROFILE));
const activeProfile = dirs.getActiveProfile();
const initialAgent = dirs.getAgentDir();
const initialRoot = dirs.getConfigRootDir();
const home = homedir();
if (!isAbsolute(home) || !statSync(home).isDirectory()) throw new Error("Unverifiable owner home");

function statIfPresent(path: string, follow = true) {
  try { return follow ? statSync(path) : lstatSync(path); }
  catch (error) {
    if (!isEnoent(error)) throw error;
    return undefined;
  }
}

function readSettings(file: string): string | undefined {
  const initial = statIfPresent(file);
  if (!initial) return undefined;
  if (!initial.isFile() || initial.size > limit) throw new Error("Unverifiable owner settings");
  const fd = openSync(realpathSync(file), constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > limit || info.dev !== initial.dev || info.ino !== initial.ino)
      throw new Error("Unverifiable owner settings");
    const bytes = Buffer.allocUnsafe(info.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = readSync(fd, bytes, length, bytes.length - length, null);
      if (count === 0) break;
      length += count;
    }
    if (length !== info.size) throw new Error("Owner settings changed while reading");
    return bytes.toString("utf8", 0, length);
  } finally { closeSync(fd); }
}

// Use the same native data-only dotenv resolution as stock after profile
// selection; bound those inputs; never copy or print dotenv values.
for (const dir of new Set([initialAgent, initialRoot, home])) {
  const dot = statIfPresent(join(dir, ".env"));
  if (dot && (!dot.isFile() || dot.size > limit)) throw new Error("Unverifiable profile bootstrap");
}
await load("@oh-my-pi/pi-utils/env");
rejectRelativeDirectories();
const { configOverlayPaths } = await load("@oh-my-pi/pi-coding-agent/config/config-overlays") as typeof NativeOverlays;
const { expandTilde } = await load("@oh-my-pi/pi-utils/path") as typeof NativePaths;
const originalAgent = dirs.getAgentDir();
const originalRoot = dirs.getConfigRootDir();
const originalDb = dirs.getAgentDbPath(originalAgent);
const originalData = dirname(originalDb);
const originalBrokerCache = dirs.getAuthBrokerSnapshotCachePath();
const originalBrokerPool = process.env.OMP_AUTH_BROKER_ACCOUNT_POOL_FILE?.trim();
const nativeScope = dirs.getProjectDir();
let originalScope: string;
let originalProcessCwd: string;
// OMP's project spelling can differ from process.cwd() on macOS. Ask its
// public resolver for both, after all modules/env load, then restore the
// private cwd before parsing any settings. No discovery runs in the checkout.
try {
  dirs.setProjectDir(workspace);
  originalScope = dirs.getProjectDir();
  originalProcessCwd = process.cwd();
} finally {
  dirs.setProjectDir(staging);
}
// These stock file inputs go directly to filesystem APIs, not path.resolve.
// Keep lexical components (including symlink/..) so an absolute override
// still reaches the same object the native process would have opened.
const brokerCache = isAbsolute(originalBrokerCache) ? originalBrokerCache : originalProcessCwd + "/" + originalBrokerCache;
const brokerPool = originalBrokerPool && (isAbsolute(originalBrokerPool) ? originalBrokerPool : originalProcessCwd + "/" + originalBrokerPool);
const settingsDir = join(staging, "settings");
const nativeBase = join(settingsDir, "profile");
const profileParts = activeProfile ? ["profiles", activeProfile] : [];
const nativeRoot = join(nativeBase, ...profileParts);
const nativeAgent = join(nativeRoot, "agent");
const dataHome = join(staging, "data");
const dataRoot = join(dataHome, "omp", ...profileParts);
const cacheHome = join(staging, "cache");
const stateHome = join(staging, "state");

const mkdir = (dir: string) => mkdirSync(dir, { mode: 0o700, recursive: true });
const write = (file: string, bytes: string) => writeFileSync(file, bytes, { mode: 0o600, flag: "wx" });
function linkFile(from: string, to: string) {
  const info = statIfPresent(from);
  if (!info) return;
  if (!info.isFile()) throw new Error("Unverifiable native profile file");
  symlinkSync(realpathSync(from), to, "file");
}

// A repair needs native model selection, account policy, and approvals, not
// arbitrary profile/extension settings. Project only those leaves; even YAML
// comments and settings unknown to this stock surface must not be duplicated.
const settingsFields: Readonly<Record<string, readonly string[]>> = {
  "": ["autoResume", "autoTitle", "defaultThinkingLevel", "modelRoles", "modelPresets", "modelTags",
    "modelRoleStorage", "modelProviderOrder", "cycleOrder", "enabledModels", "disabledProviders"],
  auth: ["encrypt", "accountPolicies", "unpausedProviders"],
  session: ["maxCost", "warnCost"],
  "auth.broker": ["url"],
  models: ["offline", "noJudge", "noSpotlight"],
  model: ["loopGuard.enabled", "loopGuard.checkAssistantContent", "loopGuard.toolCallReminder",
    "toolCallLoopGuard.enabled", "toolCallLoopGuard.threshold", "toolCallLoopGuard.exemptTools"],
  providers: ["maxInFlightRequests", "anthropic.serverSideFallback", "anthropic.slowMode", "ollama-cloud.maxConcurrency",
    "webSearchTimeoutSeconds", "fireworksTier", "tinyModelDevice", "tinyModelDtype", "autoThinkingMaxEffort", "kimiApiFormat",
    "openaiWebsockets", "openaiResponsesWebsockets", "openaiLiveSteering", "muse-code.storeResponses", "openai-codex.daybreak",
    "cacheRetention", "cacheWarming", "cacheWarmingStrategy", "cacheWarmingCompactPercent", "cacheWarmingCompactTokens",
    "streamFirstEventTimeoutSeconds", "streamIdleTimeoutSeconds", "openrouterVariant", "fetch", "webKeyless"],
  tier: ["openai", "anthropic", "google", "devin", "subagent", "advisor"],
  retry: ["enabled", "maxRetries", "baseDelayMs", "maxDelayMs", "waitForUsageReset", "modelFallback",
    "fallbackOn", "rateLimitWalksChain", "usageAwareFallback", "usageReservePct", "usageReservePolicy",
    "fallbackChains", "fallbackRevertPolicy"],
  tools: ["approval", "approvalMode", "restrictedFolders", "intentTracing", "abortOnFabricatedResult", "maxTimeout", "commands",
    "commandDocs", "commandInline", "commandNotices", "artifactSpillThreshold", "artifactTailBytes", "artifactHeadBytes",
    "outputMaxColumns", "artifactTailLines", "artifactMaxBytes"],
  toolInterceptor: ["enabled", "rules"],
};

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

const selectedIds = Object.entries(settingsFields).flatMap(([section, fields]) =>
  fields.map(field => section ? section + "." + field : field));
const authorityRoots = ["auth", "session", "model", "models", "providers", "tier", "retry",
  "tools", "toolInterceptor", "permissions", "approval", "approvals", "restrictions", "security"] as const;
const scopeKeys = ["path", "paths", "pathPrefix", "pathPrefixes"];
const isScalar = (value: unknown) => value == null || ["string", "number", "boolean"].includes(typeof value);
const isListOfScalars = (value: unknown) => Array.isArray(value) && value.every(isScalar);
function verifyShape(id: string, value: unknown): void {
  if (value == null) return;
  const supportedArray = (value: unknown, fields: string[], nested: string[] = [], textItems = false) => {
    function entries(list: unknown, seen: Set<unknown>): boolean {
      if (!Array.isArray(list) || seen.has(list)) return false;
      seen.add(list);
      return list.every(item => (textItems && typeof item === "string") || Object.entries(recordOf(item) ?? {invalid: true}).every(([key, data]) => {
        if (nested.includes(key)) return entries(data, seen);
        return fields.includes(key) && (isScalar(data) || isListOfScalars(data));
      }));
    }
    return entries(value, new Set());
  };
  const record = recordOf(value);
  let valid: boolean;
  switch (id) {
    case "session.maxCost": case "session.warnCost":
      valid = typeof value === "number" && Number.isFinite(value) && value > 0; break;
    case "auth.broker.url": valid = typeof value === "string"; break;
    case "auth.accountPolicies": valid = Array.isArray(value) && value.every(policy =>
      Object.entries(recordOf(policy) ?? {invalid: true}).every(([key, data]) => key === "account"
        ? Object.entries(recordOf(data) ?? {invalid: true}).every(([key, selector]) =>
          ["email", "accountId", "projectId", "orgId"].includes(key) && typeof selector === "string")
        : key === "provider" ? typeof data === "string"
        : ["priority", "reservePct", "reclaimAbovePct"].includes(key) && typeof data === "number")); break;
    case "modelPresets": valid = record !== undefined && Object.values(record).every(preset => preset === null ||
      Object.entries(recordOf(preset) ?? {invalid: true}).every(([key, data]) => key === "modelRoles"
        ? Object.values(recordOf(data) ?? {invalid: false}).every(role => role == null || typeof role === "string")
        : key === "defaultThinkingLevel" && isScalar(data))); break;
    case "modelRoles": valid = record !== undefined &&
      Object.values(record).every(item => item == null || typeof item === "string"); break;
    case "tools.approval": valid = record !== undefined && Object.values(record).every(item =>
      item == null || typeof item === "string" && ["allow", "deny", "prompt"].includes(item.trim().toLowerCase())); break;
    case "modelTags": case "retry.fallbackChains": valid = record !== undefined &&
      Object.values(record).every(item => isScalar(item) || isListOfScalars(item)); break;
    case "enabledModels": case "disabledProviders": valid = supportedArray(value,
      [...scopeKeys, "values", "items", id === "enabledModels" ? "models" : "providers"], [], true); break;
    case "toolInterceptor.rules": valid = supportedArray(value,
      [...scopeKeys, "tools", "suggestedTool", "whenPolicy", "pattern", "flags", "question", "threshold", "message"],
      ["rules", "items", "values"]); break;
    default: valid = isScalar(value) || isListOfScalars(value);
  }
  if (!valid) throw new Error("Unsupported native owner policy shape");
}

function projectSettings(source: Record<string, unknown>, prefix = ""): Record<string, unknown> {
  const projected: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(source)) {
    const id = prefix ? prefix + "." + key : key;
    if (id === "auth.broker.token") {
      if (value != null && value !== "") throw new Error("Use stock OMP's environment or token file for the broker credential");
    } else if (selectedIds.includes(id)) {
      verifyShape(id, value);
      if (id === "auth.broker.url" && typeof value === "string" && value !== "" && !/^[A-Z_][A-Z0-9_]*$/.test(value)) {
        const url = new URL(value);
        if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password || url.search || url.hash)
          throw new Error("Use the native environment for credential-bearing broker URLs");
      }
      projected[key] = value;
    } else if (selectedIds.some(allowed => allowed.startsWith(id + "."))) {
      if (value === null) projected[key] = null;
      else {
        const nested = recordOf(value);
        if (!nested) throw new Error("Unsupported native owner policy group");
        projected[key] = projectSettings(nested, id);
      }
    } else if (authorityRoots.some(root => id === root || id.startsWith(root + "."))) {
      throw new Error("Unsupported native owner policy setting");
    }
  }
  return projected;
}

function settingsSnapshot(bytes: string): string {
  const parsed: unknown = Bun.YAML.parse(bytes);
  if (parsed == null) return "{}\n";
  const source = recordOf(parsed);
  if (!source) throw new Error("Settings must be a YAML mapping");
  // A token string with no matching env var is a literal to stock. Do not
  // guess whether one is a reference, or move a token onto argv or into a new
  // file. Stock still reads the original broker env or linked token file.
  const record = projectSettings(source);
  const tools = record.tools;
  // Stock resolves these paths relative to the model call's cwd. Keep the
  // original restriction scope after moving stock into its private directory.
  for (const [object, key] of [[record, "tools.restrictedFolders"],
    [tools && typeof tools === "object" && !Array.isArray(tools) ? tools as Record<string, unknown> : {}, "restrictedFolders"]] as const) {
    const value = object[key];
    if (!Array.isArray(value)) continue;
    object[key] = value.map(entry => {
      if (typeof entry !== "string" || !entry.trim() || isAbsolute(expandTilde(entry.trim()))) return entry;
      return resolve(workspace, expandTilde(entry.trim()));
    });
  }
  // Keep the matching owner entries (and the shape/order of each layer) for
  // native model filters and tool-policy rules. Stock matches these four
  // prefix keys against its cwd before resolving nested rules or values.
  function retargetScopes(list: unknown): void {
    if (!Array.isArray(list)) return;
    for (const entry of list) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const scoped = entry as Record<string, unknown>;
      const keys = ["path", "paths", "pathPrefix", "pathPrefixes"];
      const prefixes = keys.flatMap(key => Array.isArray(scoped[key]) ? scoped[key] as unknown[] : [scoped[key]])
        .filter((prefix): prefix is string => typeof prefix === "string");
      if (prefixes.length === 0) continue;
      for (const key of keys) delete scoped[key];
      scoped.path = prefixes.some(prefix => dirs.pathIsWithinLexical(
        resolve(originalProcessCwd, expandTilde(prefix)), originalScope))
        ? nativeScope : join(nativeScope, "unmatched-scope");
      for (const key of ["values", "items", "rules"]) retargetScopes(scoped[key]);
    }
  }
  const interceptor = record.toolInterceptor;
  for (const list of [record.disabledProviders, record.enabledModels, record["toolInterceptor.rules"],
    interceptor && typeof interceptor === "object" ? (interceptor as Record<string, unknown>).rules : undefined]) {
    retargetScopes(list);
  }
  return Bun.YAML.stringify(record);
}

let global: string | undefined;
for (const name of dirs.MAIN_CONFIG_FILENAMES) {
  global = readSettings(join(originalAgent, name));
  if (global !== undefined) break;
}
if (global === undefined && (statIfPresent(join(originalAgent, "settings.json"), false) ||
    statIfPresent(originalDb, false))) {
  // Native could still recover owner policy from either legacy store. Do not
  // open the database, run migration, or replace unknown policy with {}.
  await Bun.write(Bun.stdout, "owner-settings-migration-required\n");
  process.exit(0);
}
const resolvedOverlays = configOverlayPaths(originalScope, files);
if (resolvedOverlays.length > 32) throw new Error("Too many owner settings overlays");
const snapshot = global === undefined ? "{}\n" : settingsSnapshot(global);
const overlaySnapshots = resolvedOverlays.map(source => {
  const bytes = readSettings(source);
  if (bytes === undefined) throw new Error("Missing owner settings overlay");
  return settingsSnapshot(bytes);
});
// ConfigFile only writes model settings during the JSON→YAML migration.
// Bind the exact effective YAML target as a read-only stock input; never
// expose a JSON input that could trigger a second credential-bearing file.
let modelConfig: {name: string; path: string} | undefined;
for (const name of ["models.yml", "models.yaml"]) {
  const source = join(originalAgent, name);
  const info = statIfPresent(source);
  if (!info) continue;
  if (!info.isFile() || info.size > limit) throw new Error("Unverifiable native model settings");
  const path = realpathSync(source);
  const target = lstatSync(path);
  if (!target.isFile() || target.dev !== info.dev || target.ino !== info.ino || target.size > limit)
    throw new Error("Unverifiable native model settings");
  modelConfig = { name, path };
  break;
}
if (!modelConfig && statIfPresent(join(originalAgent, "models.json"), false))
  throw new Error("Native model settings require migration before repair");
mkdir(nativeAgent);
write(join(nativeAgent, "config.yml"), snapshot);
const overlays = [];
for (const [index, bytes] of overlaySnapshots.entries()) {
  const target = join(settingsDir, "owner-overlay-" + index + ".yml");
  write(target, bytes);
  overlays.push(target);
}

// Original native account data is routed, not imported or copied. The agent
// data root includes SQLite's WAL/SHM sidecars; alias the directory, never a
// database file (which would create a second set of SQLite sidecars).
// A genuinely fresh profile has no owner settings or SQLite policy to route.
// Keep its new session's database private, rather than creating a database
// without YAML that would force the next repair to refuse legacy ambiguity.
const data = global === undefined ? undefined : statIfPresent(originalData);
if (data) {
  if (!data.isDirectory()) throw new Error("Unverifiable native account data directory");
  mkdir(dirname(dataRoot));
  symlinkSync(realpathSync(originalData), dataRoot, "dir");
} else {
  // A fresh env-auth profile has no existing native data to route.
  mkdir(dataRoot);
}
mkdir(join(cacheHome, "omp", ...profileParts));
mkdir(join(stateHome, "omp", ...profileParts));
linkFile(join(initialRoot, ".env"), join(nativeRoot, ".env"));
linkFile(join(initialAgent, ".env"), join(nativeAgent, ".env"));
linkFile(join(originalRoot, "auth-broker.token"), join(nativeRoot, "auth-broker.token"));
if (modelConfig) symlinkSync(modelConfig.path, join(nativeAgent, modelConfig.name), "file");
const emptyOverlay = join(settingsDir, "owner-overlay-empty.yml");
write(emptyOverlay, "{}\n");
process.stdout.write(JSON.stringify({ overlays, environment: {
  PI_CONFIG_DIR: relative(home, nativeBase), PI_CODING_AGENT_DIR: nativeAgent,
  XDG_DATA_HOME: dataHome, XDG_STATE_HOME: stateHome, XDG_CACHE_HOME: cacheHome,
  PI_CONFIG_FILES: emptyOverlay, PI_NATIVES_DIR: join(staging, "natives"),
  OMP_DAEMON_DIR: join(staging, "daemon"), OMP_DAEMON_TCP: " ",
  OMP_DAEMON_IDLE_EXIT_GRACE_MS: "100", TMPDIR: staging,
  OMP_AUTH_BROKER_SNAPSHOT_CACHE: brokerCache,
  ...(brokerPool ? { OMP_AUTH_BROKER_ACCOUNT_POOL_FILE: brokerPool } : {}),
} }));
