import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { isAbsolute, join } from "node:path";
import { stringifyJsonLine } from "@oh-my-pi/pi-utils/json";
import { Type, type Static, type TSchema } from "@sinclair/typebox/type";
import { Value } from "@sinclair/typebox/value";
import type { Lane } from "../contracts";
import { type WorkspaceCheck, workspaceProofSchema } from "../lane/completion-schema";
import type { HostOptions } from "../omp/host";
import { parseDirectWorkerDestination, parseWorkerDestination, validRemoteCommand } from "./worker-destination";

/** Only the enrollment CLI chooses destinations/keys. Lane prompts never supply SSH argv. */
export interface WorkerRepo {
  readonly id: string; readonly cwd: string;
  readonly currentWorkspace?: true;
  readonly trustedCheckout?: true;
}
/** `direct` workers run over the operator's ordinary SSH login instead of a forced-command key. */
export type WorkerTransport = "direct";
export interface WorkerDescription {
  readonly workerId: string; readonly platform: "linux" | "darwin"; readonly stateDir: string;
  readonly repos: readonly WorkerRepo[]; readonly capacity: number; readonly active: number;
  readonly transport?: WorkerTransport;
  readonly pathPlacement?: true;
}
export type WorkerDefaultRepository = { readonly root: string; readonly repoId: string } & (
  | { readonly mode?: never }
  | { readonly mode: "current"; readonly localCheckout: string; readonly localPath?: string }
);
export interface WorkerRegistration {
  readonly destination: string; readonly description: WorkerDescription;
  /** Dedicated key of a restricted enrollment; absent for a direct worker. */
  readonly identityFile?: string;
  readonly transport?: WorkerTransport;
  /** Direct workers: the operator's remote `omp-sa` command line, run by the login shell. */
  readonly remoteCommand?: string;
  readonly default?: boolean;
  readonly defaultRepository?: WorkerDefaultRepository;
}
export interface WorkerPolicy {
  readonly workerId: string; readonly stateDir: string; readonly repos: readonly WorkerRepo[];
  readonly capacity: number; readonly command: string[];
  readonly direct?: true;
  readonly pathPlacement?: true;
  /** Explicit worker-path lanes may run the stock child with the account's own OMP profile. */
  readonly nativeProfile?: true;
}
export interface WorkerGitWorkspace {
  readonly repoId: string; readonly revision: string; readonly subdir: string;
  /** Explicit worker-owned checkout; its contents are not a copy of the head's workspace. */
  readonly workerCheckout?: string;
}
export interface WorkerDirectory {
  readonly requested: string; readonly cwd: string; readonly identity: string;
}
export interface WorkerDirectoryWorkspace { readonly directory: WorkerDirectory }
export type WorkerWorkspace = WorkerGitWorkspace | WorkerDirectoryWorkspace;
export type RemotePlacement = { readonly workerId: string; readonly stateDir: string } & WorkerWorkspace;
export interface WorkerSelector {
  readonly target?: "local" | "remote"; readonly platform?: "linux" | "darwin"; readonly worker?: string;
  readonly currentWorkspace?: { readonly repoId: string; readonly subdir: string };
  readonly workerDirectory?: string;
}
export type WorkerLaneRef = { readonly laneId: string; readonly generation: number } & WorkerWorkspace;
export interface WorkerProbe {
  readonly socket: boolean; readonly sessionFile: boolean; readonly pidAlive: boolean; readonly ownerAlive: boolean;
  readonly uncertain: boolean; readonly pid: number | null; readonly sessionId: string | null;
  /** Exact absent generation that the worker will no longer admit. */
  readonly sealedGeneration?: number;
  /** Exact generation whose persisted native exit the worker verified. */
  readonly exitGeneration?: number;
  /** An exact exited session can reopen in its original checkout; reported occupancy is read-only. */
  readonly reopenActive?: number;
  /** The wire accepts opt-in on a fresh, absent, unsealed worker lane. */
  readonly memoryLaunchVersion?: 1;
  /** Verified project for a fresh explicit directory lane, never a Git URL. */
  readonly memoryProject?: WorkerMemoryProject;
  /** Private storage was prepared for this attempt; readiness can be checked after native init. */
  readonly memoryPreparedVersion?: 1;
}
export type WorkerLaunch = Pick<HostOptions, "model" | "modelPreset" | "subagentConcurrency"> & {
  readonly memorySync?: true;
  readonly memoryProject?: WorkerMemoryProject;
};
export const WORKER_HEADER_BYTES = 64 * 1024;
type Endpoint = Pick<WorkerRegistration, "destination" | "identityFile" | "transport" | "remoteCommand">;

