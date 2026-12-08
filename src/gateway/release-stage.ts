import { constants } from "node:fs";
import { access, chmod, lstat, mkdir, mkdtemp, open, readFile, readdir, readlink, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, sep } from "node:path";
import { promisify } from "node:util";
import { gunzip } from "node:zlib";

export interface ReleaseTarget {
  readonly version: string;
  readonly sha256: string;
}

const packageName = "omp-superagent";
const assetHosts = new Set(["release-assets.githubusercontent.com", "objects.githubusercontent.com", "github-releases.githubusercontent.com"]);
const maxArchiveBytes = 96 * 1024 * 1024;
const maxUnpackedBytes = 384 * 1024 * 1024;
const registry = "https://registry.npmjs.org/";
const decompress = promisify(gunzip);
const workerMemoryBundle = ".upstream/worker-memory-sdk.mjs";
// Bun.semver.satisfies ignores unrecognized tokens; validate npm range syntax
// first so an invalid constraint cannot be mistaken for an unconstrained one.
const versionPart = String.raw`(?:0|[1-9][0-9]{0,9}|[xX*])`;
const versionLabel = String.raw`[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*`;
const rangeVersion = String.raw`v?${versionPart}(?:\.${versionPart}(?:\.${versionPart}(?:-${versionLabel})?(?:\+${versionLabel})?)?)?`;
const comparator = String.raw`(?:(?:<=|>=|~>|[<>=^~])[ \t]*)?${rangeVersion}`;
const bunRangeClause = new RegExp(String.raw`^(?:${rangeVersion}[ \t]+-[ \t]+${rangeVersion}|${comparator}(?:[ \t]+${comparator})*)$`);

interface RuntimeDependencies {
  dependencies: Record<string, string>;
  optionalDependencies: Record<string, string>;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseReleaseTarget(value: unknown): ReleaseTarget {
  if (!record(value) || Object.keys(value).length !== 2 || !Object.hasOwn(value, "version") || !Object.hasOwn(value, "sha256"))
    throw new Error("Invalid release target");
  const { version, sha256 } = value;
  const canonical = /^(?:0|[1-9][0-9]{0,9})\.(?:0|[1-9][0-9]{0,9})\.(?:0|[1-9][0-9]{0,9})/;
  if (typeof version !== "string" || canonical.exec(version)?.[0] !== version || version.split(".").some(n => Number(n) > 0xffffffff) ||
      typeof sha256 !== "string" || sha256.length !== 64 || !/^[0-9a-f]{64}$/.test(sha256))
    throw new Error("Invalid release target version or SHA-256");
  return { version, sha256 };
}

function releaseDirectory(stateDir: string, target: ReleaseTarget): string {
  return join(stateDir, "releases", `${target.version}-${target.sha256}`);
}

export function releaseRoot(stateDir: string, target: ReleaseTarget): string {
  return join(releaseDirectory(stateDir, parseReleaseTarget(target)), "node_modules", packageName);
}

async function download(target: ReleaseTarget, deadline: AbortSignal): Promise<Buffer> {
  let url = new URL(`https://github.com/dbc-hbin/omp-superagent/releases/download/v${target.version}/${packageName}-${target.version}.tgz`);
  const signal = AbortSignal.any([deadline, AbortSignal.timeout(45_000)]);
  for (let redirects = 0; ; redirects++) {
    const response = await fetch(url, { redirect: "manual", signal, headers: { "accept-encoding": "identity" } });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      await response.body?.cancel();
      const location = response.headers.get("location");
      if (!location || redirects >= 3) throw new Error("Invalid GitHub release redirect");
      url = new URL(location, url);
      if (url.protocol !== "https:" || url.port || url.username || url.password || !assetHosts.has(url.hostname))
        throw new Error("GitHub release redirected outside its HTTPS asset hosts");
      continue;
    }
    const length = response.headers.get("content-length");
    const encoding = response.headers.get("content-encoding");
    if (response.status !== 200 || !response.body || (encoding && encoding.toLowerCase() !== "identity") ||
        (length !== null && (!/^\d+$/.test(length) || Number(length) > maxArchiveBytes))) {
      await response.body?.cancel();
      throw new Error("GitHub release did not return a bounded archive");
    }
    const digest = new Bun.CryptoHasher("sha256");
    const chunks: Uint8Array[] = [];
    const reader = response.body.getReader();
    let bytes = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > maxArchiveBytes) throw new Error("GitHub release exceeds the archive size limit");
        digest.update(value);
        chunks.push(value);
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
    if (length !== null && Number(length) !== bytes) throw new Error("GitHub release archive length mismatch");
    if (digest.digest("hex") !== target.sha256) throw new Error("GitHub release archive SHA-256 mismatch");
    return Buffer.concat(chunks, bytes);
  }
}

