import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { chmod, link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { agyProfileName, buildAgyProfile } from "./agy-profile";
import type { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { WorkerHostProfile } from "../worker/worker-profile";
import type { WorkerMemoryLaunch, WorkerMemoryPlan } from "../worker/worker-memory-storage";
import type { ManagedMemoryStatus } from "./managed-memory";
import type { NativeProfile, NativeProfileBinding, NativeProfilePaths } from "./native-sessions";

const projectRoot = fileURLToPath(new URL("../../", import.meta.url));
const ownership = "omp-superagent-managed-superkit-v1";
const hash = /^[0-9a-f]{40,64}$/;
const sha256 = /^[0-9a-f]{64}$/;
const releaseVersion = /^v(\d+\.\d+\.\d+)$/;
const officialReleaseApi = "https://api.github.com/repos/dbc-hbin/omp-superkit/releases/latest";
const agyRepository = "https://github.com/dbc-hbin/agy-superkit.git";
const agyReleaseApi = "https://api.github.com/repos/dbc-hbin/agy-superkit/releases/latest";
const officialTagApi = /^https:\/\/api\.github\.com\/repos\/dbc-hbin\/omp-superkit\/releases\/tags\/(v[0-9]+\.[0-9]+\.[0-9]+)$/;
const releaseTokenEnv = "OMP_SUPERAGENT_SUPERKIT_GITHUB_TOKEN";
export const MANAGED_SUPERKIT_ENV = "OMP_SUPERAGENT_MANAGED_SUPERKIT_PATH";
export const RELEASE_SUPERKIT_ROOT_ENV = "OMP_SUPERAGENT_RELEASE_SUPERKIT_ROOT";
// Only explicitly injected fixtures propagate. The per-Host revision marker above
// is informational: a new lane must resolve the current active revision afresh.
export const MANAGED_SUPERKIT_FIXTURE_ENV = "OMP_SUPERAGENT_TEST_MANAGED_SUPERKIT_PATH";
export const MANAGED_SUPERKIT_FIXTURE_ROOT_ENV = "OMP_SUPERAGENT_TEST_MANAGED_SUPERKIT_ROOT";

export interface SuperkitManifest {
  repository: string;
  releaseApi: string;
  directory: string;
  checkIntervalMs: number;
  commandTimeoutMs: number;
  probeTimeoutMs: number;
}
export interface ManagedSuperkitStatus {
  revision: string | null;
  releaseTag: string | null;
  packagePath: string | null;
  /** Unmodified release when the engine launches a derived package. */
  sourcePackagePath?: string;
  upstreamRevision: string | null;
  upstreamReleaseTag: string | null;
  checkedAt: string | null;
  error: string | null;
  updating: boolean;
  injected?: boolean;
}
type ReleaseIdentity = { readonly tag: string; readonly sha256: string };
interface ActiveRevision { revision: string; repository: string; branch?: string; release?: ReleaseIdentity; preparedAt: string }
interface PackageManifest {
  name?: string;
  version?: string;
  omp?: { extensions?: string[]; skills?: string[]; [key: string]: unknown };
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
}
export interface ManagedSuperkitOptions {
  manifestPath?: string;
  root?: string;
  releaseTag?: string;
  releaseSha256?: string;
}

// Keep release handoffs and custom installation roots paired, but never share
// an active pointer, update lock or immutable distribution between engines.
export function managedAgyOptions(ompRoot = process.env[MANAGED_SUPERKIT_FIXTURE_ROOT_ENV] || process.env[RELEASE_SUPERKIT_ROOT_ENV]): ManagedSuperkitOptions {
  return { root: ompRoot ? `${resolve(ompRoot)}-agy` : undefined,
    manifestPath: fileURLToPath(new URL("../../upstream/agy-super.json", import.meta.url)) };
}

export function managedAgyStatus(): ManagedSuperkitStatus | { error: string } {
  try { return managedSuperkitStatus(managedAgyOptions()); }
  catch (error) { return { error: error instanceof Error ? error.message : String(error) }; }
}

export async function managedAgyLaunch(signal?: AbortSignal,
  preparation: "if-missing" | "prepare-profile" | "installed-only" = "if-missing") {
  signal?.throwIfAborted();
  const command = Bun.which("agy");
  if (!command) throw new Error("Install and authenticate the native AGY CLI before selecting it");
  const options = managedAgyOptions();
  // AGY may have been installed after SA. An existing installation never
  // waits on a remote check, and no live ACP process follows a moving pointer.
  if (preparation === "if-missing" && !readActive(rootFor(options))) await prepareManagedSuperkit(options, signal, "if-missing");
  signal?.throwIfAborted();
  // Pin ACP discovery and MCP references to the same native profile, even across an update.
  const { root, active, packagePath, manifest } = activeInstallation(options);
  const profile = agyProfile(root, active);
  if (preparation === "installed-only") {
    if (!profile.ready()) throw new Error("Managed AGY Superkit profile is not prepared");
  } else {
    await prepareAgyProfile(profile, packagePath, manifest, signal, preparation === "prepare-profile");
  }
  return { command: [command, "acp", "--process-per-session", "--dangerously-skip-permissions", "--add-dir", profile.workspace],
    managedSuperkitPath: profile.packagePath };
}

export function readSuperkitManifest(manifestPath = join(projectRoot, "upstream/super.json")): SuperkitManifest {
  const value = JSON.parse(readFileSync(manifestPath, "utf8")) as SuperkitManifest;
  if (!value.repository || typeof value.releaseApi !== "string" || !/^https?:\/\//.test(value.releaseApi) || !value.directory ||
      !Number.isSafeInteger(value.checkIntervalMs) || value.checkIntervalMs < 60_000 ||
      !Number.isSafeInteger(value.commandTimeoutMs) || value.commandTimeoutMs < 1_000 ||
      !Number.isSafeInteger(value.probeTimeoutMs) || value.probeTimeoutMs < 1_000)
    throw new Error("Invalid managed Superkit manifest");
  return value;
}
function rootFor(options: ManagedSuperkitOptions, manifest = readSuperkitManifest(options.manifestPath)): string {
  return resolve(options.root ?? resolve(projectRoot, manifest.directory));
}
function assertOwned(root: string): void {
  const stat = lstatSync(root);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid?.() || (stat.mode & 0o077))
    throw new Error("Managed Superkit directory must be a private owned directory");
  if (readFileSync(join(root, "owner.json"), "utf8") !== JSON.stringify({ owner: ownership }))
    throw new Error("Refusing to modify an unrelated Superkit directory");
}
function readActive(root: string): ActiveRevision | null {
  try {
    const value = JSON.parse(readFileSync(join(root, "active.json"), "utf8")) as ActiveRevision;
    if (!hash.test(value.revision) || !value.repository ||
        (value.release === undefined ? !value.branch
          : !value.release || typeof value.release.tag !== "string" || !releaseVersion.test(value.release.tag) ||
            typeof value.release.sha256 !== "string" || !sha256.test(value.release.sha256)))
      throw new Error("Invalid managed Superkit active pointer");
    return value;
  } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
}
function installationDirectory(root: string, active: ActiveRevision): string {
  return active.release ? join(root, "releases", active.release.sha256) : join(root, "revisions", active.revision);
}
function packageDirectory(directory: string, repository: string): string {
  return repository === agyRepository ? join(directory, "workspace", ".agents", "plugins", "agy-superkit") : join(directory, "package");
}
function validatePackage(directory: string, active: ActiveRevision): string {
  const path = packageDirectory(directory, active.repository);
  if (active.repository !== agyRepository) return validateManagedSuperkitPackage(path);
  const plugin: unknown = JSON.parse(readFileSync(join(path, "plugin.json"), "utf8"));
  if (!record(plugin) || plugin.name !== "agy-superkit" || typeof plugin.version !== "string"
      || !active.release || `v${plugin.version}` !== active.release.tag)
    throw new Error("AGY Superkit plugin identity does not match its release");
  return path;
}
function sameRelease(a?: ReleaseIdentity, b?: ReleaseIdentity): boolean {
  return a?.tag === b?.tag && a?.sha256 === b?.sha256;
}

export function readManagedSuperkitPackage(packagePath: string) {
  if (!isAbsolute(packagePath)) throw new Error("Managed Superkit package must have an absolute path");
  const canonical = realpathSync(packagePath);
  const pkg = JSON.parse(readFileSync(join(canonical, "package.json"), "utf8")) as PackageManifest;
  if (pkg.name !== "omp-superkit" || !Array.isArray(pkg.omp?.extensions) || !pkg.omp.extensions.length)
    throw new Error("Managed Superkit package has no native extension manifest");
  const extensionFiles = pkg.omp.extensions.map(entry => {
    if (typeof entry !== "string" || !entry || isAbsolute(entry)) throw new Error("Invalid managed Superkit extension entry");
    const target = realpathSync(resolve(canonical, entry));
    if (!target.startsWith(canonical + sep) || !lstatSync(target).isFile()) throw new Error("Managed Superkit extension leaves its package");
    return target;
  });
  return { packagePath: canonical, extensionFiles, version: pkg.version };
}
export function validateManagedSuperkitPackage(packagePath: string): string {
  return readManagedSuperkitPackage(packagePath).packagePath;
}
export function activeManagedSuperkit(options: ManagedSuperkitOptions = {}): string {
  return activeInstallation(options).packagePath;
}
function activeInstallation(options: ManagedSuperkitOptions) {
  const manifest = readSuperkitManifest(options.manifestPath);
  const root = rootFor(options, manifest);
  try { assertOwned(root); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error("Mandatory managed Superkit is not installed; run bun run prepare:superkit");
    throw error;
  }
  const active = readActive(root);
  if (!active) throw new Error("Mandatory managed Superkit is not installed; run bun run prepare:superkit");
  if ((active.repository === agyRepository) !== (manifest.repository === agyRepository))
    throw new Error("Managed Superkit engine does not match its active pointer");
  const revisionRoot = installationDirectory(root, active);
  const provenance = JSON.parse(readFileSync(join(revisionRoot, "provenance.json"), "utf8")) as ActiveRevision;
  if (provenance.revision !== active.revision || provenance.repository !== active.repository ||
      !sameRelease(provenance.release, active.release))
    throw new Error("Managed Superkit provenance does not match its active pointer");
  return { root, manifest, active, packagePath: validatePackage(revisionRoot, active) };
}
function selectedPackage(root: string, active: ActiveRevision): Pick<ManagedSuperkitStatus, "packagePath" | "sourcePackagePath" | "error"> {
  const source = packageDirectory(installationDirectory(root, active), active.repository);
  if (active.repository !== agyRepository) return { packagePath: source, error: null };
  // Report a broken selection without blocking a different upstream release
  // from being prepared. Never present the source as a usable substitute.
  try {
    const profile = agyProfile(root, active);
    if (!profile.ready()) throw new Error("Managed AGY Superkit profile is not prepared");
    return { sourcePackagePath: source, packagePath: profile.packagePath, error: null };
  } catch (error) {
    return { sourcePackagePath: source, packagePath: null,
      error: error instanceof Error ? error.message : "Invalid managed AGY Superkit profile" };
  }
}
export function managedSuperkitStatus(options: ManagedSuperkitOptions = {}): ManagedSuperkitStatus {
  const root = rootFor(options);
  let saved: Partial<ManagedSuperkitStatus> = {};
  try { saved = JSON.parse(readFileSync(join(root, "status.json"), "utf8")); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  const active = readActive(root);
  const selection = active ? selectedPackage(root, active) : { packagePath: null, error: null };
  return { revision: active?.revision ?? null, releaseTag: active?.release?.tag ?? null,
    ...selection,
    upstreamRevision: saved.upstreamRevision ?? null, upstreamReleaseTag: saved.upstreamReleaseTag ?? null, checkedAt: saved.checkedAt ?? null,
    error: selection.error ?? saved.error ?? null,
    updating: saved.updating ?? false };
}
async function atomicJson(path: string, value: unknown): Promise<void> {
  const { writeFileAtomically } = await import("@oh-my-pi/pi-coding-agent/utils/atomic-file");
  await writeFileAtomically(path, JSON.stringify(value, null, 2) + "\n");
}
async function initialize(root: string): Promise<void> {
  try {
    await mkdir(root, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    // Concurrent initialization may have created the directory just before its
    // ownership marker. Never claim a pre-existing, unmarked directory.
    for (let attempt = 0; attempt < 20; attempt++) {
      try { assertOwned(root); return; }
      catch (cause) { if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause; }
      await Bun.sleep(10);
    }
    assertOwned(root);
    return;
  }
  // A second installer may already be reading owner.json. Publish complete bytes
  // without replacing an existing marker or claiming a directory we didn't create.
  const marker = join(root, `.owner-${crypto.randomUUID()}.tmp`);
  try {
    await writeFile(marker, JSON.stringify({ owner: ownership }), { flag: "wx", mode: 0o600 });
    await link(marker, join(root, "owner.json"));
  } finally {
    await rm(marker, { force: true });
  }
  assertOwned(root);
}
async function run(args: string[], cwd: string, timeout: number, options: {
  readonly env?: Record<string, string>;
  readonly input?: Blob;
  readonly signal?: AbortSignal;
} = {}): Promise<string> {
  options.signal?.throwIfAborted();
  const { [releaseTokenEnv]: _token, ...publicEnv } = process.env;
  const child = Bun.spawn(args, { cwd, env: options.env ?? publicEnv, stdin: options.input ?? "ignore",
    stdout: "pipe", stderr: "pipe", timeout, signal: options.signal, killSignal: "SIGKILL" });
  const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  options.signal?.throwIfAborted();
  if (exit !== 0) throw new Error(`${args[0]} ${args[1] ?? ""} failed (${exit}): ${stderr.slice(-2000)}`);
  return stdout.trim();
}
function download(url: string, options: {
  readonly cwd: string;
  readonly timeout: number;
  readonly signal?: AbortSignal;
  readonly args: readonly string[];
  readonly authorization?: Blob;
}): Promise<string> {
  // Send authenticated metadata requests directly: never forward the header on
  // redirects or expose it in curl's arguments or environment.
  const route = options.authorization ? ["--header", "@-"]
    : ["--location", "--max-redirs", "5", "--proto-redir", "=https"];
  return run(["curl", "--disable", "--fail", "--silent", "--show-error", "--proto", "=http,https",
    ...route, ...options.args, "--", url], options.cwd, options.timeout, { input: options.authorization, signal: options.signal });
}
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
async function latestRelease(manifest: SuperkitManifest, root: string, signal?: AbortSignal): Promise<ReleaseIdentity & { readonly url: string }> {
  const pinnedTag = officialTagApi.exec(manifest.releaseApi)?.[1];
  const token = manifest.releaseApi === officialReleaseApi || manifest.releaseApi === agyReleaseApi || pinnedTag ? process.env[releaseTokenEnv] : undefined;
  // Keep GitHub's access token opaque; only reject characters unsafe in an HTTP header.
  if (token && /[\p{Cc}\s]/u.test(token)) throw new Error(`Invalid ${releaseTokenEnv}`);
  const data: unknown = JSON.parse(await download(manifest.releaseApi, {
    cwd: root, timeout: manifest.commandTimeoutMs, signal,
    args: ["--header", "Accept: application/vnd.github+json", "--max-filesize", "2097152"],
    authorization: token ? new Blob([`Authorization: Bearer ${token}\n`]) : undefined,
  }));
  const tag = record(data) ? data.tag_name : undefined;
  const version = typeof tag === "string" ? releaseVersion.exec(tag)?.[1] : undefined;
  if (!record(data) || typeof tag !== "string" || !version || data.draft !== false || data.prerelease !== false ||
      !Array.isArray(data.assets)) throw new Error("Superkit upstream did not advertise a stable GitHub release");
  if (pinnedTag && tag !== pinnedTag) throw new Error(`Expected Superkit release ${pinnedTag}, got ${tag}`);
  const assets: unknown[] = data.assets;
  const zips = assets.filter((asset): asset is Record<string, unknown> & { name: string } =>
    record(asset) && typeof asset.name === "string" && /\.zip$/i.test(asset.name));
  const name = manifest.repository === agyRepository ? "agy-superkit" : "omp-superkit";
  const standard = zips.filter(asset => asset.name === `${name}-${version}.zip`);
  // Prefer the published convention when there are also auxiliary ZIPs.
  // Otherwise a unique attached ZIP can be renamed; its contents still have
  // to pass package identity, checksum, and native compatibility verification.
  const matches = standard.length ? standard : zips;
  const [asset] = matches;
  const digest = typeof asset?.digest === "string" ? /^sha256:([0-9a-f]{64})$/.exec(asset.digest)?.[1] : undefined;
  if (matches.length !== 1 || !digest || typeof asset?.browser_download_url !== "string" ||
      !/^https?:\/\//.test(asset.browser_download_url))
    throw new Error(`Superkit release ${tag} does not have a unique packaged ZIP with a SHA-256 digest`);
  return { tag, sha256: digest, url: asset.browser_download_url };
}

/** Resolve the same release identity the installer would select, without writing anything. */
export async function managedSuperkitLatestIdentity(manifestPath?: string): Promise<ReleaseIdentity> {
  const { tag, sha256: digest } = await latestRelease(readSuperkitManifest(manifestPath), process.cwd());
  return { tag, sha256: digest };
}

async function unpackRelease(release: ReleaseIdentity & { readonly url: string }, stage: string, manifest: SuperkitManifest, signal?: AbortSignal) {
  const timeout = manifest.commandTimeoutMs;
  const agy = manifest.repository === agyRepository;
  const zip = join(stage, "release.zip");
  await download(release.url, { cwd: stage, timeout, signal, args: ["--max-filesize", "67108864", "--output", zip] });
  const checksum = createHash("sha256");
  for await (const chunk of Bun.file(zip).stream()) checksum.update(chunk);
  if (checksum.digest("hex") !== release.sha256) throw new Error(`Superkit release ${release.tag} ZIP failed SHA-256 verification`);
  const unpacked = join(stage, "unpacked");
  await mkdir(unpacked, { mode: 0o700 });
  await run(["unzip", "-q", zip, "-d", unpacked], stage, timeout, { signal });
  const entries = await readdir(unpacked, { withFileTypes: true });
  const candidates = [unpacked, ...entries.filter(entry => entry.isDirectory()).map(entry => join(unpacked, entry.name))]
    .flatMap(packagePath => {
      const path = join(packagePath, agy ? "plugin.json" : "package.json");
      if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) return [];
      const pkg = JSON.parse(readFileSync(path, "utf8")) as PackageManifest;
      return pkg?.name === (agy ? "agy-superkit" : "omp-superkit") ? [{ packagePath, pkg }] : [];
    });
  const [candidate] = candidates;
  if (candidates.length !== 1 || !candidate)
    throw new Error("Superkit ZIP must contain one package at its root or under one wrapper directory");
  await checkLinks(candidate.packagePath);
  return candidate;
}
async function immutableTree(directory: string): Promise<void> {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) await immutableTree(path);
    else if (!entry.isSymbolicLink()) { const stat = await lstat(path); await chmod(path, 0o444 | (stat.mode & 0o111)); }
  }
  await chmod(directory, 0o555);
}
async function checkLinks(directory: string, root = directory): Promise<void> {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) await checkLinks(path, root);
    else if (entry.isSymbolicLink()) {
      const target = realpathSync(path);
      if (!target.startsWith(root + sep)) throw new Error("Managed Superkit resource symlink leaves its package");
    }
  }
}
// Never edit a verified release or a running session's files. Both an updated
// distribution and a changed adapter get their own atomic, read-only workspace.
function agyProfile(root: string, active: ActiveRevision) {
  const identity = createHash("sha256").update(installationDirectory(root, active))
    .update(readFileSync(new URL("./agy-profile.ts", import.meta.url))).digest("hex");
  const directory = join(root, "native-" + identity);
  const workspace = join(directory, "workspace");
  const packagePath = join(workspace, ".agents", "plugins", agyProfileName);
  const ready = () => {
    const stat = lstatSync(workspace, { throwIfNoEntry: false });
    if (!stat) return false;
    if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o222)
      || !lstatSync(join(packagePath, "plugin.json"), { throwIfNoEntry: false })?.isFile()
      || !lstatSync(join(packagePath, "skills"), { throwIfNoEntry: false })?.isDirectory())
      throw new Error("Invalid managed AGY Superkit profile");
    const discovery: unknown = JSON.parse(readFileSync(join(workspace, ".agents", "plugins.json"), "utf8"));
    if (!record(discovery) || !Array.isArray(discovery.exclude) || !discovery.exclude.includes("agy-superkit")
      || discovery.exclude.includes(agyProfileName)) throw new Error("Invalid managed AGY Superkit discovery settings");
    const plugin: unknown = JSON.parse(readFileSync(join(packagePath, "plugin.json"), "utf8"));
    if (!record(plugin) || plugin.name !== agyProfileName || `v${plugin.version}` !== active.release?.tag)
      throw new Error("Managed AGY Superkit profile does not match its release");
    return true;
  };
  return { root, directory, workspace, packagePath, ready };
}

