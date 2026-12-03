import { Database } from "bun:sqlite";
import { closeSync, constants, fstatSync, lstatSync, openSync } from "node:fs";
import { dirname, join } from "node:path";
import { Type, type Static, type TProperties } from "@sinclair/typebox/type";
import { Value } from "@sinclair/typebox/value";
import { workerOwnerWasNotSpawned } from "../omp/host";
import { releaseCheckout, workerCheckoutIdentity, workerDirectoryIdentity } from "./worker-checkout";
import { workerMemoryBinding, type WorkerMemoryBinding } from "./worker-memory-storage";
import { WorkerRefusal } from "./worker-request";
import { workerPathContains } from "./worker-trust";
import { workerCheckoutSchema, workerDirectorySchema, workerWorkspace, type WorkerDirectoryWorkspace,
  type WorkerGitWorkspace, type WorkerLaneRef, type WorkerPolicy } from "./worker-wire";

export const workerPid = Type.Integer({ minimum: 1, maximum: 0x7fffffff });
const sessionId = Type.String({ minLength: 1, maxLength: 512 });
const identityFields = {
  pid: workerPid,
  ownerPid: workerPid,
  sessionId,
  sessionFile: Type.String({ minLength: 1 }),
};
const identity = Type.Object({
  ...identityFields,
  dev: Type.Number(),
  ino: Type.Number(),
  memorySyncVersion: Type.Optional(Type.Literal(1)),
});
export const workerExit = Type.Object({
  ...identityFields,
  workerAttempt: Type.String(),
  code: Type.Union([Type.Integer(), Type.Null()]),
  signal: Type.Union([Type.String(), Type.Null()]),
  persisted: Type.Literal(true),
  observationsFlushed: Type.Literal(true),
});
export const workerReaped = Type.Object({
  pid: workerPid, ownerPid: workerPid, sessionFile: identityFields.sessionFile,
  workerAttempt: Type.String(), settledSessionId: Type.Optional(sessionId),
});

const journalDirectory = Type.Object({ dev: Type.String({ pattern: "^[0-9]+$" }), ino: Type.String({ pattern: "^[0-9]+$" }) });
export type WorkerJournalDirectory = Readonly<Static<typeof journalDirectory>>;
const receiptFields = {
  laneId: Type.String(),
  generation: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
  repoRoot: Type.String(),
  launchDigest: Type.String({ pattern: "^[0-9a-f]{64}$" }),
  attempt: Type.String({ pattern: "^[0-9a-f-]{36}$" }),
  launcherPid: workerPid,
  sessionId: Type.Union([sessionId, Type.Null()]),
  journalDirectory: Type.Optional(journalDirectory),
  checkoutIdentity: Type.Optional(Type.String({ pattern: "^[0-9]+:[0-9]+/[0-9]+:[0-9]+/[0-9]+:[0-9]+$" })),
  memory: Type.Optional(workerMemoryBinding),
  privateMemoryPrepared: Type.Optional(Type.Literal(true)),
};
function receiptVariants<Workspace extends TProperties>(workspace: Workspace) {
  const fields = { ...receiptFields, ...workspace };
  const strict = { additionalProperties: false };
  return Type.Union([
    Type.Object({ ...fields, phase: Type.Literal("reserved") }, strict),
    Type.Object({ ...fields, phase: Type.Literal("launching") }, strict),
    Type.Object({ ...fields, phase: Type.Literal("live"), identity }, strict),
    Type.Object({ ...fields, phase: Type.Literal("released"), exitVerified: Type.Optional(Type.Literal(true)) }, strict),
    Type.Object({ ...fields, phase: Type.Literal("checkout-released") }, strict),
  ]);
}

const gitReceipt = receiptVariants({
  repoId: Type.String(), revision: Type.String(), subdir: Type.String(),
  workerCheckout: Type.Optional(workerCheckoutSchema), gitDir: Type.String(),
});
const gitMetadata = Type.Object({ path: workerDirectorySchema.properties.cwd, identity: workerDirectorySchema.properties.identity },
  { additionalProperties: false });
