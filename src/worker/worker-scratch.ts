import { linkSync, mkdirSync, realpathSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { isEexist } from "@oh-my-pi/pi-utils/fs-error";
import { stagePrivateFile } from "../config/credentials";
import { privateWorkerDirectory, syncDirectory, workerDirectoryIdentity } from "./worker-checkout";
import { workerDirectoryGitBinding } from "./worker-git-startup";
import { workerPathsOverlap } from "./worker-mount-boundary";
import { readWorkerFile } from "./worker-registration";
import { WorkerRefusal } from "./worker-request";
import { workerScratchRequest } from "./worker-scratch-path";
import { trustedWorkerPath } from "./worker-trust";
import type { WorkerDirectory, WorkerPolicy } from "./worker-wire";

// Outside the protocol state and OMP profile; a lane receives only its leaf.
export function workerScratchRoot(): string {
  return join(realpathSync(homedir()), ".omp-sa-workspaces");
}

function scratchPaths(policy: WorkerPolicy, laneId: string) {
  if (!policy.direct || !policy.pathPlacement)
    throw new WorkerRefusal("This worker did not authorize direct path placement");
  const root = trustedWorkerPath(workerScratchRoot(), policy.repos, "profile");
  return { root, cwd: join(root, laneId), receipt: join(policy.stateDir, `empty-${policy.workerId}-${laneId}.identity`) };
}

function knownDirectory(cwd: string, laneId: string, saved: Buffer): WorkerDirectory {
  const identity = privateWorkerDirectory(cwd) && workerDirectoryIdentity(cwd);
  if (!identity || !saved.equals(Buffer.from(`${identity}\n`)))
    throw new WorkerRefusal("Empty workspace no longer matches its original physical binding");
  return { requested: workerScratchRequest(laneId), cwd, identity };
}

export function readWorkerScratch(policy: WorkerPolicy, laneId: string): WorkerDirectory {
  const { root, cwd, receipt } = scratchPaths(policy, laneId);
  const saved = readWorkerFile(receipt);
  if (!saved || !privateWorkerDirectory(root))
    throw new WorkerRefusal("Empty workspace has no verified allocation");
  return knownDirectory(cwd, laneId, saved);
}

/** Only a successful mkdir owns publication. An unreceipted directory is never adopted. */
export function allocateWorkerScratch(policy: WorkerPolicy, laneId: string): WorkerDirectory {
  const { root, cwd, receipt } = scratchPaths(policy, laneId);
  const saved = readWorkerFile(receipt);
  if (!privateWorkerDirectory(root, !saved))
    throw new WorkerRefusal("Empty workspace no longer matches its original physical binding");
  const identityOfRoot = workerDirectoryIdentity(root);
  if (!identityOfRoot) throw new WorkerRefusal("Empty workspace root is not safely owned");
  const overlap = workerPathsOverlap();
  for (const path of [dirname(policy.stateDir), policy.stateDir, join(dirname(root), ".omp"), ...policy.repos.map(repo => repo.cwd)]) {
    const identity = workerDirectoryIdentity(path);
    if (identity && overlap({ path, identity }, { path: root, identity: identityOfRoot }))
      throw new WorkerRefusal("Empty workspace root overlaps worker storage or an enrolled checkout");
  }
  if (saved) return knownDirectory(cwd, laneId, saved);
  if (workerDirectoryGitBinding(root))
    throw new WorkerRefusal("The empty workspace root is inside a Git checkout");
  try { mkdirSync(cwd, { mode: 0o700 }); }
  catch (error) {
    if (isEexist(error))
      return readWorkerScratch(policy, laneId);
    throw error;
  }
  const identity = privateWorkerDirectory(cwd) && workerDirectoryIdentity(cwd);
  if (!identity) throw new WorkerRefusal("New empty workspace is not a private physical directory");
  syncDirectory(root);
  syncDirectory(dirname(root));
  const temporary = stagePrivateFile(receipt, `${identity}\n`);
  try { linkSync(temporary, receipt); }
  finally { unlinkSync(temporary); }
  syncDirectory(policy.stateDir);
  return { requested: workerScratchRequest(laneId), cwd, identity };
}