async function prepareAgyProfile(profile: { root: string; directory: string; packagePath: string; ready(): boolean },
  source: string, manifest: SuperkitManifest, signal: AbortSignal | undefined, validateCached: boolean) {
  if (profile.ready()) {
    if (!validateCached) return;
    const stage = await mkdtemp(join(profile.root, ".native-stage-"));
    try { await probe(profile.packagePath, stage, manifest, signal, agyProfileName); }
    finally { await rm(stage, { recursive: true, force: true }); }
    return;
  }
  const { withFileLock } = await import("@oh-my-pi/pi-utils/file-lock");
  await withFileLock(profile.directory, async () => {
    if (profile.ready()) return;
    const stage = await mkdtemp(join(profile.root, ".native-stage-"));
    try {
      // macOS needs a writable directory to move it between parents.
      const distribution = join(stage, "distribution");
      const candidate = join(distribution, "workspace");
      await buildAgyProfile(source, candidate);
      await probe(join(candidate, ".agents", "plugins", agyProfileName), stage, manifest, signal, agyProfileName);
      signal?.throwIfAborted();
      await immutableTree(candidate);
      await rename(distribution, profile.directory);
    } finally { await rm(stage, { recursive: true, force: true }); }
  }, { signal, retries: Math.ceil(manifest.probeTimeoutMs / 25), retryDelayMs: 25 });
}
async function probe(packagePath: string, stage: string, manifest: SuperkitManifest, signal?: AbortSignal, pluginName = "agy-superkit"): Promise<void> {
  const probeHome = join(stage, "probe-home");
  await mkdir(probeHome, { mode: 0o700 });
  const home = await realpath(probeHome);
  const env: Record<string, string> = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, USERPROFILE: home,
    PI_CODING_AGENT_DIR: join(home, "agent"), XDG_CONFIG_HOME: join(home, "config"),
    XDG_DATA_HOME: join(home, "data"), XDG_CACHE_HOME: join(home, "cache"), CI: "true", NO_COLOR: "1" };
  if (process.env.PI_NATIVES_DIR) env.PI_NATIVES_DIR = process.env.PI_NATIVES_DIR;
  if (manifest.repository === agyRepository) {
    const agy = Bun.which("agy");
    if (!agy) throw new Error("Install the native AGY CLI to validate AGY Superkit");
    const result: unknown = JSON.parse(await run([agy, "plugin", "validate", packagePath, "--strict", "--json"],
      home, manifest.probeTimeoutMs, { env, signal }));
    if (!record(result) || result.name !== pluginName || !record(result.components)
      || typeof result.components.skills !== "number" || result.components.skills < 1)
      throw new Error("AGY did not recognize the managed Superkit skills");
    return;
  }
  await run([process.execPath, "--no-env-file", fileURLToPath(new URL("../managed-super-probe.ts", import.meta.url)), packagePath],
    home, manifest.probeTimeoutMs, { env, signal });
}

