import { createHash } from "node:crypto";
import { lstatSync, type Stats } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import type { WorkspaceCheck } from "../lane/completion-schema";
import { proveWorkspace } from "../lane/workspace-proof";
import { sdkNativeProfilePaths } from "../omp/native-sessions";
import { startHost } from "../omp/host";
import { boundWorkspace, checkoutClaimed, enrolledRepo, privateWorkerDirectory, reserveCheckout,
  workerCheckoutIdentity, workerCurrentCheckout, workerDirectoryIdentity, type WorkerCheckoutPin } from "./worker-checkout";
import { absentWorkerHost, attestWorkerHost, inspectWorkerHost, prepareWorkerJournalDirectory, readWorkerFiles,
  WORKER_ATTEMPT_ENV, WORKER_SESSION_ENV, workerCheckoutPin, workerPaths } from "./worker-host";
import { WorkerLedger, type WorkerJournalDirectory, type WorkerReceipt } from "./worker-ledger";
import { workerDirectoryBinding, type WorkerDirectoryBinding } from "./worker-directory";
import { WORKER_MEMORY_WIRE_ENV } from "./worker-memory-storage";
import { workerDirectoryMemoryCheckout } from "./worker-repository";
import { assertWorkerGitStartup } from "./worker-git-startup";
import { requireWorkerStartupFlags, workerLaunchProfile, workerManagedSuperkitPath } from "./worker-profile";
import { parseWorkerPolicy, parseWorkerRequest, WorkerRefusal } from "./worker-request";
import { allocateWorkerScratch } from "./worker-scratch";
import { workerScratchLaneId } from "./worker-scratch-path";
import { WORKER_HEADER_BYTES, type WorkerDescription, type WorkerDirectory, type WorkerGitWorkspace, type WorkerLaneRef,
  type WorkerLaunch, type WorkerPolicy, type WorkerProbe, type WorkerRepo, type WorkerWorkspace } from "./worker-wire";

type WorkerLane = { readonly paths: ReturnType<typeof workerPaths> } &
  ({ readonly ref: Extract<WorkerLaneRef, WorkerGitWorkspace>; readonly repo: WorkerRepo }
    | { readonly ref: Extract<WorkerLaneRef, { readonly directory: WorkerDirectory }> });
type DescribeWorkspace = WorkerWorkspace | { readonly repoId: string; readonly subdir: string; readonly current: true }
  | { readonly requested: string };
type GitLeaseScope = { readonly repoId: string; readonly repoRoot: string; readonly gitDir: string };
type WorkerFileIdentity = Pick<Stats, "dev" | "ino">;
type AttachPermit = {
  readonly generation: number; readonly workerAttempt: string;
  readonly socketPath: string; readonly sessionFile: string; readonly sessionId: string;
  readonly pid: number; readonly ownerPid: number;
  readonly socket: { readonly dev: string; readonly ino: string };
  readonly journal: { readonly dev: string; readonly ino: string };
  readonly journalDirectory?: WorkerJournalDirectory;
  readonly checkoutPin?: WorkerCheckoutPin;
};
type WorkerReply = { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly error: string };
type WorkerPreparation = { readonly kind: "reply"; readonly reply: WorkerReply } | ({ readonly kind: "attach" } & AttachPermit);

function exactInode(path: string, expected: WorkerFileIdentity) {
  const { dev, ino } = lstatSync(path, { bigint: true });
  if (Number(dev) !== expected.dev || Number(ino) !== expected.ino)
    throw new WorkerRefusal("Worker socket or journal changed before attach");
  return { dev: dev.toString(), ino: ino.toString() };
}

function validateStorage(policy: WorkerPolicy): void {
  if (!privateWorkerDirectory(policy.stateDir)) throw new WorkerRefusal("Private worker storage is missing");
  // Check the portable limit using a production lane ID before advertising the worker.
  workerPaths(policy, `lane-${"0".repeat(24)}`);
}

function findRepo(policy: WorkerPolicy, repoId: string): WorkerRepo {
  const repo = policy.repos.find(candidate => candidate.id === repoId);
  if (!repo) throw new WorkerRefusal("Worker repository is not enrolled for this key");
  return repo;
}

