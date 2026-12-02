import { randomUUID } from "node:crypto";
import { linkSync, realpathSync, renameSync, unlinkSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { stagePrivateFile } from "../config/credentials";
import { privateWorkerDirectory } from "./worker-checkout";
import { readWorkerFile, withWorkerWriteLock, workerDirectory } from "./worker-registration";
import { parseWorkerPolicy, WorkerRefusal } from "./worker-request";
import type { WorkerPolicy } from "./worker-wire";

/** Direct workers keep their private ledger, sockets and journals beside restricted enrollments. */
const directDirectory = "direct";
const policyFile = "policy.json";
export const DEFAULT_DIRECT_CAPACITY = 4;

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