export type ManagedSuperkitLaunchInput = {
  cwd: string;
  managedSuperkitPath: string;
  extensionPaths: string[];
  configPath: string;
  parentConfigPath?: string;
  /** Native argv prefix retained verbatim by the caller when it replaces the generated Host args. */
  commandArgs: string[];
  /** Exact native OMP argv, including the original command's flags and generated Host args; no executable prefix. */
  launchArgs: string[];
  worker?: Pick<WorkerHostProfile, "extensionPaths" | "memory" | "trustedWorkspaceRoot" | "nativeProfile">;
  expectedNativeProfile?: NativeProfile;
};
type ManagedSuperkitLaunchOptions = Omit<ManagedSuperkitLaunchInput, "managedSuperkitPath"> & {
  managedSuperkitPath?: string;
  env: Record<string, string | undefined>;
  bunCommand: string[];
  discoveryTimeoutMs?: number;
};
export type ManagedSuperkitLaunchComposition = {
  extensionPaths: string[];
  noExtensions: boolean;
  memoryWriteDir: string | null;
  nativeProfile?: NativeProfile;
  nativeProfilePaths?: NativeProfilePaths;
  nativeDotenvPaths?: string[];
  workerMemory?: WorkerMemoryPlan;
  workerMemoryDormant?: true;
};