function octal(field: Buffer): number {
  const value = field.toString("latin1").replace(/[\0 ]+$/, "").trimStart();
  if (!/^[0-7]+$/.test(value)) throw new Error("Invalid release tar numeric field");
  return Number.parseInt(value, 8);
}

function paxPath(body: Buffer, text: TextDecoder): string {
  // Restricted PAX from Bun needs only an effective path and, under a non-UTF-8
  // locale, its BINARY charset label. The path bytes must still be valid UTF-8.
  if (body.length > 16 * 1024) throw new Error("Oversized release PAX metadata");
  let path: string | undefined;
  let binary = false;
  for (let offset = 0; offset < body.length;) {
    const space = body.indexOf(32, offset);
    if (space <= offset || space - offset > 5) throw new Error("Invalid release PAX record length");
    const digits = body.toString("latin1", offset, space);
    if (!/^[1-9][0-9]*$/.test(digits)) throw new Error("Invalid release PAX record length");
    const end = offset + Number(digits);
    if (end <= space + 1 || end > body.length || body[end - 1] !== 10)
      throw new Error("Invalid release PAX record length");
    const record = text.decode(body.subarray(space + 1, end - 1));
    if (path === undefined && record.startsWith("path=")) path = record.slice(5);
    else if (path === undefined && !binary && record === "hdrcharset=BINARY") binary = true;
    else throw new Error("Unsupported release PAX metadata");
    offset = end;
  }
  if (!path) throw new Error("Missing release PAX path");
  return path;
}

async function unpack(archive: Buffer, root: string, signal: AbortSignal): Promise<void> {
  // Read USTAR files and directories and the restricted PAX paths generated
  // by `bun pm pack`. Never interpret links, device nodes, or other overrides.
  const tar = await decompress(archive, { maxOutputLength: maxUnpackedBytes });
  const seen = new Set<string>();
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const name = (header: Buffer, start: number, size: number) => {
    const field = header.subarray(start, start + size);
    const end = field.indexOf(0);
    return text.decode(end < 0 ? field : field.subarray(0, end));
  };
  let extendedPath: string | undefined;
  for (let offset = 0; offset + 512 <= tar.length;) {
    signal.throwIfAborted();
    const header = tar.subarray(offset, offset + 512);
    if (header.every(byte => byte === 0)) {
      if (extendedPath !== undefined) throw new Error("Release PAX path has no following entry");
      if (offset + 1024 <= tar.length && tar.subarray(offset + 512).every(byte => byte === 0)) return;
      break;
    }
    const directory = header[156] === 53; // '5'
    const extension = header[156] === 120; // 'x': local PAX metadata
    if (header.toString("latin1", 257, 263) !== "ustar\0" ||
        (!extension && !directory && header[156] !== 48 && header[156] !== 0))
      throw new Error("Unsupported release tar entry");
    let checksum = 0;
    for (let i = 0; i < 512; i++) checksum += i >= 148 && i < 156 ? 32 : header[i];
    if (checksum !== octal(header.subarray(148, 156))) throw new Error("Invalid release tar checksum");
    const size = octal(header.subarray(124, 136));
    const mode = octal(header.subarray(100, 108));
    const start = offset + 512;
    offset = start + Math.ceil(size / 512) * 512;
    if (offset > tar.length || (directory && size !== 0)) throw new Error("Invalid release tar entry size");
    if (extension) {
      if (extendedPath !== undefined) throw new Error("Unexpected consecutive release PAX headers");
      extendedPath = paxPath(tar.subarray(start, start + size), text);
      continue;
    }
    const prefix = extendedPath === undefined ? name(header, 345, 155) : "";
    const pathname = extendedPath ?? ((prefix ? `${prefix}/` : "") + name(header, 0, 100));
    extendedPath = undefined;
    const path = (directory ? pathname.replace(/\/$/, "") : pathname).split("/");
    if (path.shift() !== "package" || (!path.length && !directory) || path.length > 32 ||
        path.some(part => !part || part === "." || part === ".." || /[\\\p{Cc}]/u.test(part)) || path[0] === "node_modules")
      throw new Error("Invalid release tar path");
    const relative = path.join("/");
    if (seen.size >= 32_768 || seen.has(relative)) throw new Error("Duplicate or excessive release tar entries");
    seen.add(relative);
    const destination = join(root, relative);
    await mkdir(directory ? destination : dirname(destination), { recursive: true, mode: 0o700 });
    if (!directory) await writeFile(destination, tar.subarray(start, start + size), { flag: "wx", mode: mode & 0o111 ? 0o700 : 0o600 });
  }
  throw new Error("Incomplete release tar archive");
}

