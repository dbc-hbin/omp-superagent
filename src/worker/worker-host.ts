import { lstatSync, mkdirSync, unlinkSync, type Stats } from "node:fs";
import { dirname, join } from "node:path";
import { Value } from "@sinclair/typebox/value";
import { HostConnection } from "../omp/host";
import { readExitRecord } from "../omp/exit-record";
import { NativeJournalFormatError, readNativeSessionId } from "../omp/native-journal";
import { assertWorkerDirectoryCheckout, matchesWorkerCheckoutDirectory, matchesWorkerCheckoutProof, ownsCheckout, privateWorkerDirectory, syncDirectory,
  type WorkerCheckoutPin } from "./worker-checkout";
import { workerExit, workerReaped, type WorkerIdentity, type WorkerJournalDirectory, type WorkerLedger, type WorkerReceipt } from "./worker-ledger";
import { WorkerRefusal } from "./worker-request";
import { trustedWorkerPath } from "./worker-trust";
import { remoteLanePaths, type WorkerPolicy, type WorkerProbe } from "./worker-wire";

export const WORKER_ATTEMPT_ENV = "OMP_SUPERAGENT_WORKER_ATTEMPT";
export const WORKER_SESSION_ENV = "OMP_SUPERAGENT_WORKER_EXPECTED_SESSION";

export function workerPaths(policy: WorkerPolicy, laneId: string) {
  const { socketPath, sessionFile } = remoteLanePaths(policy, laneId);
  if (Buffer.byteLength(socketPath) > 100) throw new WorkerRefusal("Worker socket path exceeds 100 bytes");
  return { socketPath, sessionFile, exitPath: `${socketPath}.exit.json`, reapedPath: `${socketPath}.reaped.json`,
    logPath: join(dirname(socketPath), `${laneId}.log`) };
}
type WorkerPaths = ReturnType<typeof workerPaths>;
type WorkerFiles = Awaited<ReturnType<typeof readWorkerFiles>>;

function checkedFile(path: string, privateJournal = false): Stats | undefined {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.uid !== process.getuid?.()
    || (privateJournal ? stat.nlink !== 1 || (stat.mode & 0o7111) !== 0 : (stat.mode & 0o022) !== 0)))
    throw new WorkerRefusal("Worker session or exit record is not an owned regular file");
  return stat;
}

function checkedJournalDirectory(path: string, expected?: WorkerJournalDirectory): WorkerJournalDirectory {
  if (!privateWorkerDirectory(path)) throw new WorkerRefusal("Private worker journal directory is missing");
  trustedWorkerPath(path, [], "directory");
  const { dev, ino } = lstatSync(path, { bigint: true });
  const actual = { dev: dev.toString(), ino: ino.toString() };
  if (expected && (actual.dev !== expected.dev || actual.ino !== expected.ino))
    throw new WorkerRefusal("Private worker journal directory changed");
  return actual;
}

/** An existing directory is not proof that the worker exclusively created it. */
export function prepareWorkerJournalDirectory(paths: WorkerPaths, expected?: WorkerJournalDirectory): WorkerJournalDirectory | undefined {
  const path = dirname(paths.sessionFile);
  if (expected) return checkedJournalDirectory(path, expected);
  trustedWorkerPath(dirname(path), [], "directory");
  try { mkdirSync(path, { mode: 0o700 }); }
  catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
    if (!privateWorkerDirectory(path)) throw new WorkerRefusal("Worker journal directory changed during preparation");
    return undefined; // Keep legacy file-permission checks; never adopt the namespace.
  }
  const directory = checkedJournalDirectory(path);
  syncDirectory(dirname(path)); // Persist the new namespace before the ledger can attest it.
  return directory;
}

function checkedJournal(paths: WorkerPaths, directory?: WorkerJournalDirectory): Stats | undefined {
  if (directory) checkedJournalDirectory(dirname(paths.sessionFile), directory);
  return checkedFile(paths.sessionFile, directory !== undefined);
}

