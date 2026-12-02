import { lstatSync, type Stats } from "node:fs";
import { createConnection } from "node:net";
import { dirname } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { hostPaths, type Config } from "../config/config";
import type { Lane, LocalHostIdentity } from "../contracts";
import { readExitRecord } from "../omp/exit-record";

function endpoint(config: Config, lane: Lane): Stats | undefined {
  const paths = hostPaths(config, lane.id);
  if (lane.remote || paths.socketPath !== lane.socketPath || paths.sessionFile !== lane.sessionFile)
    throw new Error("Not the recorded local Host path");
  const dir = lstatSync(dirname(paths.socketPath));
  if (!dir.isDirectory() || dir.uid !== process.getuid?.() || (dir.mode & 0o777) !== 0o700)
    throw new Error("Not a private Host socket directory");
  const socket = lstatSync(paths.socketPath, { throwIfNoEntry: false });
  if (socket && (!socket.isSocket() || socket.uid !== dir.uid || (socket.mode & 0o777) !== 0o600
    || !Number.isSafeInteger(socket.dev) || !Number.isSafeInteger(socket.ino)))
    throw new Error("Not an identifiable private Host socket");
  return socket;
}

function sameSocket(socket: Stats, owner: LocalHostIdentity): boolean {
  return socket.dev === owner.dev && socket.ino === owner.ino && socket.ctimeMs === owner.ctimeMs;
}

/** Only the exact proven residue (or its absence) is exempt, never a replacement. */
export function quarantinedSlotFree(config: Config, lane: Lane): boolean {
  if (!lane.localOwner?.journalHeld) return false;
  try {
    const socket = endpoint(config, lane);
    return !socket || sameSocket(socket, lane.localOwner);
  } catch { return false; } // Uninspectable paths count against the budget.
}

function validPid(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 0x7fffffff;
}

function exited(pid: number): boolean {
  try { process.kill(pid, 0); return false; }
  catch (error) { return error instanceof Error && "code" in error && error.code === "ESRCH"; }
}

function deadOwner(config: Config, lane: Lane): LocalHostIdentity | undefined {
  const { pid, sessionId, sessionFile, localOwner } = lane;
  if (lane.remote || !sessionId || !validPid(pid) || !exited(pid)) return;
  const socket = endpoint(config, lane);
  if (!socket) return;
  let ownerPid: unknown;
  if (localOwner) {
    if (localOwner.pid !== pid || localOwner.sessionId !== sessionId || localOwner.sessionFile !== sessionFile
      || !sameSocket(socket, localOwner)) return;
    ownerPid = localOwner.ownerPid;
  } else {
    // Legacy local launches retained the native PID but not the adapter identity.
    // A receipt from an earlier use of the journal cannot identify this owner.
    const path = `${lane.socketPath}.exit.json`;
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat || stat.mtimeMs <= socket.ctimeMs) return;
    const receipt = readExitRecord(path, stat);
    if (!receipt || typeof receipt !== "object" || "workerAttempt" in receipt
      || !("pid" in receipt) || receipt.pid !== pid || !("sessionId" in receipt) || receipt.sessionId !== sessionId
      || !("sessionFile" in receipt) || receipt.sessionFile !== sessionFile || !("ownerPid" in receipt)
      || !("observationsFlushed" in receipt) || typeof receipt.observationsFlushed !== "boolean"
      || !("persisted" in receipt) || typeof receipt.persisted !== "boolean") return;
    ownerPid = receipt.ownerPid;
  }
  if (!validPid(ownerPid) || ownerPid === pid || !exited(ownerPid)) return;
  return { pid, ownerPid, sessionFile, sessionId, dev: socket.dev, ino: socket.ino, ctimeMs: socket.ctimeMs };
}

/** Send no RPC. A timeout, successful connection, or anything but refusal is not proof. */
export async function inspectLocalOrphan(config: Config, lane: Lane): Promise<LocalHostIdentity | undefined> {
  try {
    const before = deadOwner(config, lane);
    if (!before) return;
    const refused = await new Promise<boolean>(resolve => {
      const socket = createConnection({ path: lane.socketPath, signal: AbortSignal.timeout(500) });
      socket.once("connect", () => { socket.destroy(); resolve(false); });
      socket.once("error", (error: NodeJS.ErrnoException) => resolve(error.code === "ECONNREFUSED"));
    });
    if (refused && isDeepStrictEqual(before, deadOwner(config, lane))) return before;
  } catch { /* Unavailable or changing ownership is not proof. */ }
}