const natural = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const positive = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
const text = Type.String({ minLength: 1 });
const absolute = Type.String({ pattern: "^/[^\\u0000]*$" });
export const workerRevisionSchema = Type.String({ pattern: "^(?:[0-9a-f]{40}|[0-9a-f]{64})(?![\\s\\S])" });
export const workerCheckoutSchema = Type.String({ maxLength: 128, pattern: "^[0-9]+:[0-9]+/[0-9]+:[0-9]+/[0-9]+:[0-9]+(?![\\s\\S])" });
export const workerLaneIdSchema = Type.String({ pattern: "^lane-[A-Za-z0-9_-]{1,48}(?![\\s\\S])" });
export const workerLaunchModelSchema = Type.String({
  maxLength: 1024,
  pattern: "^[a-zA-Z0-9][a-zA-Z0-9_.-]*/[^\\s\\u0000-\\u001f\\u007f]+(?![\\s\\S])",
});
export const workerDirectorySchema = Type.Object({
  requested: Type.String({ minLength: 1, maxLength: 4096 }),
  cwd: Type.String({ minLength: 1, maxLength: 4096 }),
  identity: Type.String({ maxLength: 64, pattern: "^[0-9]+:[0-9]+(?![\\s\\S])" }),
}, { additionalProperties: false });
const occupiedLane = Type.Union([Type.Object({
  laneId: workerLaneIdSchema,
  generation: positive, repoId: Type.String({ pattern: "^[0-9a-f]{64}(?![\\s\\S])" }),
  revision: workerRevisionSchema, subdir: Type.String({ maxLength: 2048 }), workerCheckout: Type.Optional(workerCheckoutSchema),
}), Type.Object({ laneId: workerLaneIdSchema, generation: positive, directory: workerDirectorySchema })]);
export const WorkerDescriptionSchema = Type.Object({
  workerId: text, platform: Type.Union([Type.Literal("linux"), Type.Literal("darwin")]),
  stateDir: absolute, repos: Type.Array(Type.Object({
    id: text, cwd: absolute,
    currentWorkspace: Type.Optional(Type.Literal(true)),
    trustedCheckout: Type.Optional(Type.Literal(true)),
  })),
  capacity: positive, active: natural, checkoutBusy: Type.Optional(Type.Literal(true)),
  occupancy: Type.Optional(Type.Array(occupiedLane)),
  transport: Type.Optional(Type.Literal("direct")),
  pathPlacement: Type.Optional(Type.Literal(true)),
});
const currentWorkspaceDescription = Type.Intersect([WorkerDescriptionSchema, Type.Object({
  workspace: Type.Object({ revision: workerRevisionSchema, workerCheckout: workerCheckoutSchema }, { additionalProperties: false }),
})]);
const directoryDescription = Type.Intersect([WorkerDescriptionSchema, Type.Object({ directory: workerDirectorySchema })]);
export const workerMemoryProjectSchema = Type.Object({
  repoId: Type.String({ pattern: "^[0-9a-f]{64}(?![\\s\\S])" }),
  subdir: Type.String({ maxLength: 2048, pattern: "^[^\\\\\\u0000-\\u001f\\u007f]*(?![\\s\\S])" }),
}, { additionalProperties: false });
export type WorkerMemoryProject = Readonly<Static<typeof workerMemoryProjectSchema>>;
const probe = Type.Object({
  socket: Type.Boolean(), sessionFile: Type.Boolean(), pidAlive: Type.Boolean(), ownerAlive: Type.Boolean(),
  uncertain: Type.Boolean(), pid: Type.Union([positive, Type.Null()]), sessionId: Type.Union([text, Type.Null()]),
  sealedGeneration: Type.Optional(positive), exitGeneration: Type.Optional(positive), reopenActive: Type.Optional(natural),
  memoryLaunchVersion: Type.Optional(Type.Literal(1)), memoryPreparedVersion: Type.Optional(Type.Literal(1)),
  memoryProject: Type.Optional(workerMemoryProjectSchema),
});
const opened = Type.Object({ pid: positive });
const attached = Type.Object({ pid: positive, sessionId: text, sessionFile: absolute });
const reply = Type.Union([
  Type.Object({ ok: Type.Literal(true), value: Type.Unknown() }),
  Type.Object({ ok: Type.Literal(false), error: Type.String() }),
]);