function registryDependencies(value: unknown): Record<string, string> {
  if (value === undefined) return {};
  if (!record(value)) throw new Error("Invalid release dependency manifest");
  const entries = Object.entries(value);
  for (const [name, spec] of entries) {
    const validName = /^(?:@[a-z0-9][a-z0-9_.-]*\/)?[a-z0-9][a-z0-9_.-]*$/.exec(name)?.[0] === name;
    if (!validName || name === packageName || typeof spec !== "string" || spec.length > 256 ||
        !/^[0-9xXv^~<>=*][0-9a-zA-Z.*+~^<>= |\-]*$/.test(spec) || spec.includes("\n"))
      throw new Error("Release must use registry version specs for runtime dependencies");
  }
  return Object.fromEntries(entries) as Record<string, string>;
}

async function regularFile(root: string, relative: string) {
  const path = join(root, relative);
  const info = await lstat(path);
  if (!info.isFile() || info.nlink !== 1 || await realpath(path) !== path)
    throw new Error(`Invalid staged release file: ${relative}`);
  return { path, info };
}

async function readPackage(root: string, target: ReleaseTarget): Promise<RuntimeDependencies> {
  const file = await regularFile(root, "package.json");
  if (file.info.size > 1024 * 1024) throw new Error("Release package manifest exceeds the size limit");
  const manifest: unknown = JSON.parse(await readFile(file.path, "utf8"));
  if (!record(manifest) || manifest.name !== packageName || manifest.version !== target.version)
    throw new Error("Release archive package name or version mismatch");
  const bunRange = record(manifest.engines) ? manifest.engines.bun : undefined;
  if (typeof bunRange !== "string" || bunRange.length > 256 ||
      !bunRange.split("||").every(clause => bunRangeClause.test(clause.trim())))
    throw new Error("Release package must declare a valid engines.bun version range");
  if (!Bun.semver.satisfies(Bun.version, bunRange))
    throw new Error(`Release requires Bun ${JSON.stringify(bunRange)}; the current runtime is Bun ${Bun.version}`);
  return { dependencies: registryDependencies(manifest.dependencies), optionalDependencies: registryDependencies(manifest.optionalDependencies) };
}

async function verifyPayload(root: string): Promise<void> {
  const os = process.platform;
  const arch = process.arch;
  if ((os !== "darwin" && os !== "linux") || (arch !== "arm64" && arch !== "x64"))
    throw new Error("Unsupported release platform");
  await regularFile(root, "src/cli.ts");
  const platform = `${os}-${arch}`;
  for (const [relative, executable] of [
    [`gateway/bin/omp-gateway-${platform}`, true],
    [`host-owner/bin/omp-host-owner-${platform}`, true],
    [`host-owner/bin/omp-head-core-${platform}.${os === "darwin" ? "dylib" : "so"}`, false],
  ] as const) {
    const { path } = await regularFile(root, relative);
    if (executable) await access(path, constants.X_OK);
    const header = Buffer.alloc(20);
    await using file = await open(path, "r");
    const { bytesRead } = await file.read(header, 0, header.length, 0);
    const kind = os === "darwin" ? header.readUInt32LE(12) : header.readUInt16LE(16);
    const valid = os === "darwin"
      ? header.readUInt32LE(0) === 0xfeedfacf && header.readUInt32LE(4) === (arch === "arm64" ? 0x0100000c : 0x01000007) && kind === (executable ? 2 : 6)
      : header.readUInt32LE(0) === 0x464c457f && header[4] === 2 && header[5] === 1 &&
        header.readUInt16LE(18) === (arch === "arm64" ? 183 : 62) && (kind === 3 || (executable && kind === 2));
    if (bytesRead !== header.length || !valid) throw new Error(`Invalid native release payload for ${platform}: ${relative}`);
  }
}