const directoryReceipt = receiptVariants({
  directory: workerDirectorySchema, gitDir: Type.Optional(Type.String()), gitMetadata: Type.Optional(gitMetadata),
});
const receipt = Type.Union([gitReceipt, directoryReceipt]);
export type WorkerReceipt = Readonly<Static<typeof receipt>>;
export type WorkerIdentity = Readonly<Static<typeof identity>>;
type ReservedReceipt = Extract<WorkerReceipt, { phase: "reserved" }>;
type ReservationBinding = {
  readonly repoRoot: string;
  readonly gitDir?: string;
  readonly launchDigest: string;
  readonly checkoutIdentity?: string;
  readonly memory?: WorkerMemoryBinding;
};
type DirectoryReservationBinding = ReservationBinding & { readonly gitMetadata?: Static<typeof gitMetadata> };
type WorkspaceLease = Pick<ReservationBinding, "repoRoot" | "gitDir" | "checkoutIdentity">
  & (WorkerDirectoryWorkspace | Pick<WorkerGitWorkspace, "repoId">);
type Retirement = { readonly sessionId: string; readonly clean: boolean; readonly cleanup: () => void }
  | { readonly journalHeld: true; readonly cleanup: () => void }
  | { readonly unspawnedError: unknown };
type WorkerSeal = Readonly<Pick<WorkerGitWorkspace, "repoId" | "revision" | "subdir">> & {
  readonly generation: number;
  readonly repoRoot: string; readonly workerCheckout: string | null;
};
const occupied = "phase NOT IN ('released', 'checkout-released')";

function sealBinding(ref: WorkerLaneRef, repoRoot: string): Omit<WorkerSeal, "generation"> {
  // Preserve the old Git columns. An empty Git tuple marks a directory binding.
  if ("directory" in ref) {
    const { requested, cwd, identity } = ref.directory;
    // An absent generation has no metadata lease; pin the selected directory.
    return { repoRoot: cwd, repoId: "", revision: "", subdir: "", workerCheckout: JSON.stringify([requested, cwd, identity]) };
  }
  const { repoId, revision, subdir, workerCheckout } = ref;
  return { repoRoot, repoId, revision, subdir, workerCheckout: workerCheckout ?? null };
}

function sharesAncestor(identity: string, candidate: string): boolean {
  for (let path = candidate; ; path = dirname(path)) {
    if (workerDirectoryIdentity(path) === identity) return true;
    if (dirname(path) === path) return false;
  }
}

function conflictsWith(root: string, identity: string | undefined, candidates: readonly string[]): boolean {
  if (!identity) return true;
  for (const candidate of candidates) {
    const candidateIdentity = workerDirectoryIdentity(candidate);
    if (!candidateIdentity || workerPathContains(root, candidate) || workerPathContains(candidate, root)
      // realpath can preserve different spellings on a case-insensitive volume.
      || sharesAncestor(identity, candidate) || sharesAncestor(candidateIdentity, root)) return true;
  }
  // A moved or replaced root can now live below an otherwise unrelated path.
  // Do not declare the paths independent unless the active binding is still there.
  return workerDirectoryIdentity(root) !== identity;
}

function workspacesOverlap(workspace: WorkspaceLease, active: WorkerReceipt): boolean {
  // Exact Git placement keeps its registered repository and checkout lease semantics.
  if ("repoId" in workspace && "repoId" in active) return workspace.repoId === active.repoId;

  const [checkoutRoot, checkoutGit, checkoutCwd] = active.checkoutIdentity?.split("/") ?? [];
  const activeRoot = "directory" in active && !active.gitDir ? active.directory.identity : checkoutRoot;
  const candidates = workspace.gitDir ? [workspace.repoRoot, workspace.gitDir] : [workspace.repoRoot];
  if (conflictsWith(active.repoRoot, activeRoot, candidates)) return true;
  if (!active.gitDir) return false;
  const cwd = "directory" in active ? active.directory.cwd : join(active.repoRoot, active.subdir);
  return conflictsWith(active.gitDir, checkoutGit, candidates) || workerDirectoryIdentity(cwd) !== checkoutCwd
    || ("directory" in active && active.gitMetadata !== undefined
      && workerDirectoryIdentity(active.gitMetadata.path) !== active.gitMetadata.identity);
}