function decode<S extends TSchema>(line: Buffer, schema: S): Static<S> {
  const result: unknown = JSON.parse(line.toString("utf8"));
  if (!Value.Check(reply, result)) throw new Error("Invalid worker response envelope");
  if (!result.ok) throw new Error(`Worker refused operation: ${result.error}`);
  if (!Value.Check(schema, result.value)) throw new Error("Invalid worker response");
  return result.value;
}

/** The operator's ordinary SSH login (ssh config aliases, agent, Tailscale SSH) runs the worker CLI. */
function startDirectSSH(endpoint: Endpoint, initPathsCapacity?: number) {
  const destination = parseDirectWorkerDestination(endpoint.destination);
  const command = endpoint.remoteCommand;
  if (endpoint.transport !== "direct" || !destination || !command || !validRemoteCommand(command))
    throw new Error("Invalid registered SSH endpoint");
  const operation = initPathsCapacity === undefined ? "serve --direct"
    : `init --direct --allow-paths --capacity ${initPathsCapacity} --serve`;
  const child = spawn("ssh", ["-T", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", "NoHostAuthenticationForLocalhost=no",
    "-o", "ControlPath=none", "-o", "ClearAllForwardings=yes", "-o", "ForwardAgent=no",
    "-o", "ForwardX11=no", "-o", "ConnectTimeout=8", ...(destination.port ? ["-p", destination.port] : []),
    "--", destination.login, `${command} worker ${operation}`], { stdio: "pipe" });
  child.stderr.resume();
  return child;
}

function startSSH(endpoint: Endpoint, initPathsCapacity?: number) {
  if (initPathsCapacity !== undefined || endpoint.transport === "direct") return startDirectSSH(endpoint, initPathsCapacity);
  const destination = parseWorkerDestination(endpoint.destination);
  if (!destination || !endpoint.identityFile || !isAbsolute(endpoint.identityFile)) {
    throw new Error("Invalid registered SSH endpoint");
  }
  // Never borrow a multiplexed connection authenticated with another key, or
  // forward the operator's agent, ports or terminal into the worker account.
  const child = spawn("ssh", ["-F", "/dev/null", "-T", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes",
    "-o", "ClearAllForwardings=yes", "-o", "ForwardAgent=no", "-o", "ForwardX11=no",
    "-o", "ControlPath=none", "-o", "IdentitiesOnly=yes", "-o", "IdentityAgent=none",
    "-o", "PreferredAuthentications=publickey", "-o", "ConnectTimeout=8",
    ...(destination.tailnet ? ["-o", "ProxyCommand=tailscale nc %h %p"] : []),
    ...(destination.port ? ["-p", destination.port] : []),
    "-i", endpoint.identityFile, "--", destination.login, "omp-sa-worker-v1"], { stdio: "pipe" });
  // Drain diagnostics without collecting or relaying possibly sensitive peer output.
  child.stderr.resume();
  return child;
}