async function installDependencies(stage: string, runtime: RuntimeDependencies, signal: AbortSignal): Promise<void> {
  if (!Object.keys(runtime.dependencies).length && !Object.keys(runtime.optionalDependencies).length) return;
  // Do not run Bun from the unpacked package. A synthetic install root excludes
  // its scripts, lockfiles, workspace/config settings, and development deps.
  const installer = await mkdtemp(join(stage, ".install-"));
  const config = join(installer, "bunfig.toml");
  await writeFile(config, "", { mode: 0o600 });
  await writeFile(join(installer, "package.json"), JSON.stringify(runtime), { mode: 0o600 });
  const child = Bun.spawn([process.execPath, "install", "--production", "--ignore-scripts", "--no-save", "--no-env-file",
    "--backend=copyfile", "--linker=hoisted", `--registry=${registry}`, `--config=${config}`, `--cache-dir=${join(installer, "cache")}`], {
    cwd: installer,
    env: isolatedEnvironment(installer),
    stdin: "ignore", stdout: "ignore", stderr: "ignore", timeout: 90_000, signal, killSignal: "SIGKILL",
  });
  if (await child.exited !== 0) throw new Error("Isolated release dependency installation failed");
  for (const entry of await readdir(join(installer, "node_modules")))
    await rename(join(installer, "node_modules", entry), join(stage, "node_modules", entry));
  await rm(installer, { recursive: true, force: true });
}

function isolatedEnvironment(directory: string) {
  return { HOME: directory, USERPROFILE: directory, XDG_CONFIG_HOME: directory, XDG_CACHE_HOME: directory,
    TMPDIR: directory, PATH: directory, npm_config_userconfig: "/dev/null", npm_config_globalconfig: "/dev/null" };
}

async function prepareWorkerMemory(root: string, stage: string, signal: AbortSignal): Promise<void> {
  // Run only Superagent's fixed bundle generator from the already verified
  // archive. Package-manager lifecycle scripts (including Superkit install)
  // remain disabled, and the generator receives no service credentials.
  const { path } = await regularFile(root, "scripts/prepare-worker-memory.ts");
  const home = await mkdtemp(join(stage, ".bundle-"));
  try {
    const child = Bun.spawn([process.execPath, "--no-env-file", "--no-install", path], {
      cwd: home, env: isolatedEnvironment(home), stdin: "ignore", stdout: "ignore", stderr: "ignore",
      timeout: 10_000, signal, killSignal: "SIGKILL",
    });
    if (await child.exited !== 0) throw new Error("Isolated worker-memory bundle preparation failed");
    await regularFile(root, workerMemoryBundle);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

async function checkDependencies(modules: string, runtime: RuntimeDependencies): Promise<void> {
  for (const [name, spec] of Object.entries(runtime.dependencies)) {
    const file = await regularFile(modules, `${name}/package.json`);
    const manifest: unknown = JSON.parse(await readFile(file.path, "utf8"));
    if (!record(manifest) || manifest.name !== name || typeof manifest.version !== "string" || !Bun.semver.satisfies(manifest.version, spec))
      throw new Error(`Missing or incompatible staged runtime dependency: ${name}`);
  }
  if (Object.hasOwn(runtime.dependencies, "@oh-my-pi/pi-natives")) {
    const platform = `${process.platform}-${process.arch}`;
    await regularFile(modules, `@oh-my-pi/pi-natives-${platform}/pi_natives.${platform}.node`);
  }
}

async function immutableTree(root: string, signal: AbortSignal, path = root): Promise<void> {
  for (const entry of await readdir(path, { withFileTypes: true })) {
    signal.throwIfAborted();
    const child = join(path, entry.name);
    if (entry.isDirectory()) await immutableTree(root, signal, child);
    else if (entry.isSymbolicLink()) {
      const target = await readlink(child);
      if (isAbsolute(target) || !(await realpath(child)).startsWith(root + sep))
        throw new Error("Staged dependency symlink leaves its release");
    } else {
      const info = await lstat(child);
      if (!info.isFile() || info.nlink !== 1) throw new Error("Staged release contains a non-private file");
      await chmod(child, 0o400 | (info.mode & 0o100));
    }
  }
  await chmod(path, 0o500);
}

async function cleanup(path: string): Promise<void> {
  const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (info?.isDirectory()) {
    // A failure can occur after sealing any subset of the temporary tree.
    await chmod(path, 0o700);
    for (const entry of await readdir(path, { withFileTypes: true }))
      if (entry.isDirectory()) await cleanup(join(path, entry.name));
    await rm(path, { recursive: true, force: true });
  }
}

async function requirePrivate(path: string, sealed = false): Promise<void> {
  const info = await lstat(path);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o777) !== (sealed ? 0o500 : 0o700))
    throw new Error("Release staging directory is not a private owned directory");
}

