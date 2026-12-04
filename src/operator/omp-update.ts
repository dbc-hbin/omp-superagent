import { lstatSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtempDisposable, readlink, rename, symlink } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { tryAcquireFileLock } from "@oh-my-pi/pi-utils/file-lock";
import { inspectInstalledOmp } from "../omp/installed-omp";

const repository = "https://github.com/can1357/oh-my-pi";
const latest = "https://api.github.com/repos/can1357/oh-my-pi/releases/latest";
const stable = /^v((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))$/;
const managedLink = /^versions\/(.*)\/omp$/;
const maxSize = 512 * 1024 * 1024;
type FetchRelease = (url: string, options: RequestInit) => Promise<Response>;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

async function privateDirectory(path: string): Promise<void> {
  try { await mkdir(path, { mode: 0o700 }); }
  catch (error) { if (!record(error) || error.code !== "EEXIST") throw error; }
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0)
    throw new Error(`OMP update directory must be private, owned, and not a symlink: ${path}`);
}

async function releaseAsset(asset: string, get: FetchRelease) {
  const response = await get(latest, { signal: AbortSignal.timeout(20_000) });
  if (!response.ok) throw new Error(`OMP release metadata request failed: HTTP ${response.status}`);
  const data: unknown = await response.json();
  const tag = record(data) ? data.tag_name : undefined;
  const version = typeof tag === "string" ? stable.exec(tag)?.[1] : undefined;
  if (!version || !record(data) || data.draft !== false || data.prerelease !== false || !Array.isArray(data.assets))
    throw new Error("GitHub did not advertise an official stable OMP release");
  const assets: unknown[] = data.assets;
  const matches = assets.filter(row => record(row) && row.name === asset);
  const [file] = matches;
  const url = `${repository}/releases/download/${tag}/${asset}`;
  if (matches.length !== 1 || !record(file) || file.browser_download_url !== url ||
      typeof file.size !== "number" || !Number.isSafeInteger(file.size) || file.size < 1 || file.size > maxSize)
    throw new Error(`Invalid official OMP release asset: ${asset}`);
  const sha256 = typeof file.digest === "string" ? /^sha256:([a-f0-9]{64})$/.exec(file.digest)?.[1] : undefined;
  if (!sha256) throw new Error(`Official OMP release asset lacks a SHA-256 digest: ${asset}`);
  return { version, url, sha256, size: file.size };
}

async function verifyBinary(path: string, release: Awaited<ReturnType<typeof releaseAsset>>): Promise<void> {
  const stat = await lstat(path);
  if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.size !== release.size)
    throw new Error("OMP asset is not an owned regular file of the advertised size");
  const hash = new Bun.CryptoHasher("sha256");
  for await (const bytes of Bun.file(path).stream()) hash.update(bytes);
  if (hash.digest("hex") !== release.sha256) throw new Error("OMP asset SHA-256 mismatch");
}

async function publishRelease(directory: string, active: string, asset: string, get: FetchRelease) {
  const current = lstatSync(active, { throwIfNoEntry: false });
  let previous: string | undefined;
  if (current) {
    const target = current.isSymbolicLink() ? managedLink.exec(await readlink(active))?.[1] : undefined;
    previous = target === undefined ? undefined : stable.exec(`v${target}`)?.[1];
    if (!previous) throw new Error(`Refusing to replace a launcher not managed by omp-update: ${active}`);
  }
  const candidate = await releaseAsset(asset, get);
  const { version, sha256 } = candidate;
  if (previous !== undefined && Bun.semver.order(version, previous) < 0)
    throw new Error(`Refusing OMP downgrade from ${previous} to ${version}`);

  const versions = join(directory, "versions");
  const installed = join(versions, version);
  await privateDirectory(versions);
  const saved = lstatSync(installed, { throwIfNoEntry: false });
  if (saved) await privateDirectory(installed);
  const binary = join(installed, "omp");
  if (previous === version) {
    await verifyBinary(binary, candidate);
    return { status: "current", version, executable: active, sha256 } as const;
  }

  await using stage = await mkdtempDisposable(join(directory, ".stage-"));
  const staged = join(stage.path, "version");
  const path = saved ? binary : join(staged, "omp");
  if (!saved) {
    await mkdir(staged, { mode: 0o700 });
    const response = await get(candidate.url, { signal: AbortSignal.timeout(180_000) });
    if (!response.ok || !response.body) throw new Error(`OMP asset request failed: HTTP ${response.status}`);
    let remaining = candidate.size;
    const bounded = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(bytes, writer) {
        remaining -= bytes.byteLength;
        if (remaining < 0) throw new Error("OMP download exceeded its advertised size");
        writer.enqueue(bytes);
      },
    }));
    await Bun.write(path, new Response(bounded));
  }
  await verifyBinary(path, candidate);
  if (!saved) await chmod(path, 0o500);
  const inspected = await inspectInstalledOmp([path], [], {
    HOME: stage.path, USERPROFILE: stage.path, PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
  }, stage.path);
  if (inspected.version !== version) throw new Error(`OMP asset did not report version ${version}`);
  if (!saved) await rename(staged, installed);
  const next = join(stage.path, "omp");
  await symlink(`versions/${version}/omp`, next);
  await rename(next, active);
  return { status: "selected", version, executable: active, sha256 } as const;
}

export async function updateOmp(directory: string, get: FetchRelease = fetch) {
  if (!isAbsolute(directory)) throw new Error("OMP update requires an absolute directory");
  if ((process.platform !== "darwin" && process.platform !== "linux") ||
      (process.arch !== "arm64" && process.arch !== "x64"))
    throw new Error(`No supported standalone OMP update for ${process.platform}-${process.arch}`);
  const root = resolve(directory);
  await privateDirectory(root);
  const active = join(root, "omp");
  // Releases stage separately. Serialize selection so an overlapping run with
  // older GitHub metadata cannot replace a newer active binary.
  const lease = tryAcquireFileLock(active);
  if (!lease) throw new Error("Another OMP update is in progress");
  try { return await publishRelease(root, active, `omp-${process.platform}-${process.arch}`, get); }
  finally { lease.release(); }
}
