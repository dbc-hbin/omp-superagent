import type { Config } from "../config/config";
import { workerRepositoryHead } from "./worker-repository";
import { validDirectCwd } from "./worker-destination";
import { listWorkers } from "./worker-registration";
import { isDirectWorkspace, workerDescribe, type RemotePlacement, type WorkerRegistration, type WorkerSelector,
  type WorkerWorkspace } from "./worker-wire";

class WorkerPlacementError extends Error {}

async function availableSlots(registration: WorkerRegistration, workspace: WorkerWorkspace): Promise<number> {
  const saved = registration.description;
  const direct = isDirectWorkspace(workspace);
  if (direct !== (registration.transport === "direct")) return 0;
  const approved = direct ? undefined : saved.repos.find(repo => repo.id === workspace.repoId);
  if (!direct && !approved) return 0;
  try {
    const live = await workerDescribe(registration, workspace);
    const inventory = direct ? [] : live.repos.filter(repo => repo.id === workspace.repoId);
    const sameRepos = direct ? live.transport === "direct" : inventory.length === 1 && inventory[0]?.cwd === approved?.cwd;
    return live.workerId === saved.workerId && live.platform === saved.platform && live.stateDir === saved.stateDir
      && sameRepos ? Math.max(0, Math.min(saved.capacity, live.capacity) - live.active) : 0;
  } catch (error) {
    if (error instanceof Error) return 0; // No readiness receipt; no permission to open.
    throw error;
  }
}

/** Observe only the enrolled worker; do not open or retarget an unavailable checkout. */
export async function workerPlacementReady(registration: WorkerRegistration, workspace: WorkerWorkspace): Promise<boolean> {
  return await availableSlots(registration, workspace) > 0;
}

/** Admission only: read approved inventory and live capacity; never start work here. */
export async function selectWorkerPlacement(
  config: Pick<Config, "stateDir">, cwd: string, placement?: WorkerSelector,
  admission?: Admission,
): Promise<RemotePlacement | null> {
  if (placement?.target === "local") {
    if (placement.platform !== undefined || placement.worker !== undefined || placement.cwd !== undefined) {
      throw new WorkerPlacementError("Local placement cannot specify a remote worker, worker platform or worker directory");
    }
    return null;
  }
  if (placement?.cwd !== undefined) return await selectDirectPlacement(config, placement.cwd, placement, admission);
  const required = placement?.target === "remote" || placement?.platform !== undefined || placement?.worker !== undefined;
  const registered = listWorkers(config.stateDir).filter(({ transport }) => transport !== "direct").filter(({ description, defaultRepository }) =>
    (required || defaultRepository !== undefined) && (placement?.worker === undefined || description.workerId === placement.worker)
    && (placement?.platform === undefined || description.platform === placement.platform));
  if (!registered.length) {
    if (!required) return null;
    if (placement?.worker !== undefined && listWorkers(config.stateDir).some(worker =>
      worker.transport === "direct" && selectsWorker(worker, placement.worker!)))
      throw new WorkerPlacementError("A direct worker needs placement.cwd: the absolute directory to open on that worker");
    throw new WorkerPlacementError("No paired worker matches the requested worker or platform");
  }
  const source = await workerRepositoryHead(cwd);
  if (!source) {
    if (!required) return null;
    throw new WorkerPlacementError("Remote placement requires a clean Git checkout with a verifiable network origin and a committed workspace directory");
  }
  const { root, ...workspace } = source;
  const candidates = registered.filter(({ description, defaultRepository }) =>
    description.repos.some(repo => repo.id === workspace.repoId) &&
    (required || (defaultRepository?.root === root && defaultRepository.repoId === workspace.repoId)));
  if (!candidates.length) {
    if (!required) return null;
    throw new WorkerPlacementError("No matching paired worker is approved for this repository identity");
  }
  return choose(await Promise.all(candidates.map(async worker => ({ worker, free: await availableSlots(worker, workspace) }))),
    required, workspace, admission);
}

type Admission = { queued(): ReadonlyMap<string, number>; reserve(workerId: string): void };

/** A direct worker opens the requested worker directory as is, like `omp` started there. */
async function selectDirectPlacement(config: Pick<Config, "stateDir">, cwd: string, placement: WorkerSelector,
  admission?: Admission): Promise<RemotePlacement> {
  if (!validDirectCwd(cwd))
    throw new WorkerPlacementError("placement.cwd must be a normalized absolute (or ~/) directory on the worker");
  const candidates = listWorkers(config.stateDir).filter(worker => worker.transport === "direct"
    && (placement.worker === undefined || selectsWorker(worker, placement.worker))
    && (placement.platform === undefined || worker.description.platform === placement.platform));
  if (!candidates.length) throw new WorkerPlacementError("No direct worker matches the requested worker or platform");
  const workspace = { cwd };
  const selected = choose(await Promise.all(candidates.map(async worker => ({ worker, free: await availableSlots(worker, workspace) }))),
    true, workspace, admission);
  if (!selected) throw new WorkerPlacementError("No direct worker matches the requested worker or platform");
  return selected;
}

/** Direct workers can also be named by their registered SSH destination (for example an ssh config alias). */
export function selectsWorker(worker: WorkerRegistration, selector: string): boolean {
  return worker.description.workerId === selector || (worker.transport === "direct" && worker.destination === selector);
}

function choose(observed: { worker: WorkerRegistration; free: number }[], required: boolean,
  workspace: WorkerWorkspace, admission?: Admission): RemotePlacement | null {
  // Read and reserve synchronously after the SSH round trips: concurrent
  // admissions see each other's decisions without serializing network I/O.
  const queued = admission?.queued();
  const waiting = (worker: WorkerRegistration) => queued?.get(worker.description.workerId) ?? 0;
  observed.sort(({ worker: left }, { worker: right }) => {
    const a = left.description.workerId, b = right.description.workerId;
    return waiting(left) - waiting(right) || Number(right.defaultRepository !== undefined) - Number(left.defaultRepository !== undefined)
      || (a === b ? 0 : a < b ? -1 : 1);
  });
  // Explicit placement freezes its worker even when no candidate is ready now.
  // The runtime repeats this preflight on the selected worker before open.
  const selected = (observed.find(({ worker, free }) => free > waiting(worker)) ?? (required ? observed[0] : null))?.worker;
  if (!selected) return null;
  const { workerId, stateDir } = selected.description;
  admission?.reserve(workerId);
  return { workerId, stateDir, ...workspace };
}