/** Stop exactly at the newline; an attach response and the native ready frame
 * can share one SSH packet. Leave remaining bytes in the paused stdout stream. */
function readHeader(child: ChildProcessWithoutNullStreams): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let length = 0;
    const cleanup = () => {
      child.stdout.off("readable", receive);
      child.stdout.off("end", ended);
      child.stdout.off("error", fail);
      child.stdin.off("error", fail);
      child.off("error", fail);
    };
    const fail = (error: Error) => { cleanup(); reject(error); };
    const ended = () => fail(new Error("SSH disconnected before a worker receipt; do not redispatch an uncertain operation"));
    const receive = () => {
      let chunk: Buffer | null;
      while ((chunk = child.stdout.read()) !== null) {
        const end = chunk.indexOf(10);
        length += end < 0 ? chunk.length : end;
        if (length > WORKER_HEADER_BYTES) { fail(new Error("Worker response exceeds header limit")); return; }
        chunks.push(end < 0 ? chunk : chunk.subarray(0, end));
        if (end < 0) continue;
        cleanup();
        if (end + 1 < chunk.length) child.stdout.unshift(chunk.subarray(end + 1));
        resolve(Buffer.concat(chunks, length));
        return;
      }
    };
    child.once("error", fail);
    child.stdout.once("end", ended);
    child.stdout.once("error", fail);
    child.stdin.once("error", fail);
    child.stdout.on("readable", receive);
  });
}

async function exchange<S extends TSchema>(endpoint: Endpoint, request: object, schema: S,
  mode: "request" | "attach" | { readonly initPathsCapacity: number } = "request", signal?: AbortSignal) {
  const payload = Buffer.from(`${stringifyJsonLine({ version: 1, ...request })}\n`);
  if (payload.length > WORKER_HEADER_BYTES) throw new Error("Worker request exceeds header limit");
  if (endpoint.transport !== "direct") {
    const { checkWorkerIdentity } = await import("./worker-registration");
    checkWorkerIdentity(endpoint.identityFile ?? "");
  }
  signal?.throwIfAborted();
  const child = startSSH(endpoint, typeof mode === "object" ? mode.initPathsCapacity : undefined);
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  // On attach, the child can exit after this call returns. Its stdout closure
  // then signals detach to the stock RPC client, never native Host death.
  void exited.catch(() => {});
  const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
  const cancel = () => { child.kill("SIGKILL"); };
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    const response = readHeader(child);
    if (mode === "attach") child.stdin.write(payload);
    else child.stdin.end(payload);
    const value = decode(await response, schema);
    if (mode !== "attach") {
      child.stdout.resume();
      if (await exited !== 0) throw new Error("SSH exited unsuccessfully; worker operation outcome may be unknown");
    }
    return { value, child };
  } catch (error) {
    child.kill();
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
  }
}

export function workerDescribe(endpoint: Endpoint, workspace: WorkerDirectoryWorkspace):
  Promise<Static<typeof directoryDescription>>;
export function workerDescribe(endpoint: Endpoint, workspace?: WorkerGitWorkspace):
  Promise<Static<typeof WorkerDescriptionSchema>>;
export async function workerDescribe(endpoint: Endpoint, workspace?: WorkerWorkspace) {
  const request = { op: "describe", workspace };
  if (workspace && "directory" in workspace) return (await exchange(endpoint, request, directoryDescription)).value;
  return (await exchange(endpoint, request, WorkerDescriptionSchema)).value;
}

export async function workerInitializeDirectPaths(endpoint: Endpoint, capacity: number): Promise<WorkerDescription> {
  return (await exchange(endpoint, { op: "describe" }, WorkerDescriptionSchema, { initPathsCapacity: capacity })).value;
}

