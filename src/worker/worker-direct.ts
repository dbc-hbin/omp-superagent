import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fsyncSync, linkSync, openSync, realpathSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { basename, delimiter, dirname, join } from "node:path";
import { stagePrivateFile } from "../config/credentials";
import { privateWorkerDirectory } from "./worker-checkout";
import { readWorkerFile, withWorkerWriteLock, workerDirectory } from "./worker-registration";
import { parseWorkerPolicy, WorkerRefusal } from "./worker-request";
import type { WorkerPolicy } from "./worker-wire";

/** Direct workers keep their private ledger, sockets and journals beside restricted enrollments. */
const directDirectory = "direct";
const policyFile = "policy.json";
export const DEFAULT_DIRECT_CAPACITY = 4;
const MAX_STAGED_BYTES = 20 * 1024 * 1024;

export function directWorkerPaths(home: string) {
  const root = join(realpathSync(home), ".omp-sa-worker");
  const stateDir = join(root, directDirectory);
  return { root, stateDir, path: join(stateDir, policyFile) };
}

/** Find stock OMP the way an interactive shell on this machine usually does. */
export function resolveDirectOmp(home: string, source: NodeJS.ProcessEnv = process.env): string | undefined {
  const PATH = [source.PATH ?? "", join(home, ".local", "bin"), join(home, ".bun", "bin"), "/opt/homebrew/bin", "/usr/local/bin"]
    .filter(Boolean).join(delimiter);
  return Bun.which("omp", { PATH }) ?? undefined;
}

/** The SSH login shell may be non-interactive; add the OMP and Bun directories a local launch would see. */
export function directWorkerEnvironment(policy: WorkerPolicy, source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(source)) if (value !== undefined) env[name] = value;
  const dirs = [dirname(policy.command[0] ?? "/"), dirname(realpathSync(process.execPath)), ...(source.PATH ?? "").split(delimiter)];
  env.PATH = [...new Set(dirs.filter(Boolean))].join(delimiter);
  return env;
}

function readPolicy(path: string, stateDir: string): WorkerPolicy | undefined {
  const bytes = readWorkerFile(path);
  if (bytes === undefined) return;
  const policy = parseWorkerPolicy(JSON.parse(bytes.toString("utf8")));
  if (!policy.direct || policy.stateDir !== stateDir) throw new WorkerRefusal("Invalid direct worker policy");
  return policy;
}

export function readDirectWorkerPolicy(home: string): WorkerPolicy | undefined {
  const { root, stateDir, path } = directWorkerPaths(home);
  if (!privateWorkerDirectory(root) || !privateWorkerDirectory(stateDir)) return;
  return readPolicy(path, stateDir);
}

/** Create or update the direct policy. No SSH authorization is changed: access is the account's ordinary login. */
export async function initDirectWorker(home: string, options: { readonly executable: string; readonly capacity?: number }): Promise<WorkerPolicy> {
  const { root, stateDir, path } = directWorkerPaths(home);
  if (Buffer.byteLength(join(stateDir, "run", `lane-${"0".repeat(24)}.sock.exit.json`)) > 120
    || Buffer.byteLength(join(stateDir, "run", `lane-${"0".repeat(24)}.sock`)) > 100)
    throw new WorkerRefusal("Target account home cannot be used for worker Unix sockets");
  workerDirectory(root, 0o700, true);
  return await withWorkerWriteLock(join(root, "direct-init.lock"), () => {
    workerDirectory(stateDir, 0o700, true);
    const previous = readPolicy(path, stateDir);
    const policy: WorkerPolicy = {
      workerId: previous?.workerId ?? `worker-${randomUUID()}`, stateDir, repos: [],
      capacity: options.capacity ?? previous?.capacity ?? DEFAULT_DIRECT_CAPACITY, command: [options.executable], direct: true,
    };
    if (previous && Bun.deepEquals(previous, policy)) return previous;
    const temporary = stagePrivateFile(path, `${JSON.stringify(parseWorkerPolicy(policy), null, 2)}\n`);
    try {
      if (previous) renameSync(temporary, path);
      else linkSync(temporary, path);
    } finally {
      try { unlinkSync(temporary); }
      catch (error) { if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error; }
    }
    return policy;
  });
}

function stagedName(name: string): string {
  const cleaned = basename(name).replace(/[^\p{L}\p{N}._ -]/gu, "_").replace(/^[.\s]+/, "").slice(0, 128).trim();
  return cleaned || "attachment";
}

/** Store one attachment for a lane like the head's own spool: private, verified, never overwritten. */
export async function stageDirectAttachment(policy: WorkerPolicy, request: {
  readonly laneId: string; readonly name: string; readonly size: number; readonly sha256: string;
}, input: ReadableStream<Uint8Array>): Promise<string> {
  if (!/^lane-[A-Za-z0-9_-]{1,48}$/.test(request.laneId) || !/^[0-9a-f]{64}$/.test(request.sha256)
    || !Number.isSafeInteger(request.size) || request.size < 0 || request.size > MAX_STAGED_BYTES)
    throw new WorkerRefusal("Invalid attachment staging request");
  const attachments = join(policy.stateDir, "attachments");
  const laneDir = join(attachments, request.laneId);
  const batch = join(laneDir, randomUUID());
  for (const dir of [attachments, laneDir, batch]) privateWorkerDirectory(dir, true);
  const path = join(batch, stagedName(request.name));
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  const hash = createHash("sha256");
  let size = 0;
  try {
    for await (const chunk of input) {
      size += chunk.byteLength;
      if (size > request.size) throw new WorkerRefusal("Attachment is larger than declared");
      hash.update(chunk);
      for (let offset = 0; offset < chunk.byteLength;) offset += writeSync(fd, chunk, offset);
    }
    fsyncSync(fd);
  } catch (error) {
    closeSync(fd);
    unlinkSync(path);
    throw error;
  }
  closeSync(fd);
  if (size !== request.size || hash.digest("hex") !== request.sha256) {
    unlinkSync(path);
    throw new WorkerRefusal("Attachment bytes do not match the head's receipt");
  }
  return path;
}
