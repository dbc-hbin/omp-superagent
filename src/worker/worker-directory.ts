import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, normalize } from "node:path";
import { expandTilde } from "@oh-my-pi/pi-utils/path";
import { workerDirectoryIdentity } from "./worker-checkout";
import { validWorkerDirectory } from "./worker-destination";
import { attestWorkerDirectoryGit, workerDirectoryGitBinding, type WorkerDirectoryGitBinding } from "./worker-git-startup";
import { workerPathsOverlap } from "./worker-mount-boundary";
import { workerIndexHasOrdinaryFiles } from "./worker-repository";
import { WorkerRefusal } from "./worker-request";
import { readWorkerScratch, workerScratchRoot } from "./worker-scratch";
import { workerScratchLaneId } from "./worker-scratch-path";
import { trustedWorkerPath } from "./worker-trust";
import type { WorkerDirectory, WorkerPolicy } from "./worker-wire";

export type WorkerDirectoryBinding = { readonly directory: WorkerDirectory } & (WorkerDirectoryGitBinding | {
  readonly repoRoot: string;
  readonly gitDir?: never;
  readonly checkoutIdentity?: never;
  readonly gitMetadata?: never;
});

function selectedDirectory(policy: WorkerPolicy, requested: string): WorkerDirectory {
  if (!policy.direct || !policy.pathPlacement || !validWorkerDirectory(requested))
    throw new WorkerRefusal("This worker did not authorize direct path placement");
  const cwd = requested.startsWith("~") ? normalize(expandTilde(requested, realpathSync(homedir()))) : requested;
  trustedWorkerPath(cwd, [], "directory");
  const identity = workerDirectoryIdentity(cwd);
  if (!identity) throw new WorkerRefusal("Worker path must be an owned canonical directory");
  return { requested, cwd, identity };
}

function assertSeparateStorage(policy: WorkerPolicy, paths: readonly { path: string; identity: string }[], managed: boolean): void {
  const overlap = workerPathsOverlap();
  // Direct and restricted enrollments share the private parent; also check
  // this enrollment's directory in case it is independently aliased.
  for (const storage of [dirname(policy.stateDir), policy.stateDir]) {
    const stateIdentity = workerDirectoryIdentity(storage);
    if (!stateIdentity) throw new WorkerRefusal("Private worker storage is unavailable");
    if (paths.some(path => overlap(path, { path: storage, identity: stateIdentity })))
      throw new WorkerRefusal("Worker directory and private storage must not overlap");
  }
  if (!managed) {
    const root = workerScratchRoot();
    const identity = workerDirectoryIdentity(root);
    if (identity && paths.some(path => overlap(path, { path: root, identity })))
      throw new WorkerRefusal("A managed empty workspace cannot be selected as an ordinary worker path");
  }
}

/** Resolve the physical directory. For Git, reuse the actual metadata lease even
 * when the worktree has no origin, does not match a commit, or uses a gitfile. */
export async function workerDirectoryBinding(policy: WorkerPolicy, target: WorkerDirectory | string): Promise<WorkerDirectoryBinding> {
  const laneId = typeof target === "string" ? undefined : workerScratchLaneId(target.requested);
  const directory = laneId ? readWorkerScratch(policy, laneId)
    : selectedDirectory(policy, typeof target === "string" ? target : target.requested);
  const { cwd, identity } = directory;
  if (typeof target !== "string" && (target.cwd !== cwd || target.identity !== identity))
    throw new WorkerRefusal("Worker directory no longer matches its original physical binding");
  const git = workerDirectoryGitBinding(cwd);
  const selected = { path: cwd, identity };
  if (!git) {
    assertSeparateStorage(policy, [selected], laneId !== undefined);
    return { directory, repoRoot: cwd };
  }
  const { repoRoot, gitDir, checkoutIdentity, gitMetadata } = git;
  if (laneId && (repoRoot !== cwd || gitDir !== join(cwd, ".git")))
    throw new WorkerRefusal("A managed empty workspace cannot borrow another checkout's Git metadata");
  const [rootIdentity, commonIdentity] = checkoutIdentity.split("/");
  assertSeparateStorage(policy, [selected, { path: repoRoot, identity: rootIdentity },
    { path: gitDir, identity: commonIdentity }, gitMetadata], laneId !== undefined);
  await attestWorkerDirectoryGit(cwd, git);
  if (!await workerIndexHasOrdinaryFiles(repoRoot, gitMetadata.path))
    throw new WorkerRefusal("Worker directory Git layout or physical binding changed");
  const current = workerDirectoryGitBinding(cwd);
  if (current?.repoRoot !== repoRoot || current.gitDir !== gitDir || current.checkoutIdentity !== checkoutIdentity ||
    current.gitMetadata.path !== gitMetadata.path || current.gitMetadata.identity !== gitMetadata.identity ||
    workerDirectoryIdentity(cwd) !== identity)
    throw new WorkerRefusal("Worker directory Git layout or physical binding changed");
  return { directory, ...git };
}