function checkedSocket(path: string): Stats | undefined {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && (!stat.isSocket() || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o600))
    throw new WorkerRefusal("Worker endpoint is not an owned private socket");
  return stat;
}

function sameFile(expected: Pick<Stats, "dev" | "ino">, observed: Stats | undefined): boolean {
  return observed !== undefined && expected.dev === observed.dev && expected.ino === observed.ino;
}

function permissionDenied(error: unknown): boolean {
  return error instanceof Error && "code" in error && (error.code === "EACCES" || error.code === "EPERM");
}

function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH") return false;
    // Other errors do not prove absence.
    return true;
  }
}

export async function readWorkerFiles(paths: WorkerPaths, directory?: WorkerJournalDirectory) {
  privateWorkerDirectory(dirname(paths.socketPath));
  privateWorkerDirectory(dirname(dirname(paths.sessionFile)));
  privateWorkerDirectory(dirname(paths.sessionFile));
  const socket = checkedSocket(paths.socketPath);
  const exit = checkedFile(paths.exitPath);
  const session = checkedJournal(paths, directory);
  let sessionId: string | null = null;
  if (session) {
    try { sessionId = await readNativeSessionId(paths.sessionFile, session) ?? null; }
    catch (error) {
      // A present but unrecognized journal is not an absent native session.
      if (error instanceof NativeJournalFormatError) sessionId = null;
      else if (permissionDenied(error))
        throw new WorkerRefusal("Worker native journal cannot be read", { cause: error });
      else throw error;
    }
    if (!sameFile(session, checkedJournal(paths, directory))) throw new WorkerRefusal("Worker journal changed while reading its identity");
  }
  return { socket, exit, session, sessionId };
}

function matchesExit(paths: WorkerPaths, receipt: WorkerReceipt, proof: {
  readonly workerAttempt: string; readonly sessionFile: string; readonly pid: number; readonly ownerPid: number;
}): boolean {
  return proof.workerAttempt === receipt.attempt && proof.sessionFile === paths.sessionFile && proof.pid !== proof.ownerPid
    && (receipt.phase !== "live" || (proof.pid === receipt.identity.pid && proof.ownerPid === receipt.identity.ownerPid));
}

function readVerifiedExit(paths: WorkerPaths, receipt: WorkerReceipt, stat: Stats | undefined) {
  const exit = readExitRecord(paths.exitPath, stat);
  return Value.Check(workerExit, exit) && matchesExit(paths, receipt, exit)
    && (receipt.sessionId === null || exit.sessionId === receipt.sessionId) ? exit : null;
}

function journalHeld() {
  return new WorkerRefusal("Worker checkout was released; the original journal remains unverified and cannot reopen");
}

/** The private owner's receipt, not the damaged journal, decides checkout-only retirement. */
function retireWithoutJournal(ledger: WorkerLedger, paths: WorkerPaths, receipt: WorkerReceipt): boolean {
  if (receipt.phase !== "launching" && receipt.phase !== "live") return false;
  const proof = () => {
    if (!privateWorkerDirectory(dirname(paths.socketPath)) || lstatSync(paths.socketPath, { throwIfNoEntry: false })) return null;
    const reaped = readExitRecord(paths.reapedPath, checkedFile(paths.reapedPath));
    if (Value.Check(workerReaped, reaped) && matchesExit(paths, receipt, reaped)
      && (receipt.phase === "launching" || reaped.settledSessionId === receipt.identity.sessionId)) return reaped;
    // Before attachment, no managed work could have been submitted. An old
    // exit receipt proves process exit, but not settlement of an attached lane.
    return receipt.phase === "launching" ? readVerifiedExit(paths, receipt, checkedFile(paths.exitPath)) : null;
  };
  const before = proof();
  if (!before || pidAlive(before.pid) || pidAlive(before.ownerPid)) return false;
  return ledger.retire(receipt, { journalHeld: true, cleanup: () => {
    const current = proof();
    if (!current || JSON.stringify(current) !== JSON.stringify(before) || pidAlive(before.pid) || pidAlive(before.ownerPid))
      throw new WorkerRefusal("Worker process exit evidence changed before checkout retirement");
  } });
}

