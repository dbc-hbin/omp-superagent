import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { workerDirectoryIdentity } from "./worker-checkout";
import { validWorkerDirectory } from "./worker-destination";
import { assertWorkerGitDirectory, workerDirectoryGitBinding, type WorkerDirectoryGitBinding } from "./worker-git-startup";
import { gitWorkerRepository, workerIndexHasOrdinaryFiles } from "./worker-repository";
import { WorkerRefusal } from "./worker-request";
import { trustedWorkerPath, workerPathContains } from "./worker-trust";
import type { WorkerDirectory, WorkerPolicy } from "./worker-wire";

export type WorkerDirectoryBinding = { readonly directory: WorkerDirectory } & (WorkerDirectoryGitBinding | {
  readonly repoRoot: string;
  readonly gitDir?: never;
  readonly checkoutIdentity?: never;
  readonly gitMetadata?: never;
});

function hasDirectoryAncestor(path: string, identity: string): boolean {
  for (let dir = path; ; dir = dirname(dir)) {
    if (workerDirectoryIdentity(dir) === identity) return true;
    if (dirname(dir) === dir) return false;
  }
}

function selectedDirectory(policy: WorkerPolicy, requested: string): WorkerDirectory {
  if (!policy.direct || !policy.pathPlacement || !validWorkerDirectory(requested))
    throw new WorkerRefusal("This worker did not authorize direct path placement");
  const cwd = requested.startsWith("~") ? join(realpathSync(homedir()), requested.slice(1)) : requested;
  trustedWorkerPath(cwd, [], "directory");
  const identity = workerDirectoryIdentity(cwd);
  if (!identity) throw new WorkerRefusal("Worker path must be an owned canonical directory");
  // Direct and restricted enrollments share the private parent; also check
  // this enrollment's directory in case it is independently aliased.
  for (const storage of [dirname(policy.stateDir), policy.stateDir]) {
    const stateIdentity = workerDirectoryIdentity(storage);
    if (!stateIdentity) throw new WorkerRefusal("Private worker storage is unavailable");
    if (workerPathContains(cwd, storage) || workerPathContains(storage, cwd) ||
      hasDirectoryAncestor(cwd, stateIdentity) || hasDirectoryAncestor(storage, identity))
      throw new WorkerRefusal("Worker directory and private storage must not overlap");
  }
  return { requested, cwd, identity };
}

/** Resolve the physical directory. For Git, reuse the actual metadata lease even
 * when the worktree has no origin, does not match a commit, or uses a gitfile. */
export async function workerDirectoryBinding(policy: WorkerPolicy, target: WorkerDirectory | string): Promise<WorkerDirectoryBinding> {
  const directory = selectedDirectory(policy, typeof target === "string" ? target : target.requested);
  const { cwd, identity } = directory;
  if (typeof target !== "string" && (target.cwd !== cwd || target.identity !== identity))
    throw new WorkerRefusal("Worker directory no longer matches its original physical binding");
  const git = workerDirectoryGitBinding(cwd);
  if (!git) return { directory, repoRoot: cwd };
  const { repoRoot, gitDir, checkoutIdentity, gitMetadata } = git;
  await assertWorkerGitDirectory(repoRoot, gitDir);
  const layout = await gitWorkerRepository(cwd, ["rev-parse", "--path-format=absolute", "--show-toplevel",
    "--absolute-git-dir", "--git-common-dir"]);
  if (layout !== `${repoRoot}\n${gitMetadata.path}\n${gitDir}\n` ||
    !await workerIndexHasOrdinaryFiles(repoRoot, gitMetadata.path))
    throw new WorkerRefusal("Worker directory Git layout or physical binding changed");
  const current = workerDirectoryGitBinding(cwd);
  if (current?.repoRoot !== repoRoot || current.gitDir !== gitDir || current.checkoutIdentity !== checkoutIdentity ||
    current.gitMetadata.path !== gitMetadata.path || current.gitMetadata.identity !== gitMetadata.identity ||
    workerDirectoryIdentity(cwd) !== identity)
    throw new WorkerRefusal("Worker directory Git layout or physical binding changed");
  return { directory, ...git };
}
