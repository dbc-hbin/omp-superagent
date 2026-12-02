import type { RemotePlacement } from "./worker-wire";

export interface WorkerCurrentIntent {
  readonly worker: string;
  readonly repoId: string;
  readonly subdir: string;
}

/** The same promised workspace must own both the work and any result nominated there. */
export function matchesWorkerCurrentPlacement(intent: WorkerCurrentIntent, remote: RemotePlacement | null | undefined): boolean {
  return !!remote?.workerCheckout && remote.workerId === intent.worker && remote.repoId === intent.repoId
    && remote.subdir === intent.subdir;
}