export async function workerDescribeCurrent(endpoint: Endpoint, workspace: NonNullable<WorkerSelector["currentWorkspace"]>) {
  return (await exchange(endpoint, { op: "describe", workspace: { ...workspace, current: true } }, currentWorkspaceDescription)).value;
}

export async function workerDescribeDirectory(endpoint: Endpoint, requested: string) {
  return (await exchange(endpoint, { op: "describe", workspace: { requested } }, directoryDescription)).value;
}

export async function workerAllocateEmpty(registration: WorkerRegistration, laneId: string) {
  const { workerId } = registration.description;
  return (await exchange(registration, { op: "allocate-empty", workerId, laneId }, directoryDescription)).value;
}

export async function lookupWorker(stateDir: string, remote: RemotePlacement): Promise<WorkerRegistration> {
  const { listWorkers } = await import("./worker-registration");
  const matches = (await listWorkers(stateDir)).filter(reg => reg.description.workerId === remote.workerId);
  const [reg] = matches;
  if (matches.length !== 1 || !reg || reg.description.stateDir !== remote.stateDir
    || ("directory" in remote ? reg.transport !== "direct" || !reg.description.pathPlacement
      : !reg.description.repos.some(repo => repo.id === remote.repoId && (!remote.workerCheckout || repo.currentWorkspace)))) {
    throw new Error("Remote lane has no matching verified worker registration");
  }
  return reg;
}

export function remoteLanePaths(remote: Pick<RemotePlacement, "stateDir">, laneId: string) {
  if (!/^lane-[A-Za-z0-9_-]+$/.test(laneId) || !isAbsolute(remote.stateDir)) throw new Error("Invalid remote lane path");
  return { sessionFile: join(remote.stateDir, "sessions", laneId, "session.jsonl"), socketPath: join(remote.stateDir, "run", `${laneId}.sock`) };
}

export function workerRef(lane: Pick<Lane, "id" | "remote" | "generation">): WorkerLaneRef {
  if (!lane.remote) throw new Error("Lane is not assigned to a worker");
  return { laneId: lane.id, generation: lane.generation, ...workerWorkspace(lane.remote) };
}

export function workerWorkspace(workspace: WorkerWorkspace): WorkerWorkspace {
  if ("directory" in workspace) return { directory: workspace.directory };
  const { repoId, revision, subdir, workerCheckout } = workspace;
  return { repoId, revision, subdir, ...(workerCheckout && { workerCheckout }) };
}
export async function workerProbe(reg: WorkerRegistration, ref: WorkerLaneRef, reconcile = false, signal?: AbortSignal): Promise<WorkerProbe> {
  return (await exchange(reg, { op: "probe", workerId: reg.description.workerId, ref, ...(reconcile && { reconcile: true }) },
    probe, "request", signal)).value;
}

export async function workerVerify(reg: WorkerRegistration, ref: WorkerLaneRef, sessionId: string,
  check: WorkspaceCheck, signal: AbortSignal) {
  return (await exchange(reg, { op: "verify", workerId: reg.description.workerId, ref, sessionId, check },
    workspaceProofSchema, "request", signal)).value;
}

export async function workerOpen(reg: WorkerRegistration, ref: WorkerLaneRef, launch: WorkerLaunch) {
  return (await exchange(reg, { op: "open", workerId: reg.description.workerId, ref, launch }, opened)).value;
}

export async function workerConnect(reg: WorkerRegistration, ref: WorkerLaneRef) {
  const { HostConnection } = await import("../omp/host");
  const { value, child } = await exchange(reg, { op: "attach", workerId: reg.description.workerId, ref }, attached, "attach");
  if (value.sessionFile !== remoteLanePaths(reg.description, ref.laneId).sessionFile) {
    child.kill();
    throw new Error("Worker attached to an unexpected session file");
  }
  return HostConnection.fromWorker(child.stdout, child.stdin, () => child.kill(), value);
}
