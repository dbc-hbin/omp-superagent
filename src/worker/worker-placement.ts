import { lstatSync, readlinkSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import type { Config } from "../config/config";
import { validWorkerDirectory } from "./worker-destination";
import { workerRepositoryHead, workerRepositoryLocation } from "./worker-repository";
import { workerScratchLaneId } from "./worker-scratch-path";
import { defaultCheckoutContains, listWorkers, matchWorkerDescription, verifyCurrentDefaultCheckout, workerPathSpelling } from "./worker-registration";
import { workerAllocateEmpty, workerDescribe, workerDescribeCurrent, workerDescribeDirectory, type RemotePlacement, type WorkerDirectory,
  type WorkerLaneRef, type WorkerRegistration, type WorkerSelector, type WorkerWorkspace } from "./worker-wire";

class WorkerPlacementError extends Error {}

export type WorkerAssignment = RemotePlacement & (
  { readonly laneId?: never; readonly generation?: never } | Pick<WorkerLaneRef, "laneId" | "generation">
);

function matchesPathSpelling(expected: string, spelled: string): boolean {
  if (spelled === expected) return true;
  const names = expected.split(sep).slice(1);
  const spellings = spelled.split(sep).slice(1);
  if (names.length !== spellings.length) return false;
  let parent: string = sep;
  // Compare alternate names under the same parent before following any link.
  // The final entry can be a replacement symlink: matching its spelling
  // identifies which pin must be verified, not permission to use its target.
  try {
    for (const [index, name] of names.entries()) {
      const spelling = spellings[index];
      if (spelling === undefined) return false;
      const path = `${parent === sep ? "" : parent}${sep}${name}`;
      if (spelling !== name) {
        const entry = lstatSync(`${parent === sep ? "" : parent}${sep}${spelling}`, { bigint: true, throwIfNoEntry: false });
        if (!entry) return false;
        const other = lstatSync(path, { bigint: true, throwIfNoEntry: false });
        if (other?.dev !== entry.dev || other.ino !== entry.ino) return false;
      }
      parent = path;
    }
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOTDIR") return false;
    throw error;
  }
  return true;
}

function applicableCurrentDefault(registered: readonly WorkerRegistration[], cwd: string) {
  const defaults = registered.flatMap(registration => {
    const checkout = registration.defaultRepository;
    if (checkout?.mode !== "current") return [];
    const roots = checkout.localPath && checkout.localPath !== checkout.root ? [checkout.localPath, checkout.root] : [checkout.root];
    return roots.map(root => ({ registration, checkout, root }));
  });
  if (!defaults.length) return undefined;
  const applicable = (requested: string) => {
    const inside = (match: (typeof defaults)[number], suffix: string) => {
      const projected = join(match.checkout.root, suffix);
      return defaultCheckoutContains(match.checkout.root, projected) ? { ...match, requested: projected } : undefined;
    };
    const parts = requested.split(sep);
    for (const match of defaults) {
      if (defaultCheckoutContains(match.root, requested)) {
        const location = inside(match, requested.slice(match.root.length));
        if (location) return location;
      }
    }
    for (const match of defaults) {
      const depth = match.root.split(sep).length;
      const requestedRoot = parts.slice(0, depth).join(sep);
      if (matchesPathSpelling(match.root, requestedRoot)) {
        const location = inside(match, parts.slice(depth).join(sep));
        if (location) return location;
      }
    }
    return undefined;
  };
  const direct = applicable(workerPathSpelling(cwd));
  if (direct) return direct;
  // Follow one link at a time. Full realpath would erase a pinned path in
  // the middle of an alias chain, before checking whether it was replaced.
  const parts = cwd.split(sep);
  let prefix = isAbsolute(cwd) ? sep : resolve(".");
  let symlinks = 0;
  while (parts.length) {
    const part = parts.shift();
    if (!part || part === ".") continue;
    if (part === "..") {
      prefix = dirname(prefix);
      const match = applicable(workerPathSpelling([prefix, ...parts].join(sep)));
      if (match) return match;
      continue;
    }
    const path = join(prefix, part);
    try {
      const entry = lstatSync(path, { throwIfNoEntry: false });
      if (!entry) return undefined;
      if (!entry.isSymbolicLink()) {
        prefix = path;
        continue;
      }
      if (++symlinks > 40) throw new WorkerPlacementError("Cannot verify a current default through this symlink chain");
      const target = readlinkSync(path);
      if (isAbsolute(target)) prefix = sep;
      parts.unshift(...target.split(sep));
      const match = applicable(workerPathSpelling([prefix, ...parts].join(sep)));
      if (match) return match;
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOTDIR") return undefined;
      throw error;
    }
  }
  return undefined;
}

async function verifiedCurrentPlacement(registration: WorkerRegistration, scope: NonNullable<WorkerSelector["currentWorkspace"]>): Promise<RemotePlacement> {
  const { repoId, subdir } = scope;
  const { workerId, stateDir } = registration.description;
  if (!registration.description.repos.some(repo => repo.id === repoId && repo.currentWorkspace))
    throw new WorkerPlacementError("The paired worker is not approved for current-workspace placement on this repository");
  try {
    const reply = await workerDescribeCurrent(registration, { repoId, subdir });
    if (matchWorkerDescription(registration.description, reply)) {
      const { revision, workerCheckout } = reply.workspace;
      return { workerId, stateDir, repoId, subdir, revision, workerCheckout };
    }
  } catch (error) {
    if (!(error instanceof Error)) throw error;
  }
  throw new WorkerPlacementError("Could not verify the named worker's current checkout; no lane was placed");
}

function approvesDirectoryPlacement({ transport, description }: WorkerRegistration): boolean {
  return transport === "direct" && description.transport === "direct" && description.pathPlacement === true;
}

async function verifiedDirectoryPlacement(registration: WorkerRegistration, requested: string, emptyLane?: string): Promise<RemotePlacement> {
  const { workerId, stateDir } = registration.description;
  if (!approvesDirectoryPlacement(registration))
    throw new WorkerPlacementError("The paired worker is not approved for ordinary SSH directory placement");
  try {
    const reply = emptyLane ? await workerAllocateEmpty(registration, emptyLane) : await workerDescribeDirectory(registration, requested);
    const { directory } = reply;
    if (directory.requested === requested && directory.cwd.startsWith("/") && validWorkerDirectory(directory.cwd)
      && matchWorkerDescription(registration.description, reply))
      return { workerId, stateDir, directory };
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    throw new WorkerPlacementError(emptyLane
      ? "Could not confirm the named worker's empty workspace; no lane was placed. The original allocation may be retained"
      : "Could not verify the named worker's directory; no lane was placed", { cause: error });
  }
  throw new WorkerPlacementError("Could not verify the named worker's directory; no lane was placed");
}

function sameDirectory(left: WorkerDirectory, right: WorkerDirectory): boolean {
  return left.requested === right.requested && left.cwd === right.cwd && left.identity === right.identity;
}

function sameWorkspace(left: WorkerWorkspace, right: WorkerWorkspace): boolean {
  if ("directory" in left) return "directory" in right && sameDirectory(left.directory, right.directory);
  return !("directory" in right) && left.repoId === right.repoId && left.revision === right.revision
    && left.subdir === right.subdir && left.workerCheckout === right.workerCheckout;
}

async function workerAvailability(registration: WorkerRegistration, workspace: WorkerWorkspace) {
  const saved = registration.description;
  try {
    let live;
    if ("directory" in workspace) {
      if (!approvesDirectoryPlacement(registration)) return null;
      const { directory } = workspace;
      const reply = await workerDescribe(registration, { directory });
      if (!sameDirectory(directory, reply.directory) || !matchWorkerDescription(saved, reply)) return null;
      live = reply;
    } else {
      const { repoId, revision, subdir, workerCheckout } = workspace;
      const approved = saved.repos.find(repo => repo.id === repoId);
      if (!approved || workerCheckout && !approved.currentWorkspace) return null;
      const reply = await workerDescribe(registration, { repoId, revision, subdir, ...(workerCheckout && { workerCheckout }) });
      const inventory = reply.repos.filter(repo => repo.id === repoId);
      const verified = workerCheckout ? matchWorkerDescription(saved, reply)
        : reply.workerId === saved.workerId && reply.platform === saved.platform && reply.stateDir === saved.stateDir
        && reply.transport === saved.transport
        && inventory.length === 1 && inventory[0]?.cwd === approved.cwd
        && inventory[0].trustedCheckout === approved.trustedCheckout && inventory[0].currentWorkspace === approved.currentWorkspace;
      if (!verified) return null;
      live = reply;
    }
    const occupancy = live.occupancy && new Map(live.occupancy.map(ref => [ref.laneId, ref]));
    return { free: Math.max(0, Math.min(saved.capacity, live.capacity) - live.active), checkoutBusy: live.checkoutBusy === true,
      occupancy: occupancy?.size === live.active && live.occupancy?.length === live.active ? occupancy : undefined };
  } catch (error) {
    if (error instanceof Error) return null; // No readiness receipt; no permission to open.
    throw error;
  }
}

/** Observe only the enrolled worker; do not open or retarget an unavailable workspace. */
export async function workerPlacementReady(registration: WorkerRegistration, workspace: WorkerWorkspace): Promise<boolean> {
  const available = await workerAvailability(registration, workspace);
  return available !== null && !available.checkoutBusy && available.free > 0;
}

/** Admission only: verify placement or allocate an owner-authorized empty directory; never start a Host here. */
export async function selectWorkerPlacement(
  config: Pick<Config, "stateDir">, cwd: string, placement?: WorkerSelector,
  admission?: { readonly allocateDirectory?: true; queued(): readonly WorkerAssignment[]; reserve(assignment: WorkerAssignment): void },
): Promise<RemotePlacement | null> {
  if (placement?.target === "local") {
    if (placement.platform !== undefined || placement.worker !== undefined || placement.currentWorkspace || placement.workerDirectory !== undefined) {
      throw new WorkerPlacementError("Local placement cannot specify a remote worker, worker platform, current worker checkout, or worker directory");
    }
    return null;
  }
  const current = placement?.currentWorkspace;
  const directory = placement?.workerDirectory;
  const emptyLane = directory === undefined ? undefined : workerScratchLaneId(directory);
  if (admission?.allocateDirectory !== (emptyLane ? true : undefined))
    throw new WorkerPlacementError("Empty workspace allocation requires an authorized worker path request");
  if (current && !placement?.worker) throw new WorkerPlacementError("Worker-current placement requires one exact paired worker ID");
  if (directory !== undefined && (!placement?.worker || current || !emptyLane && !validWorkerDirectory(directory)))
    throw new WorkerPlacementError("Worker-path placement requires one exact paired worker ID and a valid worker directory, not a Git workspace");
  const required = placement?.target === "remote" || placement?.platform !== undefined || placement?.worker !== undefined;
  const registered = listWorkers(config.stateDir).filter(({ description, defaultRepository }) =>
    (required || defaultRepository !== undefined) && (placement?.worker === undefined || description.workerId === placement.worker)
    && (placement?.platform === undefined || description.platform === placement.platform));
  const [first] = registered;
  if (!first) {
    if (!required) return null;
    throw new WorkerPlacementError("No paired worker matches the requested worker or platform");
  }
  if (directory !== undefined) {
    const selected = await verifiedDirectoryPlacement(first, directory, emptyLane);
    // Capacity may free later. The directory proof, not the free-slot count,
    // freezes this explicit assignment to one worker and physical workspace.
    admission?.reserve(selected);
    return selected;
  }
  if (current) {
    const { repoId, subdir } = current;
    const source = await workerRepositoryLocation(cwd);
    if (source?.repoId !== repoId || source.subdir !== subdir)
      throw new WorkerPlacementError("Worker-current placement requires a local directory matching the approved repository identity and subdirectory");
    const selected = await verifiedCurrentPlacement(first, current);
    admission?.reserve(selected);
    return selected;
  }
  if (placement === undefined) {
    const match = applicableCurrentDefault(registered, cwd);
    if (match) {
      const { registration, checkout, requested } = match;
      const verifyLocal = async () => {
        const source = await workerRepositoryLocation(cwd);
        if (!source || source.root !== checkout.root || source.repoId !== checkout.repoId || source.localCheckout !== checkout.localCheckout
          || !matchesPathSpelling(join(source.root, source.subdir), requested)
          || checkout.localPath && checkout.localPath !== checkout.root && !await verifyCurrentDefaultCheckout(checkout))
          throw new WorkerPlacementError("The configured current default does not match the original local checkout; no lane was placed");
        return source.subdir;
      };
      const subdir = await verifyLocal();
      const selected = await verifiedCurrentPlacement(registration, { repoId: checkout.repoId, subdir });
      if (await verifyLocal() !== subdir)
        throw new WorkerPlacementError("The selected local workspace changed during current placement; no lane was placed");
      admission?.reserve(selected);
      return selected;
    }
  }
  const source = await workerRepositoryHead(cwd);
  if (!source) {
    if (!required) return null;
    throw new WorkerPlacementError("Remote placement requires a clean Git checkout with a verifiable network origin and a committed workspace directory");
  }
  const { root, ...workspace } = source;
  const candidates = registered.filter(({ description, defaultRepository }) =>
    description.repos.some(repo => repo.id === workspace.repoId) &&
    (required || (!defaultRepository?.mode && defaultRepository?.root === root && defaultRepository.repoId === workspace.repoId)));
  if (!candidates.length) {
    if (!required) return null;
    throw new WorkerPlacementError("No matching paired worker is approved for this repository identity");
  }
  const observed = await Promise.all(candidates.map(async worker => ({ worker, available: await workerAvailability(worker, workspace) })));
  // Read and reserve synchronously after the SSH round trips: concurrent
  // admissions see each other's decisions without serializing network I/O.
  const waiting = new Map<string, WorkerAssignment[]>();
  for (const assignment of admission?.queued() ?? []) {
    const pending = waiting.get(assignment.workerId);
    if (pending) pending.push(assignment);
    else waiting.set(assignment.workerId, [assignment]);
  }
  const ranked = observed.map(({ worker, available }) => {
    const pending = waiting.get(worker.description.workerId) ?? [];
    const checkoutRank = pending.some(assignment => "repoId" in assignment && assignment.repoId === workspace.repoId)
      || available?.checkoutBusy ? 2 : available ? 0 : 1;
    const queued = pending.filter(assignment => {
      const counted = assignment.laneId === undefined || assignment.stateDir !== worker.description.stateDir
        ? undefined : available?.occupancy?.get(assignment.laneId);
      return !counted || counted.generation !== assignment.generation || !sameWorkspace(counted, assignment);
    }).length;
    return { worker, checkoutRank, queued, free: available?.free ?? 0 };
  }).sort((left, right) => {
    const a = left.worker.description.workerId, b = right.worker.description.workerId;
    return left.checkoutRank - right.checkoutRank || left.queued - right.queued
      || Number(right.worker.defaultRepository !== undefined) - Number(left.worker.defaultRepository !== undefined)
      || (a === b ? 0 : a < b ? -1 : 1);
  });
  // Explicit placement freezes its worker even when no candidate is ready now.
  // The runtime repeats this preflight on the selected worker before open.
  const chosen = (ranked.find(({ checkoutRank, free, queued }) => checkoutRank === 0 && free > queued)
    ?? (required ? ranked[0] : null))?.worker;
  if (!chosen) return null;
  const { workerId, stateDir } = chosen.description;
  const selected = { workerId, stateDir, ...workspace };
  admission?.reserve(selected);
  return selected;
}
