import { createHash } from "node:crypto";
import { lstatSync, realpathSync, statSync, type Stats } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { startHost } from "../omp/host";
import { boundWorkspace, enrolledRepo, privateWorkerDirectory, reserveCheckout, workerCheckoutIdentity } from "./worker-checkout";
import { workerProjectIdentity } from "./worker-repository";
import { absentWorkerHost, attestWorkerHost, inspectWorkerHost, prepareWorkerJournalDirectory, readWorkerFiles,
  WORKER_ATTEMPT_ENV, WORKER_SESSION_ENV, workerPaths } from "./worker-host";
import { WorkerLedger, type WorkerJournalDirectory, type WorkerReceipt } from "./worker-ledger";
import { directWorkerEnvironment } from "./worker-direct";
import { WORKER_MEMORY_WIRE_ENV } from "./worker-memory-storage";
import { assertWorkerGitStartup, requireWorkerStartupFlags, workerLaunchProfile, workerManagedUlwPath } from "./worker-profile";
import { parseWorkerPolicy, parseWorkerRequest, WorkerRefusal } from "./worker-request";
import { isDirectWorkspace, type WorkerDescription, type WorkerLaneRef, type WorkerLaunch, type WorkerPolicy, type WorkerProbe,
  type WorkerRepo, type WorkerRepoLaneRef, type WorkerWorkspace } from "./worker-wire";

