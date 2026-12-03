import { lstatSync, realpathSync } from "node:fs";
import { delimiter, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { WorkerRefusal } from "./worker-request";
import type { WorkerRepo } from "./worker-wire";

const controls = /[\u0000-\u001f\u007f]/;
export type WorkerTrustRoots = readonly Pick<WorkerRepo, "cwd">[];
export const workerInstallRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));

export function workerPathContains(root: string, candidate: string): boolean {
  const suffix = relative(root, candidate);
  return !isAbsolute(suffix) && suffix !== ".." && !suffix.startsWith(`..${sep}`);
}

/** A trusted input is a local account/system path that no enrolled tree or other user can replace. */
export function trustedWorkerPath(path: string, repos: WorkerTrustRoots, kind: "file" | "directory" | "profile"): string {
  const fail = () => new WorkerRefusal(`Worker ${kind} input must be an owned canonical path outside enrolled checkouts`);
  if (!isAbsolute(path) || resolve(path) !== path || controls.test(path) || repos.some(repo => workerPathContains(repo.cwd, path)))
    throw fail();
  // realpath can preserve the caller's spelling on a case-insensitive volume.
  const enrolled = new Set(repos.flatMap(repo => {
    const stat = lstatSync(repo.cwd, { throwIfNoEntry: false });
    return stat ? [`${stat.dev}:${stat.ino}`] : [];
  }));
  for (let dir = path; ; dir = dirname(dir)) {
    const stat = lstatSync(dir, { throwIfNoEntry: false });
    if (stat) {
      const stickyRoot = dir !== path && stat.uid === 0 && stat.isDirectory() && (stat.mode & 0o1000) !== 0;
      if (enrolled.has(`${stat.dev}:${stat.ino}`) || (stat.uid !== 0 && stat.uid !== process.getuid?.()) ||
          ((stat.mode & 0o022) !== 0 && !stickyRoot) ||
          (dir === path && kind === "file" ? !stat.isFile() : !stat.isDirectory())) throw fail();
    } else if (dir === path && kind !== "profile") throw fail();
    if (dirname(dir) === dir) break;
  }
  return path;
}

/** PATH lookup cannot delegate bootstrap to an executable in an enrolled checkout. */
export function workerCommandPath(source: NodeJS.ProcessEnv, repos: WorkerTrustRoots): string {
  const dirs = new Set<string>();
  for (const raw of (source.PATH ?? "").split(delimiter)) {
    if (!isAbsolute(raw) || controls.test(raw)) continue;
    try { dirs.add(trustedWorkerPath(realpathSync(raw), repos, "directory")); }
    catch (error) {
      if (!(error instanceof WorkerRefusal) && !(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
  }
  for (const dir of ["/usr/bin", "/bin", "/usr/sbin", "/sbin"])
    if (lstatSync(dir, { throwIfNoEntry: false })) dirs.add(realpathSync(dir));
  return [...dirs].join(delimiter);
}
