import { lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { workerCheckoutIdentity, workerDirectoryIdentity } from "./worker-checkout";
import { validWorkerDirectory } from "./worker-destination";
import { assertWorkerGitDirectory } from "./worker-git-startup";
import { readWorkerFile } from "./worker-registration";
import { gitWorkerRepository, workerIndexHasOrdinaryFiles } from "./worker-repository";
import { WorkerRefusal } from "./worker-request";
import { trustedWorkerPath, workerPathContains } from "./worker-trust";
import type { WorkerDirectory, WorkerPolicy } from "./worker-wire";

export interface WorkerDirectoryBinding {
  readonly directory: WorkerDirectory;
  readonly repoRoot: string;
  readonly gitDir?: string;
  readonly checkoutIdentity?: string;
}

function selectedDirectory(policy: WorkerPolicy, requested: string): WorkerDirectory {
  if (!policy.direct || !policy.pathPlacement || !validWorkerDirectory(requested))
    throw new WorkerRefusal("This worker did not authorize direct path placement");
  const cwd = requested.startsWith("~") ? join(realpathSync(homedir()), requested.slice(1)) : requested;
  trustedWorkerPath(cwd, [], "directory");
  if (workerPathContains(cwd, policy.stateDir) || workerPathContains(policy.stateDir, cwd))
    throw new WorkerRefusal("Worker directory and private storage must not overlap");
  const identity = workerDirectoryIdentity(cwd);
  if (!identity) throw new WorkerRefusal("Worker path must be an owned canonical directory");
  return { requested, cwd, identity };
}

/** Resolve the physical directory. For Git, reuse the actual metadata lease even
 * when the worktree has no origin, does not match a commit, or uses a gitfile. */
export async function workerDirectoryBinding(policy: WorkerPolicy, target: WorkerDirectory | string): Promise<WorkerDirectoryBinding> {
  const directory = selectedDirectory(policy, typeof target === "string" ? target : target.requested);
  const { cwd, identity } = directory;
  if (typeof target !== "string" && (target.cwd !== cwd || target.identity !== identity))
    throw new WorkerRefusal("Worker directory no longer matches its original physical binding");
  for (let root = cwd; ; root = dirname(root)) {
    const marker = join(root, ".git");
    const entry = lstatSync(marker, { throwIfNoEntry: false });
    if (entry) {
      let metadata = marker;
      let common = marker;
      if (!entry.isDirectory()) {
        const gitfile = readWorkerFile(marker, 0o644)?.toString("utf8");
        const location = /^gitdir: ([^\r\n]+)\r?\n?$/u.exec(gitfile ?? "")?.[1];
        if (!location) throw new WorkerRefusal("Worker directory has unverifiable Git metadata");
        metadata = trustedWorkerPath(resolve(root, location), [], "directory");
        const relative = readWorkerFile(join(metadata, "commondir"), 0o644)?.toString("utf8").trim();
        const backlink = readWorkerFile(join(metadata, "gitdir"), 0o644)?.toString("utf8").trim();
        if (relative !== "../.." || backlink !== marker || basename(dirname(metadata)) !== "worktrees" ||
          lstatSync(join(metadata, "config.worktree"), { throwIfNoEntry: false }))
          throw new WorkerRefusal("Worker directory is not an independently verified linked worktree");
        common = dirname(dirname(metadata));
      }
      trustedWorkerPath(common, [], "directory");
      const checkoutIdentity = workerCheckoutIdentity(root, common, cwd);
      if (!checkoutIdentity) throw new WorkerRefusal("Worker Git metadata is not a canonical physical checkout");
      await assertWorkerGitDirectory(root, common);
      const layout = await gitWorkerRepository(cwd, ["rev-parse", "--path-format=absolute", "--show-toplevel",
        "--absolute-git-dir", "--git-common-dir"]);
      if (layout !== `${root}\n${metadata}\n${common}\n` || !await workerIndexHasOrdinaryFiles(root, metadata)
        || workerCheckoutIdentity(root, common, cwd) !== checkoutIdentity || workerDirectoryIdentity(cwd) !== identity)
        throw new WorkerRefusal("Worker directory Git layout or physical binding changed");
      return { directory, repoRoot: root, gitDir: common, checkoutIdentity };
    }
    if (dirname(root) === root) return { directory, repoRoot: cwd };
  }
}