async function describeWorker(policy: WorkerPolicy, workspace?: DescribeWorkspace): Promise<WorkerDescription & {
  readonly workspace?: Awaited<ReturnType<typeof workerCurrentCheckout>>;
  readonly directory?: WorkerDirectory;
  readonly checkoutBusy?: true;
  readonly occupancy?: readonly WorkerLaneRef[];
}> {
  const platform = process.platform;
  if (platform !== "linux" && platform !== "darwin") throw new WorkerRefusal("Unsupported worker platform");
  const { workerId, stateDir, repos, capacity } = policy;
  let current: Awaited<ReturnType<typeof workerCurrentCheckout>> | undefined;
  let directory: Awaited<ReturnType<typeof workerDirectoryBinding>> | undefined;
  let gitScope: GitLeaseScope | undefined;
  if (workspace && ("directory" in workspace || "requested" in workspace)) {
    directory = await workerDirectoryBinding(policy, "directory" in workspace ? workspace.directory : workspace.requested);
  } else if (workspace) {
    const repo = findRepo(policy, workspace.repoId);
    const gitDir = await enrolledRepo(policy, repo);
    if ("current" in workspace) current = await workerCurrentCheckout(repo, workspace.subdir, gitDir);
    else await boundWorkspace(repo, workspace);
    gitScope = { repoId: repo.id, repoRoot: repo.cwd, gitDir };
  } else {
    // Enrollment-wide inventory still validates all its registered checkouts.
    for (const repo of repos) await enrolledRepo(policy, repo);
  }
  const scope = directory ?? gitScope;
  if (scope && lstatSync(join(stateDir, "worker.sqlite"), { throwIfNoEntry: false })) {
    const service = new WorkerService(policy);
    try { await service.reap(policy.pathPlacement ? undefined : gitScope); }
    finally { service.close(); }
  }
  const occupancy = WorkerLedger.occupancy(policy);
  const checkoutBusy = scope && (scope.gitDir && checkoutClaimed(scope.gitDir) || WorkerLedger.workspaceBusy(policy, scope));
  const description = { workerId, platform, stateDir, repos, capacity, active: occupancy.length,
    ...(policy.direct && { transport: "direct" as const }),
    ...(policy.pathPlacement && { pathPlacement: true as const }), ...(directory && { directory: directory.directory }),
    ...(current && { workspace: current }), ...(checkoutBusy && { checkoutBusy: true as const }) };
  // Publish identities only as a complete snapshot of the same count. If the
  // full inventory would exceed the wire frame, keep count-only semantics.
  const scoped = { ...description, occupancy };
  return workspace && (directory || !occupancy.some(ref => "directory" in ref))
    && Buffer.byteLength(JSON.stringify({ ok: true, value: scoped })) <= WORKER_HEADER_BYTES ? scoped : description;
}

class WorkerService {
  readonly #policy: WorkerPolicy;
  readonly #ledger: WorkerLedger;

  constructor(policy: WorkerPolicy) {
    this.#policy = policy;
    this.#ledger = new WorkerLedger(policy);
  }

