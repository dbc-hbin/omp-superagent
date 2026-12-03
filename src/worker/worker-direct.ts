import { randomUUID } from "node:crypto";
import { linkSync, realpathSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { stagePrivateFile } from "../config/credentials";
import { privateWorkerDirectory } from "./worker-checkout";
import { probeEnrolledWorkerExecutable, targetRepositories } from "./worker-enrollment";
import { readWorkerFile, withWorkerWriteLock, workerDirectory, WorkerRegistrationError } from "./worker-registration";
import { parseWorkerPolicy, WorkerRefusal } from "./worker-request";
import { trustedWorkerPath, workerInstallRoot } from "./worker-trust";
import type { WorkerPolicy } from "./worker-wire";

/** Direct workers keep their private ledger, sockets and journals beside restricted enrollments. */
const directDirectory = "direct";
const policyFile = "policy.json";

export function directWorkerPaths(home: string) {
  const root = join(realpathSync(home), ".omp-sa-worker");
  const stateDir = join(root, directDirectory);
  return { root, stateDir, path: join(stateDir, policyFile) };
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

/** Enroll a direct policy without changing the account's SSH authorization. */
export async function initDirectWorker(home: string, options: {
  readonly executable: string; readonly repositories: readonly string[]; readonly capacity?: number;
  readonly pathPlacement?: true;
  readonly nativeProfile?: true;
  readonly checkExecutable?: Parameters<typeof probeEnrolledWorkerExecutable>[3];
}): Promise<WorkerPolicy> {
  const { root, stateDir, path } = directWorkerPaths(home);
  if (Buffer.byteLength(join(stateDir, "run", `lane-${"0".repeat(24)}.sock`)) > 100)
    throw new WorkerRegistrationError("Target account home cannot be used for worker Unix sockets");
  const capacity = options.capacity ?? 1;
  if (options.pathPlacement && (!Number.isSafeInteger(capacity) || capacity < 1 || capacity > 128))
    throw new WorkerRegistrationError("Direct worker path placement requires a capacity between 1 and 128");
  if (options.nativeProfile && !options.pathPlacement)
    throw new WorkerRegistrationError("Direct worker native profile requires path placement");
  const repos = options.repositories.length || !options.pathPlacement
    ? await targetRepositories(options.repositories.map(path => ({ path, mode: "exact" })), stateDir,
      options.pathPlacement ? Math.min(capacity, options.repositories.length) : capacity) : [];
  trustedWorkerPath(workerInstallRoot, repos, "directory");
  const executable = trustedWorkerPath(realpathSync(options.executable), repos, "file");
  trustedWorkerPath(stateDir, repos, "profile");
  workerDirectory(root, 0o700, true);
  return await withWorkerWriteLock(join(root, "direct-init.lock"), async () => {
    workerDirectory(stateDir, 0o700, true);
    const previous = readPolicy(path, stateDir);
    const policy: WorkerPolicy = {
      workerId: previous?.workerId ?? `worker-${randomUUID()}`, stateDir, repos,
      capacity, command: [executable], direct: true, ...(options.pathPlacement && { pathPlacement: true as const }),
      ...(options.nativeProfile && { nativeProfile: true as const }),
    };
    if (previous) {
      if (!Bun.deepEquals(previous, policy))
        throw new WorkerRegistrationError("Direct enrollment already has a different policy; the existing policy was not overwritten");
      return previous;
    }
    if (options.checkExecutable)
      await probeEnrolledWorkerExecutable(executable, realpathSync(home), repos, options.checkExecutable);
    const temporary = stagePrivateFile(path, `${JSON.stringify(parseWorkerPolicy(policy), null, 2)}\n`);
    try { linkSync(temporary, path); }
    finally { unlinkSync(temporary); }
    return policy;
  });
}