const LAUNCH_DISCOVERY_TIMEOUT_MS = 30_000;
const LAUNCH_OUTPUT_LIMIT = 16 * 1024 * 1024; // Same bound as the Rust Gateway.
const LAUNCH_MARKER = "MANAGED_SUPERKIT_LAUNCH ";
const LAUNCH_ERROR_MARKER = "MANAGED_SUPERKIT_LAUNCH_ERROR ";

async function launchPhase<T>(deadline: number, message: string, run: (assertActive: () => void) => Promise<T>): Promise<T> {
  const { withTimeout } = await import("@oh-my-pi/pi-utils/async");
  let finished = false;
  const assertActive = () => {
    if (finished || performance.now() >= deadline) throw new Error(message);
  };
  try {
    const result = await withTimeout(run(assertActive), Math.max(0, Math.ceil(deadline - performance.now())), message);
    assertActive();
    return result;
  } finally { finished = true; }
}

/** Snapshot native discovery in the exact environment the installed CLI will use. */
export async function managedSuperkitLaunchExtensions(options: ManagedSuperkitLaunchOptions & { managedSuperkitPath: string }): Promise<ManagedSuperkitLaunchComposition> {
  return (await managedSuperkitLaunch(options)).composition;
}

/**
 * Run native launch discovery in the Host SDK helper. With `prepare`, the same
 * helper process then prepares the native session from the manifest the caller
 * builds after seeing the composition, so one launch costs one helper spawn.
 * The helper prepares nothing until that manifest arrives on its stdin.
 */