export function absentWorkerHost(files: WorkerFiles, receipt: WorkerReceipt | null): WorkerProbe {
  const expected = receipt?.sessionId ?? null;
  const uncertain = !!files.socket || files.sessionId !== expected || !!files.session !== (expected !== null)
    || (!!files.exit && expected === null);
  return { socket: !!files.socket, sessionFile: !!files.session, sessionId: uncertain ? null : files.sessionId,
    pid: null, pidAlive: false, ownerAlive: false, uncertain,
    ...(!uncertain && receipt?.phase === "released" && receipt.exitVerified && { exitGeneration: receipt.generation }) };
}

export function workerCheckoutPin(receipt: WorkerReceipt): WorkerCheckoutPin | undefined {
  if ("directory" in receipt) {
    const { directory: { cwd, identity }, repoRoot, gitDir, checkoutIdentity, gitMetadata } = receipt;
    if (gitDir === undefined) return { directory: { cwd, identity } };
    if (!checkoutIdentity || !gitMetadata) throw new WorkerRefusal("Worker directory has no verified Git metadata pin");
    return { directory: { cwd, identity, git: { repoRoot, gitDir, checkoutIdentity, gitMetadata } } };
  }
  const { workerCheckout, checkoutIdentity, repoRoot, gitDir, subdir, repoId, revision } = receipt;
  if (!workerCheckout) return;
  if (workerCheckout !== checkoutIdentity) throw new WorkerRefusal("Worker-current launch has no verified checkout pin");
  return { checkoutIdentity, repoRoot, gitDir, subdir, repoId, revision };
}

export async function attestWorkerHost(paths: WorkerPaths, files: WorkerFiles, receipt: WorkerReceipt): Promise<WorkerIdentity> {
  const { gitDir, attempt, checkoutIdentity } = receipt;
  if (!files.socket || !files.sessionId || gitDir && !ownsCheckout({ gitDir, attempt, checkoutIdentity }))
    throw new WorkerRefusal("No owned worker socket/journal/checkout");
  const checkoutPin = workerCheckoutPin(receipt);
  const { connection, identity, state } = await HostConnection.open(paths.socketPath);
  try {
    if (checkoutPin && "directory" in checkoutPin)
      await assertWorkerDirectoryCheckout(checkoutPin.directory.cwd, checkoutPin, attempt);
    if (!("workerAttempt" in state) || state.workerAttempt !== receipt.attempt ||
      checkoutPin && (!matchesWorkerCheckoutProof(checkoutPin, state.workerCheckoutProof) ||
        !("directory" in checkoutPin) && !matchesWorkerCheckoutDirectory(join(checkoutPin.repoRoot, checkoutPin.subdir), checkoutPin, attempt)) ||
      typeof state.loadedSuperkitPath !== "string" || !state.loadedSuperkitPath.startsWith("/") || identity.pid === identity.ownerPid ||
      identity.sessionFile !== paths.sessionFile || identity.sessionId !== files.sessionId ||
      receipt.sessionId !== null && identity.sessionId !== receipt.sessionId || !sameFile(identity, files.socket) ||
      !sameFile(identity, checkedSocket(paths.socketPath)) || !pidAlive(identity.pid) || !pidAlive(identity.ownerPid) ||
      receipt.phase === "live" && (receipt.identity.pid !== identity.pid || receipt.identity.ownerPid !== identity.ownerPid
        || !sameFile(receipt.identity, files.socket)))
      throw new WorkerRefusal("Worker native Host identity or launch receipt does not match");
    return { ...identity, ...(receipt.memory?.file && state.memorySyncVersion === 1 && { memorySyncVersion: 1 }) };
  } finally { await connection.close(); }
}