type WorkerLane = {
  readonly ref: WorkerRepoLaneRef;
  readonly repo: WorkerRepo;
  readonly paths: ReturnType<typeof workerPaths>;
  /** A direct worker directory: no enrolled checkout, Git pin or startup isolation. */
  readonly direct: boolean;
};
type WorkerFileIdentity = Pick<Stats, "dev" | "ino">;
type AttachPermit = {
  readonly generation: number; readonly workerAttempt: string;
  readonly socketPath: string; readonly sessionFile: string; readonly sessionId: string;
  readonly pid: number; readonly ownerPid: number;
  readonly socket: { readonly dev: string; readonly ino: string };
  readonly journal: { readonly dev: string; readonly ino: string };
  readonly journalDirectory?: WorkerJournalDirectory;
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

/** A direct workspace's ledger identity is its requested absolute path. */
function directRepo(cwd: string): WorkerRepo {
  return { id: createHash("sha256").update(JSON.stringify(["directory", cwd])).digest("hex"), cwd };
}

/** Like a local lane: any existing directory the worker account can use, including uncommitted or project-configured trees. */
function directWorkspace(cwd: string): string {
  let real: string;
  try {
    const home = homedir();
    real = realpathSync(cwd === "~" ? home : cwd.startsWith("~/") ? join(home, cwd.slice(2)) : cwd);
    if (!statSync(real).isDirectory()) throw new WorkerRefusal("Worker directory is not a directory");
  } catch (error) {
    if (error instanceof WorkerRefusal) throw error;
    throw new WorkerRefusal("Worker directory does not exist or is not accessible");
  }
  return real;
}

/** Per-lane reservation directory: a direct directory may host several lanes, as locally. */
function directClaimDirectory(policy: WorkerPolicy, laneId: string): string {
  const claims = join(policy.stateDir, "claims");
  privateWorkerDirectory(claims, true);
  const path = join(claims, laneId);
  privateWorkerDirectory(path, true);
  return path;
}

function findRepo(policy: WorkerPolicy, repoId: string): WorkerRepo {
  const repo = policy.repos.find(candidate => candidate.id === repoId);
  if (!repo) throw new WorkerRefusal("Worker repository is not enrolled for this key");
  return repo;
}

async function describeWorker(policy: WorkerPolicy, workspace?: WorkerWorkspace): Promise<WorkerDescription> {
  const platform = process.platform;
  if (platform !== "linux" && platform !== "darwin") throw new WorkerRefusal("Unsupported worker platform");
  const { workerId, stateDir, repos, capacity } = policy;
  if (policy.direct) {
    if (workspace && !isDirectWorkspace(workspace)) throw new WorkerRefusal("A direct worker opens a directory, not an enrolled checkout");
    if (workspace) {
      directWorkspace(workspace.cwd);
      if (lstatSync(join(stateDir, "worker.sqlite"), { throwIfNoEntry: false })) {
        const service = new WorkerService(policy);
        try { await service.reap(); }
        finally { service.close(); }
      }
    }
    return { workerId, platform, stateDir, repos: [], capacity, active: WorkerLedger.count(policy), transport: "direct" };
  }
  if (workspace && isDirectWorkspace(workspace)) throw new WorkerRefusal("Worker directory placement requires a direct worker");
  if (workspace) {
    const repo = findRepo(policy, workspace.repoId);
    const gitDir = await enrolledRepo(policy, repo);
    await boundWorkspace(repo, workspace);
    if (lstatSync(join(stateDir, "worker.sqlite"), { throwIfNoEntry: false })) {
      const service = new WorkerService(policy);
      try { await service.reap({ repoId: repo.id, repoRoot: repo.cwd, gitDir }); }
      finally { service.close(); }
    }
  } else {
    // Enrollment-wide inventory still validates all its registered checkouts.
    for (const repo of repos) await enrolledRepo(policy, repo);
  }
  return { workerId, platform, stateDir, repos, capacity, active: WorkerLedger.count(policy) };
}

class WorkerService {
  readonly #policy: WorkerPolicy;
  readonly #ledger: WorkerLedger;

  constructor(policy: WorkerPolicy) {
    this.#policy = policy;
    this.#ledger = new WorkerLedger(policy);
  }

  close(): void { this.#ledger.close(); }

  #lane(request: WorkerLaneRef): WorkerLane {
    const paths = workerPaths(this.#policy, request.laneId);
    if (isDirectWorkspace(request)) {
      if (!this.#policy.direct) throw new WorkerRefusal("Worker directory placement requires a direct worker");
      const repo = directRepo(request.cwd);
      return { ref: { laneId: request.laneId, generation: request.generation, repoId: repo.id, revision: "", subdir: "" },
        repo, paths, direct: true };
    }
    if (this.#policy.direct) throw new WorkerRefusal("A direct worker opens a directory, not an enrolled checkout");
    return { ref: request, repo: findRepo(this.#policy, request.repoId), paths, direct: false };
  }

  #receipt({ ref, repo }: WorkerLane): WorkerReceipt | null {
    const current = this.#ledger.get(ref.laneId);
    if (current && (current.repoId !== ref.repoId || current.revision !== ref.revision
      || current.subdir !== ref.subdir || current.repoRoot !== repo.cwd))
      throw new WorkerRefusal("Worker lane has a different durable checkout binding");
    if (current && ref.generation < current.generation) throw new WorkerRefusal("Worker lane generation is stale");
    return current;
  }

  async reap(scope?: Pick<WorkerReceipt, "repoId" | "repoRoot" | "gitDir">): Promise<void> {
    for (const receipt of this.#ledger.active()) {
      if (scope && (scope.repoId !== receipt.repoId || scope.repoRoot !== receipt.repoRoot || scope.gitDir !== receipt.gitDir)) continue;
      if (!this.#policy.direct && !this.#policy.repos.some(repo => repo.id === receipt.repoId && repo.cwd === receipt.repoRoot)) continue;
      try { await inspectWorkerHost(this.#ledger, workerPaths(this.#policy, receipt.laneId), receipt, false); }
      catch (error) {
        if (!(error instanceof Error)) throw error;
        // A refused inspection does not free an unverified reservation.
        // Checkout-only retirement may already have committed before refusal.
      }
    }
  }

  async probe(request: WorkerLaneRef, reconcile = false): Promise<WorkerProbe> {
    const lane = this.#lane(request);
    const { ref } = lane;
    const observed = this.#receipt(lane);
    const { exitGeneration, memorySyncVersion, ...probe } = await inspectWorkerHost(this.#ledger, lane.paths, observed);
    // Do not claim ownership or absence for a newer generation unless the current
    // resident was positively released and no different attempt raced this probe.
    if (this.#receipt(lane)?.attempt !== observed?.attempt ||
      (observed && observed.generation < ref.generation && (probe.socket || probe.pidAlive || probe.ownerAlive)))
      return { ...probe, uncertain: true, pid: null, sessionId: null };
    const absent = !probe.uncertain && !probe.socket && !probe.pidAlive && !probe.ownerAlive && probe.pid === null;
    const sealed = absent && this.#ledger.confirmRelease(ref, lane.repo.cwd, { observed, reconcile });
    let reopenActive: number | undefined;
    const released = this.#receipt(lane);
    // Released with an exact readable session is also valid after an attempt
    // that reached no Host. It does not manufacture an exitGeneration for it.
    if (sealed && released?.phase === "released" && released.attempt === observed?.attempt
      && probe.sessionId && released.sessionId === probe.sessionId && lane.direct) {
      // A direct directory has no checkout pin to re-attest, just as a local lane reopens its cwd.
      try {
        directWorkspace(lane.repo.cwd);
        const active = this.#ledger.active().length;
        if (this.#receipt(lane)?.attempt === released.attempt && active < this.#policy.capacity) reopenActive = active;
      } catch (error) { if (!(error instanceof WorkerRefusal)) throw error; }
    } else if (sealed && released?.phase === "released" && released.attempt === observed?.attempt
      && probe.sessionId && released.sessionId === probe.sessionId
      && released.checkoutIdentity) {
      try {
        if (await enrolledRepo(this.#policy, lane.repo) === released.gitDir) {
          await boundWorkspace(lane.repo, ref, { gitDir: released.gitDir, checkoutIdentity: released.checkoutIdentity });
          const current = this.#receipt(lane);
          const active = this.#ledger.active().length;
          if (current?.attempt === released.attempt && current.phase === "released" && active < this.#policy.capacity)
            reopenActive = active;
        }
      } catch (error) {
        if (!(error instanceof WorkerRefusal)) throw error;
        // Exit is independent of checkout readiness; keep its proof intact.
      }
    }
    const memoryLaunch = process.env[WORKER_MEMORY_WIRE_ENV] === "1" && absent && !probe.sessionFile && !sealed;
    return { ...probe, ...(sealed && { sealedGeneration: ref.generation }),
      ...(sealed && exitGeneration === ref.generation && { exitGeneration }),
      ...(reopenActive !== undefined && { reopenActive }),
      ...(memoryLaunch && { memoryLaunchVersion: 1 }),
      ...(!probe.uncertain && probe.socket && observed?.generation === ref.generation
        && observed.privateMemoryPrepared && observed.memory?.proof && { memoryPreparedVersion: 1 }),
      ...(memorySyncVersion === 1 && observed?.generation === ref.generation && { memorySyncVersion }) };
  }

  async open(request: WorkerLaneRef, launch: WorkerLaunch): Promise<{ pid: number }> {
    const lane = this.#lane(request);
    const { ref } = lane;
    const preset = launch.modelPreset;
    const launchDigest = createHash("sha256").update(JSON.stringify([launch.model, launch.subagentConcurrency,
      preset?.name, preset?.preset.defaultThinkingLevel, Object.entries(preset?.preset.modelRoles ?? {}).sort(),
      ...(launch.memorySync ? [true] : []), ...(launch.memoryProject ? [launch.memoryProject.repoId, launch.memoryProject.subdir] : [])]))
      .digest("hex");
    const observed = this.#receipt(lane);
    if (observed?.generation === ref.generation) {
      if (observed.launchDigest !== launchDigest)
        throw new WorkerRefusal("Worker lane generation was opened with different launch settings");
      const probe = await this.probe(request);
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
    const gitDir = lane.direct ? directClaimDirectory(this.#policy, ref.laneId) : await enrolledRepo(this.#policy, lane.repo);
    if (previous && previous.gitDir !== gitDir) throw new WorkerRefusal("Worker checkout metadata directory changed");
    const initial = await readWorkerFiles(lane.paths, previous?.journalDirectory);
    if (absentWorkerHost(initial, previous).uncertain) throw new WorkerRefusal("Worker lane has an unverified socket or journal");
    if (launch.memorySync && process.env[WORKER_MEMORY_WIRE_ENV] !== "1")
      throw new WorkerRefusal("Worker memory is not supported by this transport");
    if (launch.memorySync && initial.session && !previous?.memory)
      throw new WorkerRefusal("Worker memory cannot redirect an existing native session");
    // A direct directory shares memory only while it is a checkout of HEAD's project:
    // the same network origin and path inside it, whatever its revision or edits.
    // Without that proof the lane runs like any direct lane, with its native memory.
    let directProject: Awaited<ReturnType<typeof workerProjectIdentity>> = null;
    if (lane.direct && (launch.memorySync || previous?.memory)) {
      const expected = previous?.memory?.project ?? launch.memoryProject;
      const observed = await workerProjectIdentity(directWorkspace(lane.repo.cwd));
      if (expected && observed?.repoId === expected.repoId && observed.subdir === expected.subdir) directProject = observed;
      else if (previous?.memory)
        throw new WorkerRefusal("Worker memory cannot resume: the directory is no longer the project its private bank was proven for");
    }
    const memoryKey = previous?.memory?.key ?? (launch.memorySync && (!lane.direct || directProject) ? crypto.randomUUID() : undefined);
    // Commit admission before reserving the checkout, publishing any session
    // artifacts, or starting the stock OMP process.
    let reservation = this.#ledger.reserve(ref, { repoRoot: lane.repo.cwd, gitDir, launchDigest,
      ...(previous?.memory && { memory: previous.memory }) }, previous);
    const continuation = previous?.phase === "released" && previous.sessionId && previous.checkoutIdentity
      ? { gitDir, checkoutIdentity: previous.checkoutIdentity } : undefined;
    const selected = join(lane.repo.cwd, ref.subdir);
    let cwd: string;
    let host: Pick<Parameters<typeof startHost>[0], "command" | "env" | "worker" | "privateMemory">;
    if (lane.direct) {
      // Launch like a local lane on this machine: the account's own native
      // profile, project configuration and environment, in the requested directory.
      try {
        reserveCheckout(reservation);
        cwd = directWorkspace(lane.repo.cwd);
        if (absentWorkerHost(await readWorkerFiles(lane.paths, reservation.journalDirectory), reservation).uncertain)
          throw new WorkerRefusal("Worker socket or journal changed before launch");
        privateWorkerDirectory(dirname(lane.paths.socketPath), true);
        privateWorkerDirectory(dirname(dirname(lane.paths.sessionFile)), true);
        const directory = prepareWorkerJournalDirectory(lane.paths, reservation.journalDirectory);
        if (directory && !reservation.journalDirectory) {
          const prepared = { ...reservation, journalDirectory: directory };
          if (!this.#ledger.transition(reservation, prepared)) throw new WorkerRefusal("Worker launch reservation is no longer current");
          reservation = prepared;
        }
        host = { command: this.#policy.command, env: directWorkerEnvironment(this.#policy),
          ...(memoryKey && directProject && { privateMemory: { key: memoryKey, previous: previous?.memory,
            checkout: { repoRoot: directProject.root, gitDir: join(directProject.root, ".git"),
              repoId: directProject.repoId, subdir: directProject.subdir, claim: gitDir } } }) };
      } catch (error) {
        this.#ledger.retire(reservation);
        throw error;
      }
    } else try {
      reserveCheckout(reservation);
      const checkoutIdentity = workerCheckoutIdentity(lane.repo.cwd, gitDir, selected);
      if (previous?.checkoutIdentity && previous.checkoutIdentity !== checkoutIdentity)
        throw new WorkerRefusal("Worker continuation no longer matches the original checkout directories");
      cwd = await boundWorkspace(lane.repo, ref, continuation);
      await assertWorkerGitStartup(lane.repo);
      const target = workerLaunchProfile(this.#policy, cwd);
      const managedUlwPath = await workerManagedUlwPath(this.#policy.repos);
      await requireWorkerStartupFlags(target.executable, this.#policy.stateDir, target.env);
      if (absentWorkerHost(await readWorkerFiles(lane.paths, reservation.journalDirectory), reservation).uncertain)
        throw new WorkerRefusal("Worker socket or journal changed before launch");
      privateWorkerDirectory(dirname(lane.paths.socketPath), true);
      privateWorkerDirectory(dirname(dirname(lane.paths.sessionFile)), true);
      // Authorize stock-created modes only after establishing custody of a
      // new private namespace, before either SDK preparation or OMP opens it.
      const directory = prepareWorkerJournalDirectory(lane.paths, reservation.journalDirectory);
      if (continuation) {
        await assertWorkerGitStartup(lane.repo);
        await boundWorkspace(lane.repo, ref, continuation);
      }
      const pin = checkoutIdentity && workerCheckoutIdentity(lane.repo.cwd, gitDir, cwd) === checkoutIdentity ? checkoutIdentity : null;
      if (previous?.checkoutIdentity && pin !== previous.checkoutIdentity)
        throw new WorkerRefusal("Worker checkout directories changed before launch");
      if ((pin && pin !== reservation.checkoutIdentity) || (directory && !reservation.journalDirectory)) {
        const prepared = { ...reservation, ...(pin && { checkoutIdentity: pin }), ...(directory && { journalDirectory: directory }) };
        if (!this.#ledger.transition(reservation, prepared)) throw new WorkerRefusal("Worker launch reservation is no longer current");
        reservation = prepared;
      }
      host = { command: [target.executable], env: target.env,
        worker: { ...target.profile, managedUlwPath,
          ...(memoryKey && { memory: { key: memoryKey, previous: previous?.memory,
            checkout: { repoRoot: lane.repo.cwd, gitDir, repoId: ref.repoId, revision: ref.revision, subdir: ref.subdir } } }) } };
    } catch (error) {
      this.#ledger.retire(reservation);
      throw error;
    }
    let launching = { ...reservation, phase: "launching" } as const;
    let preparingSession = false;
    try {
      const { memorySync: _memorySync, memoryProject: _memoryProject, ...hostLaunch } = launch;
      const { pid } = await startHost({
        ...hostLaunch, cwd, command: host.command, socketPath: lane.paths.socketPath,
        sessionFile: lane.paths.sessionFile, logPath: lane.paths.logPath,
        extensionPath: fileURLToPath(new URL("../lane-extension.ts", import.meta.url)),
        ...(host.worker && { worker: host.worker }),
        ...(host.privateMemory && { privateMemory: host.privateMemory }),
        env: { ...host.env, OMP_SUPERAGENT_ROLE: "lane", OMP_SUPERAGENT_LANE: launching.laneId,
          [WORKER_ATTEMPT_ENV]: launching.attempt, [WORKER_SESSION_ENV]: launching.sessionId ?? "" },
      }, memory => {
        if (memory) launching = { ...launching, memory, privateMemoryPrepared: true };
        if (!this.#ledger.transition(reservation, launching)) throw new WorkerRefusal("Worker launch reservation is no longer current");
        preparingSession = true;
      });
      const probe = await inspectWorkerHost(this.#ledger, lane.paths, launching);
      const actual = this.#ledger.get(ref.laneId);
      if (actual?.attempt !== launching.attempt || actual.phase !== "live" || actual.identity.pid !== pid ||
        !probe.socket || probe.uncertain || probe.pid !== pid)
        throw new WorkerRefusal("Stock worker Host did not confirm the reserved launch identity");
      return { pid };
    } catch (error) {
      if (!preparingSession) {
        this.#ledger.retire(reservation);
        throw new WorkerRefusal("Worker Host preflight failed before session preparation; no Host was launched", { cause: error });
      }
      if (error instanceof WorkerRefusal) throw error;
      throw new WorkerRefusal("Stock worker Host launch is unresolved; inspect the private worker log and probe the same generation", { cause: error });
    }
  }

  async attach(request: WorkerLaneRef): Promise<AttachPermit> {
    const lane = this.#lane(request);
    const { ref } = lane;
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
    return { generation: receipt.generation, workerAttempt: receipt.attempt,
      socketPath, sessionFile, sessionId, pid, ownerPid, socket, journal,
      ...(receipt.journalDirectory && { journalDirectory: receipt.journalDirectory }) };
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
    service = new WorkerService(bound);
    switch (request.op) {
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