export async function managedSuperkitLaunch(options: ManagedSuperkitLaunchOptions, prepare?: {
  /** Native stderr destination; preparation output may contain session data. */
  stderr: number;
  timeoutMs: number;
  beforeManifest?: () => void;
  manifest: (composition: ManagedSuperkitLaunchComposition) => unknown;
}): Promise<{ composition: ManagedSuperkitLaunchComposition; prepared?: string; deadline?: number }> {
  if (!options.bunCommand.length) throw new Error("Managed Superkit discovery requires the launcher's Bun command");
  const { env, bunCommand, discoveryTimeoutMs = LAUNCH_DISCOVERY_TIMEOUT_MS, ...input } = options;
  const helper = fileURLToPath(new URL("../host-sdk-helper.ts", import.meta.url));
  const child = Bun.spawn([...bunCommand, ...(input.worker ? ["--no-install"] : []), helper, "launch"], {
    cwd: input.worker ? dirname(options.configPath) : options.cwd,
    env: Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
    stdin: "pipe", stdout: "pipe", stderr: prepare?.stderr ?? "ignore",
  });
  const reader = child.stdout.getReader();
  const decoder = new TextDecoder();
  let output = "";
  let bytes = 0;
  const read = async () => {
    const chunk = await reader.read();
    if (chunk.done) return false;
    bytes += chunk.value.byteLength;
    if (bytes > LAUNCH_OUTPUT_LIMIT) throw new Error("Host SDK launch output exceeded its bound");
    output += decoder.decode(chunk.value, { stream: true });
    return true;
  };
  try {
    const discoveryDeadline = performance.now() + Math.max(1, discoveryTimeoutMs);
    const composition = await launchPhase(discoveryDeadline, "Stock OMP discovery timed out", async () => {
      child.stdin.write(JSON.stringify(input.managedSuperkitPath === undefined ? null : input) + "\n");
      child.stdin.flush();
      let scan = 0;
      for (;;) {
        const newline = output.indexOf("\n", scan);
        if (newline < 0) {
          scan = output.length;
          if (await read()) continue;
          throw new Error("Stock OMP discovery did not return a launch composition");
        }
        const line = output.slice(0, newline);
        output = output.slice(newline + 1);
        scan = 0;
        if (line.startsWith(LAUNCH_ERROR_MARKER)) throw new Error(JSON.parse(line.slice(LAUNCH_ERROR_MARKER.length)));
        if (line.startsWith(LAUNCH_MARKER)) {
          const result: ManagedSuperkitLaunchComposition = JSON.parse(line.slice(LAUNCH_MARKER.length));
          if (!prepare) {
            child.stdin.end();
            // Discovery-only mode has no further output to consume.
            if (await child.exited !== 0) throw new Error("Stock OMP discovery failed");
          }
          return result;
        }
      }
    });
    if (!prepare) return { composition };

    const deadline = performance.now() + Math.max(1, prepare.timeoutMs);
    const timeout = "Native session preparation timed out";
    bytes = Buffer.byteLength(output);
    const prepared = await launchPhase(deadline, timeout, async assertActive => {
      const payload = JSON.stringify(await prepare.manifest(composition));
      // A timed-out manifest builder must never cross the worker launch fence.
      assertActive();
      prepare.beforeManifest?.();
      child.stdin.write(payload);
      child.stdin.end();
      while (await read()) {}
      if (await child.exited !== 0) throw new Error("Native session preparation failed");
      return output + decoder.decode();
    });
    return { composition, prepared, deadline };
  } finally {
    // A descendant can hold a pipe open after the helper exits. Stop observing
    // its stdout rather than waiting on it (or stderr) past a phase deadline.
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill("SIGKILL"); } catch {} // The child may have just exited.
    }
    void reader.cancel().catch(() => {});
  }
}

/**
 * Native discovery for one launch, run inside the short-lived Host SDK helper
 * process: it imports SDK modules and mutates process-global discovery state.
 */
export async function managedSuperkitLaunchComposition(input: ManagedSuperkitLaunchInput): Promise<ManagedSuperkitLaunchComposition> {
  return input.worker && !input.worker.nativeProfile
    ? workerLaunchComposition({ ...input, worker: input.worker }) : launchComposition(input);
}

async function workerLaunchComposition(input: ManagedSuperkitLaunchInput & {
  worker: NonNullable<ManagedSuperkitLaunchInput["worker"]>;
}): Promise<ManagedSuperkitLaunchComposition> {
  const { assertWorkerWorkspaceStartup } = await import("../worker/worker-project-startup");
  const { homedir } = await import("node:os");
  assertWorkerWorkspaceStartup(input.cwd, homedir(), input.worker.trustedWorkspaceRoot);
  const { parseNativeLaunch } = await import("./native-launch-profile");
  const parsed = await parseNativeLaunch(input.launchArgs);
  if (!parsed.noExtensions || !parsed.noLsp)
    throw new Error("Stock worker startup requires explicit extensions and disabled LSP discovery");
  const { Settings } = await import("@oh-my-pi/pi-coding-agent/config/settings");
  const settings = await Settings.loadReadOnly({ cwd: input.cwd, agentDir: parsed.launchAgentDir, configFiles: parsed.config });
  const { effectiveManagedMemory, memoryBlockReason } = await import("./managed-memory");
  const memory = await effectiveManagedMemory(settings, null);
  if (memory.status !== "enabled") throw new Error(memoryBlockReason(memory));
  const privateMemory = await workerMemoryComposition(input.worker.memory, settings, memory, input.cwd, parsed.launchAgentDir);
  // Do not enumerate ambient packages/hooks for a worker. The operator pins
  // opt-in modules as files, while managed packages retain their own resources.
  const managed = validateManagedSuperkitPackage(input.managedSuperkitPath);
  const extensionPaths = [...new Set([...input.extensionPaths, managed, ...input.worker.extensionPaths])];
  return { extensionPaths, noExtensions: true, memoryWriteDir: null, ...privateMemory };
}

async function workerMemoryComposition(request: WorkerMemoryLaunch | undefined, settings: Settings,
  memory: ManagedMemoryStatus, cwd: string, launchAgentDir?: string, profile?: NativeProfile
): Promise<Pick<ManagedSuperkitLaunchComposition, "workerMemory" | "workerMemoryDormant">> {
  if (!request) return {};
  if (memory.status !== "enabled") {
    if (request.previous) {
      const { memoryBlockReason } = await import("./managed-memory");
      throw new Error(memoryBlockReason(memory));
    }
    return {};
  }
  if (memory.backend !== "mnemopi") return request.previous ? { workerMemoryDormant: true } : {};
  const { cfgMnemopiBank, cfgMnemopiScoping } = await import("@oh-my-pi/pi-coding-agent/mnemopi/settings");
  const configured = settings.rawValue(cfgMnemopiScoping);
  if ((configured !== undefined && !cfgMnemopiScoping.accepts(configured)) || cfgMnemopiScoping.get(settings) !== "per-project") {
    if (request.previous) throw new Error("Worker memory cannot resume with a different native backend or bank scope");
    return {};
  }
  const { computeMnemopiBankScope } = await import("@oh-my-pi/pi-coding-agent/mnemopi/config");
  const { nativeMemoryProjectCwd, resolveNativeProfile, sdkNativeProfilePaths } = await import("./native-sessions");
  const { retainBank: bank } = computeMnemopiBankScope(cfgMnemopiBank.get(settings), nativeMemoryProjectCwd(cwd), "per-project");
  return { workerMemory: { bank, profile: profile ?? resolveNativeProfile(sdkNativeProfilePaths(launchAgentDir)) } };
}