export async function inspectWorkerHost(ledger: WorkerLedger, paths: WorkerPaths, receipt: WorkerReceipt | null, attest = true): Promise<WorkerProbe> {
  if (receipt?.phase === "checkout-released") throw journalHeld();
  let files: WorkerFiles;
  try { files = await readWorkerFiles(paths, receipt?.journalDirectory); }
  catch (error) {
    if (error instanceof WorkerRefusal && receipt && retireWithoutJournal(ledger, paths, receipt)) throw journalHeld();
    throw error;
  }
  if (!receipt || receipt.phase === "released") return absentWorkerHost(files, receipt);
  if (receipt.phase === "reserved") {
    const untouched = absentWorkerHost(files, receipt);
    if (!pidAlive(receipt.launcherPid) && !untouched.uncertain && ledger.retire(receipt))
      return untouched;
    return { ...untouched, uncertain: true };
  }
  const recorded = readVerifiedExit(paths, receipt, files.exit);
  const exit = recorded && recorded.sessionId === files.sessionId ? recorded : null;
  const pid = receipt.phase === "live" ? receipt.identity.pid : exit?.pid ?? null;
  const owner = receipt.phase === "live" ? receipt.identity.ownerPid : exit?.ownerPid ?? null;
  const nativeAlive = pid !== null && pidAlive(pid);
  const ownerAlive = owner !== null && pidAlive(owner);
  if (exit && !nativeAlive && !ownerAlive && (!files.socket || receipt.phase === "live" && sameFile(receipt.identity, files.socket))) {
    const cleanup = () => {
      if (!files.session || !sameFile(files.session, checkedJournal(paths, receipt.journalDirectory))
        || !files.exit || !sameFile(files.exit, checkedFile(paths.exitPath))
        || pidAlive(exit.pid) || pidAlive(exit.ownerPid)) throw new WorkerRefusal("Worker native exit evidence changed");
      const socket = checkedSocket(paths.socketPath);
      if (!socket) return;
      if (!files.socket || !sameFile(files.socket, socket)) throw new WorkerRefusal("Worker socket changed before exit cleanup");
      unlinkSync(paths.socketPath);
    };
    const clean = exit.code === 0 && exit.signal === null;
    if (ledger.retire(receipt, { sessionId: exit.sessionId, clean, cleanup }))
      return { socket: false, sessionFile: true, sessionId: exit.sessionId, pid: null, pidAlive: false, ownerAlive: false,
        uncertain: false, ...(clean ? { exitGeneration: receipt.generation } : {}) };
  }
  if (!exit && !files.socket && retireWithoutJournal(ledger, paths, receipt)) throw journalHeld();
  if (attest && files.socket && !exit) {
    try {
      const identity = await attestWorkerHost(paths, files, receipt);
      const live = { ...receipt, phase: "live", sessionId: identity.sessionId, identity } as const;
      const saved = receipt.phase === "live" || ledger.transition(receipt, live) ? live : ledger.get(receipt.laneId);
      if (saved?.phase === "live" && saved.attempt === receipt.attempt &&
        saved.identity.pid === identity.pid && saved.identity.ownerPid === identity.ownerPid &&
        saved.identity.sessionId === identity.sessionId && sameFile(saved.identity, files.socket)) {
        return { socket: true, sessionFile: true, sessionId: identity.sessionId, pid: identity.pid,
          pidAlive: true, ownerAlive: true, uncertain: false,
          ...(identity.memorySyncVersion === 1 && { memorySyncVersion: 1 }) };
      }
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      // Neither a refused identity nor a dead socket establishes native exit.
    }
  }
  return { socket: !!files.socket, sessionFile: !!files.session, sessionId: null,
    pid, pidAlive: nativeAlive, ownerAlive, uncertain: true };
}
