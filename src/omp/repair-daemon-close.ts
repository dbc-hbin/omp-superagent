import { closeSync, constants, existsSync, fstatSync, fsyncSync, linkSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type * as NativeDaemon from "@oh-my-pi/pi-coding-agent/daemon/client";
import type * as NativePaths from "@oh-my-pi/pi-coding-agent/daemon/paths";
import type * as Natives from "@oh-my-pi/pi-natives";
import type * as FsErrors from "@oh-my-pi/pi-utils/fs-error";

// Gateway supplies a unique private Unix daemon directory in a clean env.
// Never start, upgrade, or signal a daemon discovered from an owner profile.
const installation = (await Bun.stdin.json()) as string;
const load = (name: string) => import(pathToFileURL(Bun.resolveSync(name, installation)).href);
const { hasFsCode, isEnoent } = await load("@oh-my-pi/pi-utils/fs-error") as typeof FsErrors;
const { probeDaemon } = await load("@oh-my-pi/pi-coding-agent/daemon/client") as typeof NativeDaemon;
const { daemonDir, daemonEndpoint, daemonLockPath, daemonTokenPath } = await load("@oh-my-pi/pi-coding-agent/daemon/paths") as typeof NativePaths;
const { FileLock, Process } = await load("@oh-my-pi/pi-natives") as typeof Natives;

const endpoint = daemonEndpoint();
const lock = daemonLockPath();
const evidencePath = join(daemonDir(), ".repair-shutdown.json");
type Identity = { pid: number; startTime: number };

function validIdentity(value: unknown): value is Identity {
  if (!value || typeof value !== "object" || !("pid" in value) || !("startTime" in value)) return false;
  const { pid, startTime } = value;
  return typeof pid === "number" && Number.isInteger(pid) && pid > 0 && pid <= 0x7fffffff
    && typeof startTime === "number" && Number.isFinite(startTime) && startTime > 0;
}

function readIdentity(): Identity | undefined {
  let fd: number;
  try {
    fd = openSync(evidencePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (isEnoent(error)) return undefined;
    throw error;
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0 || info.size > 128) {
      throw new Error("Invalid private stock daemon shutdown evidence");
    }
    const identity: unknown = JSON.parse(readFileSync(fd, "utf8"));
    if (!validIdentity(identity)) throw new Error("Invalid private stock daemon shutdown identity");
    return identity;
  } finally { closeSync(fd); }
}

function recordIdentity(identity: Identity): void {
  const temp = `${evidencePath}.${crypto.randomUUID()}`;
  const fd = openSync(temp, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, JSON.stringify(identity));
      fsyncSync(fd);
    } finally { closeSync(fd); }
    // Atomic and no replacement. If another helper already published its
    // attempt, it is the only one that may have asked the daemon to stop.
    linkSync(temp, evidencePath);
  } finally { rmSync(temp, { force: true }); }
}

async function waitForExit(owner: Natives.Process): Promise<void> {
  if (!await owner.waitForExit({ timeoutMs: 5_000 })) throw new Error("Could not verify private stock daemon exit");
}

async function reconcile({ pid, startTime }: Identity): Promise<void> {
  const owner = Process.fromPid(pid);
  const observed = owner?.startTime();
  if (owner && observed != null && Number.isFinite(observed) && observed > 0) {
    // Stock tolerates up to 1s of start-time skew when comparing PIDs. Do
    // not mistake small skew for a reuse, and require a newer generation.
    if (observed > startTime + 1_000) return;
    if (Math.abs(observed - startTime) <= 1_000) return waitForExit(owner);
    throw new Error("Could not reconcile private stock daemon identity");
  }
  // Missing process metadata alone is not an exit proof. Signal zero checks
  // presence only; permission errors and still-present PIDs remain held.
  try { process.kill(pid, 0); }
  catch (error) { if (hasFsCode(error, "ESRCH")) return; }
  throw new Error("Could not verify private stock daemon exit");
}

const recorded = readIdentity();
if (recorded) {
  await reconcile(recorded);
} else {
  // Stock can publish the token and spawn before its worker publishes a lock
  // or socket. No interval with an empty endpoint proves that attempt ended.
  const client = existsSync(endpoint) && existsSync(daemonTokenPath()) ? await probeDaemon() : undefined;
  if (!client) throw new Error("Could not identify the private stock daemon");
  try {
    const { pid, startedAt } = client.welcome.daemon;
    const owner = Process.fromPid(pid);
    const startTime = owner?.startTime();
    if (!owner || startTime == null || !validIdentity({ pid, startTime }) || !Number.isFinite(startedAt) || startTime > startedAt) {
      throw new Error("Could not pin the private stock daemon process");
    }
    recordIdentity({ pid, startTime });
    // The authenticated connection is the only shutdown authority. Keep the
    // attempt even when its reply is lost; a later helper only reconciles it.
    void client.request({ op: "shutdown" }).catch(() => {});
    await waitForExit(owner);
  } finally { client.close(); }
}
if (existsSync(endpoint) || FileLock.isHeld(lock)) {
  throw new Error("The private stock daemon endpoint or lock did not retire");
}
await Bun.write(Bun.stdout, "private-daemon-retired\n");