  close(): void { this.#ledger.close(); }

  #lane(ref: WorkerLaneRef): WorkerLane {
    const paths = workerPaths(this.#policy, ref.laneId);
    if ("directory" in ref) {
      if (!this.#policy.pathPlacement) throw new WorkerRefusal("This worker did not authorize direct path placement");
      const owner = workerScratchLaneId(ref.directory.requested);
      if (owner && owner !== ref.laneId) throw new WorkerRefusal("Empty workspace belongs to another lane");
      return { ref, paths };
    }
    return { ref, paths, repo: findRepo(this.#policy, ref.repoId) };
  }

  #receipt(lane: WorkerLane): WorkerReceipt | null {
    const { ref } = lane;
    const current = this.#ledger.get(ref.laneId);
    if (current) {
      const same = "repo" in lane
        ? "repoId" in current && current.repoId === lane.ref.repoId && current.revision === lane.ref.revision
          && current.subdir === lane.ref.subdir && current.repoRoot === lane.repo.cwd && current.workerCheckout === lane.ref.workerCheckout
        : "directory" in current && isDeepStrictEqual(current.directory, lane.ref.directory);
      if (!same) throw new WorkerRefusal("Worker lane has a different durable checkout binding");
    }
    if (current && ref.generation < current.generation) throw new WorkerRefusal("Worker lane generation is stale");
    return current;
  }

  #matchesDirectoryBinding(binding: WorkerDirectoryBinding, receipt: WorkerReceipt,
    exit?: Pick<WorkerProbe, "exitGeneration" | "sessionId">): boolean {
    if (!("directory" in receipt) || !isDeepStrictEqual(binding.directory, receipt.directory)
      || binding.repoRoot !== receipt.repoRoot) return false;
    if (binding.gitDir === receipt.gitDir && binding.checkoutIdentity === receipt.checkoutIdentity
      && isDeepStrictEqual(binding.gitMetadata, receipt.gitMetadata)) return true;
    // Only a clean reopen can acquire the first Git binding of a managed scratch lane.
    const localGit = join(binding.directory.cwd, ".git");
    return receipt.phase === "released" && exit?.exitGeneration === receipt.generation
      && receipt.sessionId !== null && exit.sessionId === receipt.sessionId
      && workerScratchLaneId(binding.directory.requested) === receipt.laneId
      && receipt.gitDir === undefined && receipt.gitMetadata === undefined && receipt.checkoutIdentity === undefined
      && binding.repoRoot === binding.directory.cwd && binding.gitDir === localGit && binding.gitMetadata?.path === localGit;
  }

  async reap(scope?: GitLeaseScope): Promise<void> {
    for (const receipt of this.#ledger.active()) {
      if (scope && (!("repoId" in receipt) || scope.repoId !== receipt.repoId
        || scope.repoRoot !== receipt.repoRoot || scope.gitDir !== receipt.gitDir)) continue;
      if ("repoId" in receipt
        ? !this.#policy.repos.some(repo => repo.id === receipt.repoId && repo.cwd === receipt.repoRoot) : !this.#policy.pathPlacement) continue;
      try { await inspectWorkerHost(this.#ledger, workerPaths(this.#policy, receipt.laneId), receipt, false); }
      catch (error) {
        if (!(error instanceof Error)) throw error;
        // A refused inspection does not free an unverified reservation.
        // Checkout-only retirement may already have committed before refusal.
      }
    }
  }

  async probe(ref: WorkerLaneRef, reconcile = false): Promise<WorkerProbe> {
    const lane = this.#lane(ref);
    const observed = this.#receipt(lane);
    const inspection = await inspectWorkerHost(this.#ledger, lane.paths, observed);
    const { exitGeneration, ...probe } = inspection;
    // Do not claim ownership or absence for a newer generation unless the current
    // resident was positively released and no different attempt raced this probe.
    if (this.#receipt(lane)?.attempt !== observed?.attempt ||
      (observed && observed.generation < ref.generation && (probe.socket || probe.pidAlive || probe.ownerAlive)))
      return { ...probe, uncertain: true, pid: null, sessionId: null };
    const absent = !probe.uncertain && !probe.socket && !probe.pidAlive && !probe.ownerAlive && probe.pid === null;
    const sealed = absent && this.#ledger.confirmRelease(ref, "repo" in lane ? lane.repo.cwd : lane.ref.directory.cwd, { observed, reconcile });
    let reopenActive: number | undefined;
    const released = this.#receipt(lane);
    // Released with an exact readable session is also valid after an attempt
    // that reached no Host. It does not manufacture an exitGeneration for it.
    if (sealed && released?.phase === "released" && released.attempt === observed?.attempt
      && probe.sessionId && released.sessionId === probe.sessionId
      && ("directory" in released || released.checkoutIdentity)) {
      try {
        let workspace: WorkerReceipt | WorkerDirectoryBinding | undefined;
        if ("repo" in lane && "repoId" in released && released.checkoutIdentity) {
          if (await enrolledRepo(this.#policy, lane.repo) === released.gitDir) {
            await boundWorkspace(lane.repo, lane.ref, { gitDir: released.gitDir, checkoutIdentity: released.checkoutIdentity });
            workspace = released;
          }
        } else if (!("repo" in lane)) {
          const directory = await workerDirectoryBinding(this.#policy, lane.ref.directory);
          if (this.#matchesDirectoryBinding(directory, released, inspection)) {
            const project = released.memory?.project;
            const checkout = project && await workerDirectoryMemoryCheckout(lane.ref.directory.cwd, directory);
            if (!project || isDeepStrictEqual(checkout?.project, project)) workspace = directory;
          }
        }
        if (workspace) {
          // Capacity is shared even by disjoint workspaces on a path-enabled worker.
          if (this.#policy.pathPlacement) await this.reap();
          const current = this.#receipt(lane);
          const active = this.#ledger.active().length;
          if (current?.attempt === released.attempt && current.phase === "released" && active < this.#policy.capacity
            && (!workspace.gitDir || !checkoutClaimed(workspace.gitDir)) && !WorkerLedger.workspaceBusy(this.#policy, workspace))
            reopenActive = active;
        }
      } catch (error) {
        if (!(error instanceof WorkerRefusal)) throw error;
        // Exit is independent of checkout readiness; keep its proof intact.
      }
    }
    const freshMemory = process.env[WORKER_MEMORY_WIRE_ENV] === "1" && absent && !probe.sessionFile && !sealed;
    let memoryProject: WorkerProbe["memoryProject"];
    if (freshMemory && "directory" in ref && !observed && !workerScratchLaneId(ref.directory.requested)) {
      try {
        const binding = await workerDirectoryBinding(this.#policy, ref.directory);
        const checkout = await workerDirectoryMemoryCheckout(ref.directory.cwd, binding);
        if (!this.#receipt(lane)) memoryProject = checkout?.project;
      } catch (error) {
        if (!(error instanceof Error)) throw error;
      }
    }
    const memoryLaunch = freshMemory && ("repoId" in ref ? !ref.workerCheckout : memoryProject !== undefined);
    return { ...probe, ...(sealed && { sealedGeneration: ref.generation }),
      ...(sealed && exitGeneration === ref.generation && { exitGeneration }),
      ...(reopenActive !== undefined && { reopenActive }),
      ...(memoryLaunch && { memoryLaunchVersion: 1 }),
      ...(memoryProject && { memoryProject }),
      ...(!probe.uncertain && probe.socket && observed?.generation === ref.generation
        && observed.privateMemoryPrepared && observed.memory?.file && { memoryPreparedVersion: 1 }) };
  }

  async open(ref: WorkerLaneRef, launch: WorkerLaunch): Promise<{ pid: number }> {
    const lane = this.#lane(ref);
    const preset = launch.modelPreset;
    const launchDigest = createHash("sha256").update(JSON.stringify([launch.model, launch.subagentConcurrency,
      preset?.name, preset?.preset.defaultThinkingLevel, Object.entries(preset?.preset.modelRoles ?? {}).sort(),
      ...(launch.memorySync ? [true] : []),
      ...(launch.memoryProject ? [launch.memoryProject.repoId, launch.memoryProject.subdir] : [])])).digest("hex");
    const observed = this.#receipt(lane);
    if (observed?.generation === ref.generation) {
      if (observed.launchDigest !== launchDigest)
        throw new WorkerRefusal("Worker lane generation was opened with different launch settings");
      const probe = await this.probe(ref);
      if (!probe.uncertain && probe.socket && probe.pidAlive && probe.ownerAlive && probe.pid !== null)
        return { pid: probe.pid };
      throw new WorkerRefusal("Worker lane generation has no verified live Host; it cannot reopen");
    }
    await this.reap();
    const previous = this.#receipt(lane);
    if (previous?.phase === "checkout-released")
      throw new WorkerRefusal("Worker checkout was released, but the original journal remains unverified and cannot reopen");
    if (observed?.attempt !== previous?.attempt || (previous && previous.phase !== "released"))
      throw new WorkerRefusal("Worker lane has a resident or uncertain launch");
    if (previous && ref.generation <= previous.generation)
      throw new WorkerRefusal("Worker does not reopen a previous lane generation");
    const selected = "repo" in lane ? join(lane.repo.cwd, lane.ref.subdir) : lane.ref.directory.cwd;
    const directory = "repo" in lane ? null : await workerDirectoryBinding(this.#policy, lane.ref.directory);
    const gitBinding = "repo" in lane ? { repoRoot: lane.repo.cwd, gitDir: await enrolledRepo(this.#policy, lane.repo) } : null;
    const binding = gitBinding ?? directory;
    if (!binding) throw new WorkerRefusal("No worker workspace binding");
    const { repoRoot, gitDir } = binding;
    const initial = await readWorkerFiles(lane.paths, previous?.journalDirectory);
    const absence = absentWorkerHost(initial, previous);
    if (previous && (directory ? !this.#matchesDirectoryBinding(directory, previous, absence) : previous.gitDir !== gitDir))
      throw new WorkerRefusal("Worker checkout metadata or directory binding changed");
    if (absence.uncertain) throw new WorkerRefusal("Worker lane has an unverified socket or journal");
    if (launch.memorySync && "repoId" in ref && ref.workerCheckout)
      throw new WorkerRefusal("Worker-current placement does not authorize synchronization of a different workspace's memory");
    if (launch.memorySync && "directory" in ref && workerScratchLaneId(ref.directory.requested))
      throw new WorkerRefusal("An empty workspace does not authorize project memory synchronization");
    if (launch.memorySync && process.env[WORKER_MEMORY_WIRE_ENV] !== "1")
      throw new WorkerRefusal("Worker memory is not supported by this transport");
    if (launch.memorySync && initial.session && !previous?.memory)
      throw new WorkerRefusal("Worker memory cannot redirect an existing native session");
    const memoryProject = previous?.memory?.project ?? launch.memoryProject;
    if (launch.memoryProject && previous?.memory && !isDeepStrictEqual(launch.memoryProject, previous.memory.project))
      throw new WorkerRefusal("Worker memory project does not match its original binding");
    const memoryKey = previous?.memory?.key ?? (launch.memorySync ? crypto.randomUUID() : undefined);
    // Commit admission before reserving the checkout, publishing any session
    // artifacts, or starting the stock OMP process.
    const launchBinding = { launchDigest, ...(previous?.memory && { memory: previous.memory }) };
    let reservation: Extract<WorkerReceipt, { phase: "reserved" }>;
    if ("directory" in ref && directory) reservation = this.#ledger.reserve(ref, { ...directory, ...launchBinding }, previous);
    else if ("repoId" in ref && gitBinding) reservation = this.#ledger.reserve(ref, { ...gitBinding, ...launchBinding }, previous);
    else throw new WorkerRefusal("No worker workspace binding");
    const continuation = gitDir && previous?.phase === "released" && previous.sessionId && previous.checkoutIdentity
      ? { gitDir, checkoutIdentity: previous.checkoutIdentity } : undefined;
    let cwd = selected;
    let target: Awaited<ReturnType<typeof workerLaunchProfile>>;
    let managedSuperkitPath: string;
    let directoryMemory: Awaited<ReturnType<typeof workerDirectoryMemoryCheckout>>;
    try {
      if (gitDir) reserveCheckout({ gitDir, attempt: reservation.attempt });
      const checkoutIdentity = gitDir && workerCheckoutIdentity(repoRoot, gitDir, selected);
      if (reservation.checkoutIdentity && reservation.checkoutIdentity !== checkoutIdentity)
        throw new WorkerRefusal("Worker continuation no longer matches the original checkout directories");
      if ("repo" in lane) {
        cwd = await boundWorkspace(lane.repo, lane.ref, continuation);
        if (!lane.ref.workerCheckout && !continuation) await assertWorkerGitStartup(lane.repo);
      }
      target = await workerLaunchProfile(this.#policy, cwd, process.env, directory?.repoRoot);
      managedSuperkitPath = await workerManagedSuperkitPath(directory
        ? [...this.#policy.repos, { cwd: directory.repoRoot }] : this.#policy.repos);
      if (!target.profile.nativeProfile)
        await requireWorkerStartupFlags(target.executable, this.#policy.stateDir, target.env);
      if (absentWorkerHost(await readWorkerFiles(lane.paths, reservation.journalDirectory), reservation).uncertain)
        throw new WorkerRefusal("Worker socket or journal changed before launch");
      privateWorkerDirectory(dirname(lane.paths.socketPath), true);
      privateWorkerDirectory(dirname(dirname(lane.paths.sessionFile)), true);
      // Authorize stock-created modes only after establishing custody of a
      // new private namespace, before either SDK preparation or OMP opens it.
      const journal = prepareWorkerJournalDirectory(lane.paths, reservation.journalDirectory);
      let pin = directory?.checkoutIdentity;
      if (directory) {
        const verified = await workerDirectoryBinding(this.#policy, directory.directory);
        if (!this.#matchesDirectoryBinding(verified, reservation))
          throw new WorkerRefusal("Worker directory changed before launch");
        if (memoryProject) {
          directoryMemory = await workerDirectoryMemoryCheckout(cwd, verified);
          if (!directoryMemory || !isDeepStrictEqual(directoryMemory.project, memoryProject))
            throw new WorkerRefusal("Worker directory does not match the nominated memory project");
        }
      } else if ("repo" in lane && gitDir) {
        if (continuation || lane.ref.workerCheckout) await boundWorkspace(lane.repo, lane.ref, continuation);
        if (!checkoutIdentity || workerCheckoutIdentity(repoRoot, gitDir, cwd) !== checkoutIdentity
          || lane.ref.workerCheckout && checkoutIdentity !== lane.ref.workerCheckout)
          throw new WorkerRefusal("Worker checkout directories changed before launch");
        pin = checkoutIdentity;
      }
      if (pin !== reservation.checkoutIdentity || journal && !reservation.journalDirectory) {
        const prepared = { ...reservation, checkoutIdentity: pin, ...(journal && { journalDirectory: journal }) };
        if (!this.#ledger.transition(reservation, prepared)) throw new WorkerRefusal("Worker launch reservation is no longer current");
        reservation = prepared;
      }
    } catch (error) {
      this.#ledger.retire(reservation);
      throw error;
    }
    let launching = { ...reservation, phase: "launching" } as const;
    let launchFenced = false;
    try {
      const { memorySync: _memorySync, memoryProject: _memoryProject, ...hostLaunch } = launch;
      const memoryCheckout = "repoId" in ref && gitDir
        ? { repoRoot, gitDir, repoId: ref.repoId, revision: ref.revision, subdir: ref.subdir } : directoryMemory;
      const checkoutPin = workerCheckoutPin(launching);
      // The helper copies from the admitted cwd identity, never one sampled
      // from the same pathname after preparation or native startup.
      const workerResultWorkspace = checkoutPin ? undefined : launching.checkoutIdentity?.split("/")[2];
      const { pid } = await startHost({
        ...hostLaunch, cwd, command: [target.executable], socketPath: lane.paths.socketPath,
        sessionFile: lane.paths.sessionFile, logPath: lane.paths.logPath,
        extensionPath: fileURLToPath(new URL("../lane-extension.ts", import.meta.url)),
        worker: { ...target.profile, managedSuperkitPath,
          ...(memoryKey && memoryCheckout && { memory: { key: memoryKey, previous: previous?.memory, checkout: memoryCheckout } }) },
        ...(checkoutPin ? { workerCheckoutPin: checkoutPin } : { workerResultWorkspace }),
        env: { ...target.env, OMP_SUPERAGENT_ROLE: "lane", OMP_SUPERAGENT_LANE: launching.laneId,
          [WORKER_ATTEMPT_ENV]: launching.attempt, [WORKER_SESSION_ENV]: launching.sessionId ?? "" },
      }, memory => {
        if (memory) launching = { ...launching, memory, privateMemoryPrepared: true };
        if (!this.#ledger.transition(reservation, launching)) throw new WorkerRefusal("Worker launch reservation is no longer current");
        launchFenced = true;
      });
      const probe = await inspectWorkerHost(this.#ledger, lane.paths, launching);
      const actual = this.#ledger.get(ref.laneId);
      if (actual?.attempt !== launching.attempt || actual.phase !== "live" || actual.identity.pid !== pid ||
        !probe.socket || probe.uncertain || probe.pid !== pid)
        throw new WorkerRefusal("Stock worker Host did not confirm the reserved launch identity");
      return { pid };
    } catch (error) {
      if (!launchFenced) {
        this.#ledger.retire(reservation);
        throw new WorkerRefusal("Worker Host preflight failed before session preparation; no Host was launched", { cause: error });
      }
      if (this.#ledger.retire(launching, { unspawnedError: error }))
        throw new WorkerRefusal("Worker Host launch failed before spawning its owner; the original journal remains unverified and cannot reopen", { cause: error });
      if (error instanceof WorkerRefusal) throw error;
      throw new WorkerRefusal("Stock worker Host launch is unresolved; inspect the private worker log and probe the same generation", { cause: error });
    }
  }

  /** Verify against an already live, attested native session. Never launch, reconcile or copy bytes. */
  async verify(ref: WorkerLaneRef, sessionId: string, check: WorkspaceCheck) {
    const lane = this.#lane(ref);
    const receipt = this.#receipt(lane);
    if (receipt?.phase !== "live" || receipt.generation !== ref.generation || receipt.identity.sessionId !== sessionId)
      throw new WorkerRefusal("No matching live worker session for verification");
    const cwd = "directory" in receipt ? receipt.directory.cwd : join(receipt.repoRoot, receipt.subdir);
    const attest = async () => {
      const files = await readWorkerFiles(lane.paths, receipt.journalDirectory);
      await attestWorkerHost(lane.paths, files, receipt);
      const current = this.#receipt(lane);
      if (current?.phase !== "live" || current.attempt !== receipt.attempt ||
        ("directory" in receipt ? workerDirectoryIdentity(cwd) !== receipt.directory.identity :
          workerCheckoutIdentity(receipt.repoRoot, receipt.gitDir, cwd) !== receipt.checkoutIdentity))
        throw new WorkerRefusal("Worker workspace changed during verification");
    };
    await attest();
    const { agentDir, dataDir, sessionsDir } = sdkNativeProfilePaths();
    const proof = await proveWorkspace(check, cwd, [this.#policy.stateDir, agentDir, dataDir, sessionsDir],
      "repoId" in receipt ? receipt.repoId : undefined);
    await attest();
    return proof;
  }

  async attach(ref: WorkerLaneRef): Promise<AttachPermit> {
    const lane = this.#lane(ref);
    const observed = this.#receipt(lane);
    if (observed?.generation !== ref.generation) throw new WorkerRefusal("No worker launch receipt for this generation");
    const probe = await inspectWorkerHost(this.#ledger, lane.paths, observed, observed.phase === "launching");
    const receipt = this.#receipt(lane);
    if (receipt?.attempt !== observed.attempt || receipt.phase !== "live" ||
      !probe.socket || !probe.pidAlive || !probe.ownerAlive)
      throw new WorkerRefusal("Worker lane does not have an attachable native Host");
    const files = await readWorkerFiles(lane.paths, receipt.journalDirectory);
    if (!files.session) throw new WorkerRefusal("No owned worker socket/journal/checkout");
    const { pid, ownerPid, sessionId, sessionFile, ...identity } = await attestWorkerHost(lane.paths, files, receipt);
    const { socketPath } = lane.paths;
    const socket = exactInode(socketPath, identity);
    const journal = exactInode(sessionFile, files.session);
    const current = this.#receipt(lane);
    if (current?.phase !== "live" || current.generation !== ref.generation || current.attempt !== receipt.attempt)
      throw new WorkerRefusal("Worker lane changed before attach");
    const checkoutPin = workerCheckoutPin(current);
    return { generation: receipt.generation, workerAttempt: receipt.attempt,
      socketPath, sessionFile, sessionId, pid, ownerPid, socket, journal,
      ...(receipt.journalDirectory && { journalDirectory: receipt.journalDirectory }),
      ...(checkoutPin && { checkoutPin }) };
  }
}

/** A bounded admission step; only the native worker transport receives post-header bytes. */
export async function prepareWorker(policy: WorkerPolicy, header: Buffer): Promise<WorkerPreparation> {
  let service: WorkerService | undefined;
  try {
    const request = parseWorkerRequest(header);
    const bound = parseWorkerPolicy(policy);
    if (request.op !== "describe" && request.workerId !== bound.workerId)
      throw new WorkerRefusal("Worker request names a different enrollment");
    validateStorage(bound);
    if (request.op === "describe")
      return { kind: "reply", reply: { ok: true, value: await describeWorker(bound, request.workspace) } };
    if (request.op === "allocate-empty") {
      const directory = allocateWorkerScratch(bound, request.laneId);
      return { kind: "reply", reply: { ok: true, value: await describeWorker(bound, { directory }) } };
    }
    service = new WorkerService(bound);
    switch (request.op) {
      case "verify": return { kind: "reply", reply: { ok: true,
        value: await service.verify(request.ref, request.sessionId, request.check) } };
      case "probe": return { kind: "reply", reply: { ok: true, value: await service.probe(request.ref, request.reconcile) } };
      case "open": return { kind: "reply", reply: { ok: true, value: await service.open(request.ref, request.launch) } };
      case "attach": return { kind: "attach", ...await service.attach(request.ref) };
      default: {
        request satisfies never;
        throw new WorkerRefusal("Invalid worker request");
      }
    }
  } catch (error) {
    return { kind: "reply", reply: { ok: false,
      error: error instanceof WorkerRefusal ? error.message : "Worker could not verify the operation" } };
  } finally { service?.close(); }
}