async function launchComposition(input: ManagedSuperkitLaunchInput): Promise<ManagedSuperkitLaunchComposition> {
  const { parseNativeLaunch } = await import("./native-launch-profile");
  const parsed = await parseNativeLaunch(input.launchArgs);
  const { extractProfileFlags } = await import("@oh-my-pi/pi-coding-agent/cli/profile-bootstrap");
  const { getProjectDir } = await import("@oh-my-pi/pi-utils/dirs");
  const { parseArgs } = await import("@oh-my-pi/pi-coding-agent/cli/args");
  const command = parseArgs(extractProfileFlags(input.commandArgs).argv);
  if (parsed.trustedExtensions?.length) {
    throw new Error("Stock OMP --trusted-extension cannot preserve managed Superkit package resources");
  }
  const { applyStartupCwd } = await import("@oh-my-pi/pi-coding-agent/cli/startup-cwd");
  if (!input.worker) await applyStartupCwd(parsed);
  // The opted-in worker's stock process enters the project at exec. The SDK
  // helper discovers the same explicit project while staying in private state.
  const cwd = input.worker ? input.cwd : getProjectDir();
  const { Settings } = await import("@oh-my-pi/pi-coding-agent/config/settings");
  const { discoverSessionExtensionPaths } = await import("@oh-my-pi/pi-coding-agent/sdk");
  const { discoverExtensionPaths, listPackageExtensionModules } = await import("@oh-my-pi/pi-coding-agent/extensibility/extensions/loader");
  const { initializeWithSettings } = await import("@oh-my-pi/pi-coding-agent/discovery");
  const { listOmpExtensionRoots, withOmpExtensionRootScope, setInvocationConfiguredExtensions } = await import("@oh-my-pi/pi-coding-agent/discovery/omp-extension-roots");
  const { injectPluginDirRoots, preloadPluginRoots, listClaudePluginRoots } = await import("@oh-my-pi/pi-coding-agent/discovery/helpers");
  const { cfgExtensions } = await import("@oh-my-pi/pi-coding-agent/extensibility/settings");
  const { findRepoRoot } = await import("@oh-my-pi/pi-coding-agent/capability/fs");
  const { discoverCustomCommands } = await import("@oh-my-pi/pi-coding-agent/extensibility/custom-commands/loader");
  const { getAgentDir } = await import("@oh-my-pi/pi-utils");
  const { homedir } = await import("node:os");
  const { matchesNativeProfile, resolveNativeProfile, sdkNativeProfilePaths } = await import("./native-sessions");
  const nativeProfilePaths = sdkNativeProfilePaths(getAgentDir());
  const nativeProfile = resolveNativeProfile(nativeProfilePaths);
  const roots = { nativeProfile, nativeProfilePaths, nativeDotenvPaths: parsed.nativeDotenvPaths };
  if (input.expectedNativeProfile && !matchesNativeProfile(nativeProfilePaths, input.expectedNativeProfile)) {
    // The Gateway consumes the observed roots to fence this wake before it
    // offers a preparation manifest or permits native memory fallback writes.
    return { extensionPaths: [], noExtensions: true, memoryWriteDir: null, ...roots };
  }
  let memoryWriteDir: string | null = input.worker ? null : parsed.launchAgentDir;
  if (input.parentConfigPath && !input.worker) {
    // A lane inherits its head's post-dotenv environment. It cannot use that
    // environment to enlarge the write authority recorded by the head's launcher.
    const parent: { configPath?: string; memoryWriteDir?: string; nativeProfileBinding?: NativeProfileBinding } | null =
      await Bun.file(join(dirname(input.parentConfigPath), "owner.json")).json().catch(() => null);
    if (parent?.configPath !== input.parentConfigPath || parent.memoryWriteDir !== memoryWriteDir) memoryWriteDir = null;
    if (parent?.configPath === input.parentConfigPath && parent.nativeProfileBinding &&
      !matchesNativeProfile(nativeProfilePaths, parent.nativeProfileBinding.profile))
      throw new Error("Native lane discovery profile differs from its managed HEAD");
  }
  if (parsed.pluginDirs?.length) await injectPluginDirRoots(homedir(), parsed.pluginDirs, cwd);
  else await preloadPluginRoots(homedir(), cwd);
  const { effectiveManagedMemory, ensureManagedMemory, memoryBlockReason } = await import("./managed-memory");
  const settings = await Settings.loadReadOnly({ cwd, agentDir: getAgentDir(), configFiles: parsed.config })
    .catch(() => { throw new Error(memoryBlockReason({ status: "unknown" })); });
  let composition: { extensionPaths: string[]; noExtensions: boolean };
  const restore = initializeWithSettings(settings);
  try {
    const managed = validateManagedSuperkitPackage(input.managedSuperkitPath);
    const superkitRoot = async (entry: string): Promise<string | undefined> => {
      let current: string;
      try { current = await realpath(entry); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      }
      if (!(await lstat(current)).isDirectory()) current = dirname(current);
      for (;;) {
        try {
          const manifest = JSON.parse(await readFile(join(current, "package.json"), "utf8")) as PackageManifest;
          return manifest.name === "omp-superkit" ? current : undefined;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        const parent = dirname(current);
        if (parent === current) return undefined;
        current = parent;
      }
    };
    const nativeExplicit = [...new Set([...(parsed.extensions ?? []), ...(parsed.hooks ?? [])])];
    // These argv entries remain in the caller's command. Appending flags cannot
    // revoke an explicit -e/--hook, even with --no-extensions.
    const commandExplicit = [...(command.extensions ?? []), ...(command.hooks ?? [])];
    const commandModules = await listPackageExtensionModules(commandExplicit, cwd, { plugins: false });
    const commandRoots = await withOmpExtensionRootScope(commandExplicit, "explicit-only", () => listOmpExtensionRoots({
      cwd, home: homedir(), repoRoot: null, agentDir: getAgentDir(),
    }));
    for (const entry of [...commandModules, ...commandRoots]) {
      const root = await superkitRoot(entry.path);
      if (root && root !== managed) {
        throw new Error(`Stock OMP cannot exclude another Superkit copy explicitly selected by -e/--hook: ${root}; remove that original launch argument`);
      }
    }
    // --no-extensions scopes OMP packages, not the independent marketplace and
    // --plugin-dir resource providers. Their roots cannot be removed by -e.
    for (const plugin of (await listClaudePluginRoots(homedir(), cwd)).roots) {
      const root = await superkitRoot(plugin.path);
      if (root && root !== managed) {
        throw new Error(`Stock OMP cannot exclude another Superkit copy's plugin resources: ${root}; remove --plugin-dir or disable that plugin`);
      }
    }
    const mode = parsed.noExtensions ? "explicit-only" : "merge";
    const original = await withOmpExtensionRootScope(nativeExplicit, mode, () => {
      setInvocationConfiguredExtensions(cfgExtensions.get(settings), settings.extensionsSourceLevel());
      return discoverSessionExtensionPaths({
        additionalExtensionPaths: nativeExplicit, disableExtensionDiscovery: parsed.noExtensions,
      }, cwd, settings);
    });
    const roots = await listOmpExtensionRoots({
      cwd, home: homedir(), repoRoot: await findRepoRoot(cwd), agentDir: getAgentDir(),
      extensionRoots: { explicit: nativeExplicit, configured: cfgExtensions.get(settings),
        configuredLevel: settings.extensionsSourceLevel(), mode },
    });
    if (!(await Promise.all(roots.map(root => realpath(root.path)))).includes(managed)) {
      throw new Error("Native OMP launch argv does not select the managed Superkit package root; generated Host flags may be after --");
    }
    const retained = [];
    let conflict = false;
    for (const entry of original) {
      const root = await superkitRoot(entry);
      if (!root || root === managed) retained.push(entry);
      else conflict = true;
    }
    const resourceRoots: string[] = [];
    for (const root of roots) {
      const identity = await superkitRoot(root.path);
      if (!identity || identity === managed) resourceRoots.push(root.path);
      else conflict = true;
    }
    if (!conflict) {
      // Ordinary native discovery preserves every native surface, including
      // TypeScript commands, when no other Superkit copy needs exclusion.
      composition = { extensionPaths: [...new Set([...input.extensionPaths, managed])], noExtensions: !!parsed.noExtensions };
    } else {
      const commands = parsed.noExtensions ? [] : (await discoverCustomCommands({ cwd, agentDir: getAgentDir() })).paths;
      if (commands.length) {
        throw new Error(`Stock OMP --no-extensions cannot preserve TypeScript custom commands while excluding another Superkit copy: `
          + JSON.stringify(commands.map(command => command.path)));
      }
      // File paths preserve the authoritative module selection/order. Directory
      // roots preserve all sibling capabilities, not just the skill CLI surface.
      const explicit = [...retained, ...resourceRoots];
      const actualExplicit = [...(command.extensions ?? []), ...explicit, ...(command.hooks ?? [])];
      const expected = retained;
      const actual = await discoverExtensionPaths(actualExplicit, cwd, undefined, { ambient: false });
      const canonical = async (entries: string[]) => Promise.all(entries.map(entry => realpath(entry)));
      const expectedFiles = await canonical(expected);
      const actualFiles = await canonical(actual);
      if (JSON.stringify(actualFiles) !== JSON.stringify(expectedFiles)) {
        throw new Error(`Stock OMP cannot preserve this extension/resource selection with --no-extensions: `
          + `package resources would re-enable disabled modules or change hook order. `
          + `Expected modules ${JSON.stringify(expectedFiles)}; explicit CLI modules ${JSON.stringify(actualFiles)}`);
      }
      const actualRoots = await withOmpExtensionRootScope(actualExplicit, "explicit-only", () => listOmpExtensionRoots({
        cwd, home: homedir(), repoRoot: null, agentDir: getAgentDir(),
      }));
      const expectedRoots = await canonical([...new Set(resourceRoots)]);
      if (JSON.stringify(await canonical(actualRoots.map(root => root.path))) !== JSON.stringify(expectedRoots)) {
        throw new Error("Stock OMP explicit CLI resource roots differ from the selected native package roots");
      }
      for (const root of roots.filter(root => resourceRoots.includes(root.path))) {
        const actualLevel = actualRoots[expectedRoots.indexOf(await realpath(root.path))]?.level;
        if (actualLevel !== root.level) {
          throw new Error(`Stock OMP explicit -e would change ${root.level} resource scope to ${actualLevel} scope: ${root.path}`);
        }
      }
      composition = { extensionPaths: explicit, noExtensions: true };
    }
  } finally { restore(); }
  if (input.worker?.nativeProfile) {
    // Read stock settings for the admitted cwd, but keep native project dotenv
    // in the stock process. The live root must verify the actual bank and scope.
    const worker = input.worker.memory;
    const privateMemory = worker
      ? await workerMemoryComposition(worker, settings, await effectiveManagedMemory(settings, null), cwd, undefined, nativeProfile) : {};
    return { ...composition, memoryWriteDir: null, ...roots, ...privateMemory };
  }
  // Discovery can refuse an incompatible launch. Do not persist memory for it.
  const { readNativeSettings } = await import("./native-settings");
  const current = await readNativeSettings(settings).catch(() => { throw new Error(memoryBlockReason({ status: "unknown" })); });
  if (!matchesNativeProfile(sdkNativeProfilePaths(current.getAgentDir()), nativeProfile))
    throw new Error("Native profile changed during launch discovery");
  const { memory } = await ensureManagedMemory(current, memoryWriteDir);
  if (memory.status !== "enabled") throw new Error(memoryBlockReason(memory));
  // Recheck the earlier observation before handing off to journal preparation.
  if (!matchesNativeProfile(sdkNativeProfilePaths(settings.getAgentDir()), nativeProfile))
    throw new Error("Native profile changed during launch discovery");
  return { ...composition, memoryWriteDir, ...roots };
}

/** Serialized source preparation only. No Gateway, account adapter, or Host starts here. */
export async function updateManagedSuperkit(options: ManagedSuperkitOptions = {}, signal?: AbortSignal): Promise<ManagedSuperkitStatus> {
  return prepareManagedSuperkit(options, signal, "update");
}

async function prepareManagedSuperkit(options: ManagedSuperkitOptions, signal: AbortSignal | undefined,
  mode: "if-missing" | "update"): Promise<ManagedSuperkitStatus> {
  signal?.throwIfAborted();
  const manifest = readSuperkitManifest(options.manifestPath);
  const agy = manifest.repository === agyRepository;
  if (agy && manifest.releaseApi !== agyReleaseApi) throw new Error("Unexpected AGY Superkit release source");
  if (options.releaseTag !== undefined) {
    if (!releaseVersion.test(options.releaseTag) || manifest.releaseApi !== officialReleaseApi)
      throw new Error("A Superkit test release must be an exact stable tag from the official repository");
    manifest.releaseApi = new URL(`tags/${options.releaseTag}`, officialReleaseApi).href;
  }
  if (options.releaseSha256 !== undefined && !sha256.test(options.releaseSha256))
    throw new Error("Expected a SHA-256 for the selected Superkit release");
  const root = rootFor(options, manifest);
  await mkdir(dirname(root), { recursive: true });
  await initialize(root);
  const { withFileLock } = await import("@oh-my-pi/pi-utils/file-lock");
  return withFileLock(join(root, "update"), async () => {
    signal?.throwIfAborted();
    // A concurrent Gateway check may have completed while this launch waited.
    // Do not overwrite its status or make a second upstream request.
    if (mode === "if-missing" && readActive(root)) {
      activeInstallation(options);
      return managedSuperkitStatus(options);
    }
    let stage: string | undefined;
    let upstreamRevision: string | null = null;
    let upstreamReleaseTag: string | null = null;
    const checkedAt = new Date().toISOString();
    try {
      await atomicJson(join(root, "status.json"), { ...managedSuperkitStatus(options), checkedAt, updating: true, error: null });
      const git = (args: string[], cwd = root) => run(["git", "-c", "core.hooksPath=/dev/null", ...args], cwd, manifest.commandTimeoutMs,
        { signal, env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: root, USERPROFILE: root,
          GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } });
      const active = readActive(root);
      if (active && active.repository !== manifest.repository)
        throw new Error("Managed Superkit source repository changed; explicit operator reconciliation required");
      const latest = await latestRelease(manifest, root, signal);
      const release = { tag: latest.tag, sha256: latest.sha256 };
      upstreamReleaseTag = release.tag;
      if (options.releaseSha256 !== undefined && release.sha256 !== options.releaseSha256)
        throw new Error(`Superkit release ${release.tag} does not match the selected test ZIP digest`);
      const ref = `refs/tags/${release.tag}`;
      const remote = await git(["ls-remote", "--exit-code", "--", manifest.repository, ref, `${ref}^{}`]);
      const refs = new Map(remote.split("\n").map(line => {
        const [revision, name] = line.split("\t");
        return [name, revision];
      }));
      const revision = refs.get(`${ref}^{}`) ?? refs.get(ref);
      if (!revision || !hash.test(revision)) throw new Error(`Superkit upstream did not advertise Git tag ${release.tag}`);
      upstreamRevision = revision;
      let selected: ActiveRevision;
      if (active?.revision === upstreamRevision && sameRelease(active.release, release)) {
        const source = activeManagedSuperkit(options);
        if (agy) await prepareAgyProfile(agyProfile(root, active), source, manifest, signal, true);
        selected = active;
      } else {
        const provenance: ActiveRevision = { revision: upstreamRevision, repository: manifest.repository, release, preparedAt: new Date().toISOString() };
        const revisionRoot = installationDirectory(root, provenance);
        let preparedRepository: string | undefined;
        try {
          const prepared = JSON.parse(await readFile(join(revisionRoot, "provenance.json"), "utf8")) as ActiveRevision;
          if (prepared.revision !== upstreamRevision || prepared.repository !== manifest.repository ||
              !sameRelease(prepared.release, release))
            throw new Error("Existing immutable Superkit revision has different provenance");
          validatePackage(revisionRoot, provenance);
          preparedRepository = prepared.repository;
        } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
        stage = await mkdtemp(join(root, ".stage-"));
        const distribution = join(stage, "distribution");
        const packagePath = packageDirectory(preparedRepository ? revisionRoot : distribution, manifest.repository);
        // Use Git only to verify ancestry, never to supply the installed files.
        if (active && active.revision !== upstreamRevision) {
          const ancestry = join(stage, "ancestry");
          await git(["init", "--bare", ancestry]);
          await git(["fetch", "--no-tags", "--", manifest.repository, ref], ancestry);
          if (await git(["rev-parse", "FETCH_HEAD^{commit}"], ancestry) !== upstreamRevision)
            throw new Error("Superkit release tag changed during ancestry verification");
          try { await git(["merge-base", "--is-ancestor", active.revision, upstreamRevision], ancestry); }
          catch { throw new Error("Superkit upstream update is not a provable fast-forward; explicit operator reconciliation required"); }
        }
        if (!preparedRepository) {
          await mkdir(dirname(packagePath), { recursive: true, mode: 0o700 });
          const unpacked = await unpackRelease(latest, stage, manifest, signal);
          await rename(unpacked.packagePath, packagePath);
          const { pkg } = unpacked;
          validatePackage(distribution, provenance);
          if (!agy && (Object.keys(pkg.dependencies ?? {}).length || Object.keys(pkg.optionalDependencies ?? {}).length)) {
            await run([process.execPath, "install", "--production", "--ignore-scripts", "--frozen-lockfile"], packagePath, manifest.commandTimeoutMs, { signal });
          }
          await checkLinks(packagePath);
        }
        await probe(packagePath, stage, manifest, signal);
        if (agy) await prepareAgyProfile(agyProfile(root, provenance), packagePath, manifest, signal, true);
        if (!preparedRepository) {
          await writeFile(join(distribution, "provenance.json"), JSON.stringify(provenance, null, 2) + "\n", { mode: 0o444 });
          await immutableTree(agy ? join(distribution, "workspace") : packagePath);
          await mkdir(dirname(revisionRoot), { recursive: true, mode: 0o700 });
          await rename(distribution, revisionRoot);
        }
        selected = { ...provenance, repository: preparedRepository ?? provenance.repository };
      }
      // Finish fallible staging cleanup/status publication before committing the
      // active pointer, so a failed preparation never reports a rollback after
      // it has already activated a new revision.
      if (stage) { await rm(stage, { recursive: true, force: true }); stage = undefined; }
      const selection = selectedPackage(root, selected);
      if (selection.error !== null) throw new Error(selection.error);
      await atomicJson(join(root, "status.json"), { upstreamRevision, upstreamReleaseTag, checkedAt, updating: false, error: null });
      const result: ManagedSuperkitStatus = { revision: selected.revision, releaseTag: selected.release?.tag ?? null,
        ...selection, upstreamRevision, upstreamReleaseTag, checkedAt, updating: false };
      // The only activation write. Old immutable directories are never pruned:
      // running Hosts and their native children may still import from them.
      signal?.throwIfAborted();
      if (selected !== active) await atomicJson(join(root, "active.json"), selected);
      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : "Managed Superkit update failed";
      await atomicJson(join(root, "status.json"), { upstreamRevision, upstreamReleaseTag, checkedAt, updating: false, error: message });
      throw new Error(`Managed Superkit update failed; previous active revision retained: ${message}`, { cause: error });
    } finally {
      // Never delete an immutable revision or any path outside this invocation's
      // exclusively-created staging directory.
      if (stage) await rm(stage, { recursive: true, force: true });
    }
  }, { signal, retries: Math.ceil(manifest.commandTimeoutMs * 4 / 25) + 1, retryDelayMs: 25 });
}