const receiptName = "release.json";

async function canonicalState(stateDir: string): Promise<string> {
  if (!isAbsolute(stateDir)) throw new Error("Release staging needs an absolute private state directory");
  await requirePrivate(stateDir);
  return realpath(stateDir);
}

async function verifyPublished(published: string, target: ReleaseTarget): Promise<boolean> {
  try { await lstat(published); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
  await requirePrivate(published, true);
  const receipt = `${JSON.stringify(target)}\n`;
  const stamp = await regularFile(published, receiptName);
  if ((stamp.info.mode & 0o777) !== 0o400 || stamp.info.size !== Buffer.byteLength(receipt) || await readFile(stamp.path, "utf8") !== receipt)
    throw new Error("Staged release does not have matching provenance");
  const modules = join(published, "node_modules");
  const root = join(modules, packageName);
  await requirePrivate(modules, true);
  await requirePrivate(root, true);
  const runtime = await readPackage(root, target);
  await verifyPayload(root);
  await regularFile(root, workerMemoryBundle);
  await checkDependencies(modules, runtime);
  return true;
}

/** Check a previously published release and return its verified physical root. */
export async function installedReleaseRoot(stateDir: string, input: ReleaseTarget): Promise<string> {
  const target = parseReleaseTarget(input);
  const canonical = await canonicalState(stateDir);
  await requirePrivate(join(canonical, "releases"));
  if (!await verifyPublished(releaseDirectory(canonical, target), target)) throw new Error("Requested release is not staged");
  return releaseRoot(canonical, target);
}

export async function stageRelease(stateDir: string, input: ReleaseTarget): Promise<string> {
  const target = parseReleaseTarget(input);
  const signal = AbortSignal.timeout(145_000);
  const canonical = await canonicalState(stateDir);
  const releases = join(canonical, "releases");
  await mkdir(releases, { recursive: true, mode: 0o700 });
  await requirePrivate(releases);
  const published = releaseDirectory(canonical, target);
  const result = releaseRoot(stateDir, target);
  if (await verifyPublished(published, target)) return result;

  const stage = await mkdtemp(join(releases, ".stage-"));
  try {
    const modules = join(stage, "node_modules");
    const root = join(modules, packageName);
    await mkdir(root, { recursive: true, mode: 0o700 });
    await unpack(await download(target, signal), root, signal);
    const runtime = await readPackage(root, target);
    await verifyPayload(root);
    await installDependencies(stage, runtime, signal);
    await checkDependencies(modules, runtime);
    await prepareWorkerMemory(root, stage, signal);
    await writeFile(join(stage, receiptName), `${JSON.stringify(target)}\n`, { mode: 0o600, flag: "wx" });
    await immutableTree(stage, signal);
    signal.throwIfAborted();
    if (await verifyPublished(published, target)) return result;
    try { await rename(stage, published); }
    catch (error) {
      if (!await verifyPublished(published, target)) throw error;
    }
    return result;
  } finally {
    await cleanup(stage);
  }
}