function decode(row: { readonly data: string } | null): WorkerReceipt | null {
  if (!row) return null;
  const value: unknown = JSON.parse(row.data);
  if (!Value.Check(receipt, value)) throw new WorkerRefusal("Worker launch ledger has an invalid receipt");
  return value;
}

export class WorkerLedger {
  readonly #db: Database;
  readonly #capacity: number;
  readonly #pathPlacement: boolean;

  static count(policy: WorkerPolicy): number {
    return WorkerLedger.occupancy(policy).length;
  }

  static occupancy(policy: WorkerPolicy): readonly WorkerLaneRef[] {
    return WorkerLedger.#readActive(policy).map(value => ({
      laneId: value.laneId, generation: value.generation, ...workerWorkspace(value),
    }));
  }

  static workspaceBusy(policy: WorkerPolicy, workspace: WorkspaceLease): boolean {
    return WorkerLedger.#readActive(policy).some(active => workspacesOverlap(workspace, active));
  }

  static #readActive(policy: WorkerPolicy): readonly WorkerReceipt[] {
    if (!lstatSync(join(policy.stateDir, "worker.sqlite"), { throwIfNoEntry: false })) return [];
    const ledger = new WorkerLedger(policy, "read");
    try { return ledger.active(); }
    finally { ledger.close(); }
  }

  constructor(policy: WorkerPolicy, mode: "read" | "write" = "write") {
    const path = join(policy.stateDir, "worker.sqlite");
    const access = mode === "read" ? constants.O_RDONLY : constants.O_RDWR | constants.O_CREAT;
    const fd = openSync(path, access | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o600)
        throw new WorkerRefusal("Worker ledger must be a private regular file (0600)");
    } finally { closeSync(fd); }
    this.#capacity = policy.capacity;
    this.#pathPlacement = policy.pathPlacement === true;
    this.#db = new Database(path, { strict: true, readonly: mode === "read" });
    try {
      this.#db.exec("PRAGMA busy_timeout = 5000;");
      if (mode === "write") this.#db.exec(`
        PRAGMA synchronous = FULL;
        CREATE TABLE IF NOT EXISTS worker_identity (singleton INTEGER PRIMARY KEY CHECK(singleton = 1), worker_id TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS worker_lanes (id TEXT PRIMARY KEY, phase TEXT NOT NULL, data TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS worker_seals (
          id TEXT PRIMARY KEY, generation INTEGER NOT NULL, repoId TEXT NOT NULL,
          revision TEXT NOT NULL, subdir TEXT NOT NULL, repoRoot TEXT NOT NULL, workerCheckout TEXT
        );
      `);
      if (mode === "write") this.#db.transaction(() => {
        this.#db.query("INSERT OR IGNORE INTO worker_identity VALUES (1, ?)").run(policy.workerId);
        if (!this.#db.query<{ name: string }, []>("PRAGMA table_info(worker_seals)").all().some(col => col.name === "workerCheckout"))
          this.#db.exec("ALTER TABLE worker_seals ADD COLUMN workerCheckout TEXT");
      }).immediate();
      const row = this.#db.query<{ worker_id: string }, []>("SELECT worker_id FROM worker_identity WHERE singleton = 1").get();
      if (row?.worker_id !== policy.workerId) throw new WorkerRefusal("Worker storage belongs to a different enrollment");
    } catch (error) {
      this.#db.close();
      throw error;
    }
  }

  close(): void { this.#db.close(); }

  get(laneId: string): WorkerReceipt | null {
    return decode(this.#db.query<{ data: string }, [string]>("SELECT data FROM worker_lanes WHERE id = ?").get(laneId));
  }

  active(): WorkerReceipt[] {
    return this.#db.query<{ data: string }, []>(`SELECT data FROM worker_lanes WHERE ${occupied}`)
      .all().flatMap(row => decode(row) ?? []);
  }

  #write(value: WorkerReceipt): void {
    this.#db.query("INSERT OR REPLACE INTO worker_lanes (id, phase, data) VALUES (?, ?, ?)")
      .run(value.laneId, value.phase, JSON.stringify(value));
  }

  #sealedGeneration(laneId: string, binding: Omit<WorkerSeal, "generation">): number | undefined {
    const seal = this.#db.query<WorkerSeal, [string]>(
      "SELECT generation, repoId, revision, subdir, repoRoot, workerCheckout FROM worker_seals WHERE id = ?").get(laneId);
    if (seal && (seal.repoId !== binding.repoId || seal.revision !== binding.revision || seal.subdir !== binding.subdir
      || seal.repoRoot !== binding.repoRoot || seal.workerCheckout !== binding.workerCheckout))
      throw new WorkerRefusal("Worker lane has a different durable checkout binding");
    return seal?.generation;
  }

  confirmRelease(ref: WorkerLaneRef, repoRoot: string, options: {
    readonly observed: WorkerReceipt | null; readonly reconcile: boolean;
  }): boolean {
    const confirm = this.#db.transaction(() => {
      const current = this.get(ref.laneId);
      if (current?.attempt !== options.observed?.attempt || current && current.phase !== "released") return false;
      const binding = sealBinding(ref, repoRoot);
      const sealed = this.#sealedGeneration(ref.laneId, binding);
      if (ref.generation < (sealed ?? 0) || ref.generation < (current?.generation ?? 0))
        throw new WorkerRefusal("Worker lane generation is stale");
      if (sealed === ref.generation || current?.generation === ref.generation) return true;
      if (!options.reconcile) return false;
      // Keep any previous exit/session receipt intact. Reserve and seal use the
      // same immediate transaction: either a launch is already admitted, or
      // even an open request that arrives after this reply must refuse.
      this.#db.query("INSERT OR REPLACE INTO worker_seals (id, generation, repoId, revision, subdir, repoRoot, workerCheckout) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(ref.laneId, ref.generation, binding.repoId, binding.revision, binding.subdir, binding.repoRoot, binding.workerCheckout);
      return true;
    });
    return options.reconcile ? confirm.immediate() : confirm();
  }

  reserve(ref: WorkerLaneRef & WorkerGitWorkspace, binding: ReservationBinding & { readonly gitDir: string },
    previous: WorkerReceipt | null): Extract<ReservedReceipt, WorkerGitWorkspace>;
  reserve(ref: WorkerLaneRef & WorkerDirectoryWorkspace, binding: DirectoryReservationBinding,
    previous: WorkerReceipt | null): Extract<ReservedReceipt, WorkerDirectoryWorkspace>;
  reserve(ref: WorkerLaneRef, binding: DirectoryReservationBinding, previous: WorkerReceipt | null): ReservedReceipt {
    const { repoRoot, gitDir, gitMetadata, checkoutIdentity, launchDigest, memory } = binding;
    const lane = "directory" in ref ? { ...ref, ...(gitDir !== undefined && { gitDir }), ...(gitMetadata && { gitMetadata }) }
      : gitDir !== undefined ? { ...ref, gitDir } : null;
    if (!lane) throw new WorkerRefusal("Worker Git reservation has no metadata directory");
    return this.#db.transaction(() => {
      if ((this.#sealedGeneration(ref.laneId, sealBinding(ref, repoRoot)) ?? 0) >= ref.generation)
        throw new WorkerRefusal("Worker lane generation was sealed and cannot open");
      const current = this.get(ref.laneId);
      if (current && (current.phase !== "released" || current.generation >= ref.generation)
        || current?.attempt !== previous?.attempt || current?.phase !== previous?.phase)
        throw new WorkerRefusal("Worker lane generation is already reserved or no longer current");
      const active = this.active();
      if (active.length >= this.#capacity) throw new WorkerRefusal("Worker Host capacity is occupied");
      const workspace = { ...lane, repoRoot };
      if (active.some(other => workspacesOverlap(workspace, other)))
        throw new WorkerRefusal("An independent worker lane already reserves an overlapping workspace");
      // A direct path can compete with exact Git before the external claim exists.
      const pinnedCheckout = current?.checkoutIdentity ?? checkoutIdentity
        ?? (this.#pathPlacement && "repoId" in lane ? workerCheckoutIdentity(repoRoot, lane.gitDir, join(repoRoot, lane.subdir)) : null);
      const value: ReservedReceipt = { ...workspace, launchDigest, ...(memory && { memory }),
        attempt: crypto.randomUUID(), launcherPid: process.pid,
        phase: "reserved", sessionId: current?.sessionId ?? null,
        ...(current?.journalDirectory && { journalDirectory: current.journalDirectory }),
        ...(pinnedCheckout && { checkoutIdentity: pinnedCheckout }) };
      this.#write(value);
      return value;
    }).immediate();
  }

  #replaceCurrent(current: WorkerReceipt, replacement: (actual: WorkerReceipt) => WorkerReceipt | null): boolean {
    return this.#db.transaction(() => {
      const actual = this.get(current.laneId);
      if (actual?.attempt !== current.attempt || actual.phase !== current.phase) return false;
      const next = replacement(actual);
      if (!next) return false;
      this.#write(next);
      return true;
    }).immediate();
  }

  transition(current: WorkerReceipt, next: WorkerReceipt): boolean {
    return this.#replaceCurrent(current, () => next);
  }

  retire(observed: WorkerReceipt, retirement?: Retirement): boolean {
    return this.#replaceCurrent(observed, current => {
      // No-owner proof is valid only in the live producer of this exact
      // launch. It says nothing about the journal the SDK was allowed to prepare.
      if (retirement && "unspawnedError" in retirement && (current.phase !== "launching"
        || current.launcherPid !== process.pid || !("directory" in current || current.checkoutIdentity)
        || !workerOwnerWasNotSpawned(retirement.unspawnedError, current.attempt)))
        return null;
      if (retirement && "cleanup" in retirement) retirement.cleanup();
      const { gitDir, attempt, checkoutIdentity } = current;
      if (gitDir !== undefined) releaseCheckout({ gitDir, attempt, ...(checkoutIdentity && { checkoutIdentity }) });
      const { laneId, generation, repoRoot, launcherPid, launchDigest, journalDirectory, memory } = current;
      const workspace = "directory" in current ? { directory: current.directory, ...(gitDir !== undefined && { gitDir }),
        ...(current.gitMetadata && { gitMetadata: current.gitMetadata }) }
        : { repoId: current.repoId, revision: current.revision, subdir: current.subdir, gitDir: current.gitDir,
          ...(current.workerCheckout && { workerCheckout: current.workerCheckout }) };
      const verified = retirement && "sessionId" in retirement ? retirement : undefined;
      const sessionId = verified?.sessionId ?? current.sessionId;
      const binding = { laneId, generation, ...workspace, repoRoot, attempt, launcherPid, launchDigest,
        sessionId, ...(journalDirectory && { journalDirectory }), ...(checkoutIdentity && { checkoutIdentity }),
        ...(sessionId !== null && memory ? { memory } : {}) };
      if (retirement && !verified) return { ...binding, phase: "checkout-released" };
      return { ...binding, phase: "released", ...(verified?.clean && { exitVerified: true }) };
    });
  }
}
