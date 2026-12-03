import type { RemotePlacement } from "./worker-wire";

export type WorkerPlacementIntent = { readonly worker: string } & (
  { readonly repoId: string; readonly subdir: string }
  | { readonly workerDirectory: string }
);

/** The same promised workspace must own both the work and any result nominated there. */
export function matchesWorkerPlacementIntent(intent: WorkerPlacementIntent, remote: RemotePlacement | null | undefined): boolean {
  if (!remote || remote.workerId !== intent.worker) return false;
  if ("workerDirectory" in intent) return "directory" in remote && remote.directory.requested === intent.workerDirectory;
  return !("directory" in remote) && !!remote.workerCheckout && remote.repoId === intent.repoId && remote.subdir === intent.subdir;
}
