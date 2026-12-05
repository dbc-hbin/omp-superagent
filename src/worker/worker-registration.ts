import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  closeSync, constants, fstatSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync,
  renameSync, rmSync, unlinkSync, type Stats,
} from "node:fs";
import { dirname, isAbsolute, join, normalize } from "node:path";
import { Type } from "@sinclair/typebox/type";
import { Value } from "@sinclair/typebox/value";
import { privateDirectory } from "../config/config";
import { stagePrivateFile } from "../config/credentials";
import { parseDirectWorkerDestination, parseWorkerDestination, validRemoteCommand } from "./worker-destination";
import { workerRepositoryHead, workerRepositoryLocation } from "./worker-repository";
import { trustedWorkerPath } from "./worker-trust";
import { WorkerDescriptionSchema, workerDescribeCurrent, workerInitializeDirectPaths, type WorkerDefaultRepository, type WorkerDescription,
  type WorkerGitWorkspace, type WorkerRegistration } from "./worker-wire";

export class WorkerRegistrationError extends Error {
  override readonly name = "WorkerRegistrationError";
}

const repoBinding = { root: Type.String(), repoId: Type.String({ pattern: "^[0-9a-f]{64}$" }) };
const inventory = Type.Array(Type.Object({
  destination: Type.String(),
  identityFile: Type.Optional(Type.String()),
  transport: Type.Optional(Type.Literal("direct")),
  remoteCommand: Type.Optional(Type.String()),
  description: WorkerDescriptionSchema,
  default: Type.Optional(Type.Boolean()),
  defaultRepository: Type.Optional(Type.Union([
    Type.Object(repoBinding, { additionalProperties: false }),
    Type.Object({ ...repoBinding, mode: Type.Literal("current"),
      localCheckout: Type.String({ pattern: "^[0-9a-f]{64}$" }), localPath: Type.Optional(Type.String()) }, { additionalProperties: false }),
  ])),
}));
const fileLimit = 1024 * 1024;
const controls = /[\u0000-\u001f\u007f]/;

export function workerHash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function workerPublicKey(input: string): string {
  const payload = /^ssh-ed25519 ([A-Za-z0-9+/]{68})(?:[ \t]+[^\r\n\0]*)?(?![\s\S])/.exec(input)?.[1];
  if (payload) {
    const blob = Buffer.from(payload, "base64");
    const header = Buffer.from("\0\0\0\x0bssh-ed25519\0\0\0\x20");
    if (blob.length === header.length + 32 && blob.subarray(0, header.length).equals(header))
      return `ssh-ed25519 ${payload}`;
  }
  throw new WorkerRegistrationError("Expected one OpenSSH Ed25519 public key");
}

export function shellWord(value: string): string {
  if (/[\r\n\0]/.test(value)) throw new WorkerRegistrationError("Worker shell arguments must be single-line values");
  return `'${value.replaceAll("'", "'\"'\"'")}'`;
}

export function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

export function checkWorkerFile(stat: Stats, allowedMode: number): void {
  if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.nlink !== 1 ||
    (stat.mode & 0o7777 & ~allowedMode) !== 0 || stat.size > fileLimit)
    throw new WorkerRegistrationError("Worker file must be a bounded, owned regular file with safe permissions");
}

export function readWorkerFile(path: string, allowedMode = 0o600): Buffer | undefined {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) { if (isMissing(error)) return; throw error; }
  try {
    checkWorkerFile(fstatSync(fd), allowedMode);
    return readFileSync(fd);
  } finally { closeSync(fd); }
}

/** Refuse symlinks and unsafe existing permissions; never repair unrelated account paths. */
export function workerDirectory(path: string, allowedMode: number, create = false): void {
  if (create) {
    try { mkdirSync(path, { mode: 0o700 }); }
    catch (error) { if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error; }
  }
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o7777 & ~allowedMode) !== 0)
    throw new WorkerRegistrationError(`Worker directory is not an owned directory with safe permissions: ${path}`);
}

export async function withWorkerWriteLock<T>(path: string, action: () => T | Promise<T>): Promise<T> {
  let lock: Database | undefined;
  try {
    try {
      trustedWorkerPath(dirname(path), [], "directory");
      // Create the private sidecar if needed. Never reopen/close its inode here:
      // closing an unrelated fd can release this process's SQLite file locks.
      try { closeSync(openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)); }
      catch (error) { if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error; }
      checkWorkerFile(lstatSync(path), 0o600);
      lock = new Database(path, { readwrite: true, strict: true });
      lock.run("PRAGMA busy_timeout = 0");
      lock.run("BEGIN EXCLUSIVE");
    } catch (cause) { throw new WorkerRegistrationError(`Worker write lock unavailable: ${path}`, { cause }); }
    // As with Store's writer lock, the OS releases ownership on process exit.
    // Keep the inode: unlinking would let contenders take independent locks.
    return await action();
  } finally { lock?.close(true); }
}

function checkWorkerDirectories(directory: string): void {
  workerDirectory(directory, 0o700);
  workerDirectory(dirname(directory), 0o700);
  trustedWorkerPath(directory, [], "directory");
}

/** Verify the selected key immediately before handing its path to an external process. */
export function checkWorkerIdentity(path: string): void {
  try {
    if (!canonicalPath(path)) throw new WorkerRegistrationError("Worker key path must be canonical");
    checkWorkerDirectories(dirname(path));
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try { checkWorkerFile(fstatSync(fd), 0o600); }
    finally { closeSync(fd); }
  } catch (cause) { throw new WorkerRegistrationError(`Dedicated worker SSH identity is unavailable or unsafe: ${path}`, { cause }); }
}

function endpointFor(stateDir: string, destination: string) {
  return { destination, identityFile: join(stateDir, "workers", `${workerHash(destination)}.key`) };
}

function validateDescription(value: unknown): WorkerDescription {
  if (!Value.Check(WorkerDescriptionSchema, value) || !/^[A-Za-z0-9_-]{1,128}$/.test(value.workerId) ||
    controls.test(value.workerId) || !canonicalPath(value.stateDir) || value.active > value.capacity ||
    (value.pathPlacement ? value.transport !== "direct" : !value.repos.length) ||
    value.repos.some(repo => !/^[0-9a-f]{64}$/.test(repo.id) || controls.test(repo.id) || !canonicalPath(repo.cwd)) ||
    (value.transport === "direct" && value.repos.some(repo => repo.currentWorkspace || repo.trustedCheckout)) ||
    new Set(value.repos.map(repo => repo.id)).size !== value.repos.length)
    throw new WorkerRegistrationError("Invalid worker description");
  return {
    workerId: value.workerId, platform: value.platform, stateDir: value.stateDir,
    repos: value.repos.map(({ id, cwd, currentWorkspace, trustedCheckout }) => ({
      id, cwd, ...(currentWorkspace && { currentWorkspace }), ...(trustedCheckout && { trustedCheckout }),
    })).sort((left, right) => left.id.localeCompare(right.id)),
    capacity: value.capacity, active: value.active, ...(value.transport && { transport: value.transport }),
    ...(value.pathPlacement && { pathPlacement: value.pathPlacement }),
  };
}

function canonicalPath(path: string): boolean {
  return isAbsolute(path) && normalize(path) === path && !controls.test(path);
}

export function defaultCheckoutContains(root: string, path: string): boolean {
  return path === root || path.startsWith(root === "/" ? "/" : `${root}/`);
}

/** Preserve traversal through an explicitly selected pathname, including symlink ancestors. */
export function workerPathSpelling(path: string): string {
  const absolute = isAbsolute(path) ? path : `${process.cwd()}/${path}`;
  return `/${absolute.split("/").filter(part => part && part !== ".").join("/")}`;
}

export async function verifyCurrentDefaultCheckout(checkout: Extract<WorkerDefaultRepository, { mode: "current" }>): Promise<boolean> {
  const source = await workerRepositoryLocation(checkout.localPath ?? checkout.root);
  return source !== null && source.root === checkout.root && source.repoId === checkout.repoId
    && source.subdir === "" && source.localCheckout === checkout.localCheckout;
}

function conflictingDefault(left: WorkerDefaultRepository, right: WorkerDefaultRepository): boolean {
  if (!left.mode && !right.mode) return true;
  const paths = (checkout: WorkerDefaultRepository) => checkout.mode && checkout.localPath
    ? [checkout.root, checkout.localPath] : [checkout.root];
  return paths(left).some(a => paths(right).some(b => defaultCheckoutContains(a, b) || defaultCheckoutContains(b, a)));
}

/** Last verified inventory, not endpoint readiness. Pending keys are not listed. */
export function listWorkers(stateDir: string): WorkerRegistration[] {
  const directory = join(stateDir, "workers");
  try { checkWorkerDirectories(directory); }
  catch (error) { if (isMissing(error)) return []; throw error; }
  const bytes = readWorkerFile(join(directory, "verified.json"));
  if (bytes === undefined) return [];
  const parsed: unknown = JSON.parse(bytes.toString("utf8"));
  if (!Value.Check(inventory, parsed)) throw new WorkerRegistrationError("Invalid verified worker inventory");
  const ids = new Set<string>();
  const destinations = new Set<string>();
  const defaults: WorkerDefaultRepository[] = [];
  return parsed.map(({ destination, identityFile, transport, remoteCommand, description, default: preferred, defaultRepository }) => {
    const verified = validateDescription(description);
    if (ids.has(verified.workerId) || destinations.has(destination))
      throw new WorkerRegistrationError("Conflicting verified worker inventory");
    ids.add(verified.workerId);
    destinations.add(destination);
    if (transport === "direct") {
      if (!parseDirectWorkerDestination(destination) || identityFile !== undefined || !remoteCommand || !validRemoteCommand(remoteCommand)
        || verified.transport !== "direct" || preferred !== undefined || defaultRepository !== undefined)
        throw new WorkerRegistrationError("Conflicting verified worker inventory");
      return { destination, transport, remoteCommand, description: verified };
    }
    if (!identityFile || verified.transport !== undefined || remoteCommand !== undefined ||
        !parseWorkerDestination(destination) || identityFile !== endpointFor(stateDir, destination).identityFile ||
        (defaultRepository && (!preferred || !canonicalPath(defaultRepository.root)
          || ("localPath" in defaultRepository && defaultRepository.localPath !== undefined
            && (!isAbsolute(defaultRepository.localPath) || controls.test(defaultRepository.localPath)
              || workerPathSpelling(defaultRepository.localPath) !== defaultRepository.localPath))
          || defaults.some(other => conflictingDefault(other, defaultRepository))
          || !verified.repos.some(repo => repo.id === defaultRepository.repoId && (!("mode" in defaultRepository) || repo.currentWorkspace)))))
      throw new WorkerRegistrationError("Conflicting verified worker inventory");
    // Legacy boolean-only entries never authorized disclosure from any local checkout.
    if (defaultRepository) defaults.push(defaultRepository);
    return { destination, identityFile, description: verified, ...(defaultRepository && { default: true, defaultRepository }) };
  });
}

type VerifyWorker = (
  endpoint: Pick<WorkerRegistration, "destination" | "identityFile" | "transport" | "remoteCommand">,
  workspace?: Pick<WorkerGitWorkspace, "repoId" | "revision" | "subdir">,
) => Promise<WorkerDescription>;
type EnrollmentResult =
  | { readonly status: "pending"; readonly destination: string; readonly publicKey: string; readonly initCommand: string;
      readonly verificationError?: string }
  | { readonly status: "verified"; readonly destination: string; readonly description: WorkerDescription; readonly default: boolean;
      readonly defaultCurrent?: true };

function pendingEnrollment(destination: string, publicKey: string, current: boolean, verificationError?: string): EnrollmentResult {
  return { status: "pending", destination, publicKey,
    initCommand: `omp-sa worker init --head-key ${shellWord(publicKey)} ${current ? "--current-repo" : "--repo"} /absolute/path/to/repo`, verificationError };
}

function sameEnrollment(before: WorkerDescription, after: WorkerDescription): boolean {
  const { active: _before, ...saved } = before;
  const { active: _after, ...observed } = after;
  return Bun.deepEquals(saved, observed);
}

/** A fresh activity count is meaningful only for the unchanged, verified enrollment. */
export function matchWorkerDescription(verified: WorkerDescription, reply: unknown): WorkerDescription | null {
  const observed = validateDescription(reply);
  return sameEnrollment(verified, observed) ? observed : null;
}

/** Begin without network I/O; a separate invocation verifies the restricted SSH endpoint. */
export async function addWorker(
  options: { readonly stateDir: string; readonly destination: string; readonly defaultRepositoryRoot?: string;
    readonly defaultCurrentRepositoryRoot?: string },
  describe: VerifyWorker,
  describeCurrent = workerDescribeCurrent,
): Promise<EnrollmentResult> {
  const { stateDir, destination, defaultRepositoryRoot, defaultCurrentRepositoryRoot } = options;
  if (!parseWorkerDestination(destination))
    throw new WorkerRegistrationError("Use user@host[:port] or tailscale://user@host[:port]; enclose an IPv6 address in brackets");
  if (defaultRepositoryRoot !== undefined && defaultCurrentRepositoryRoot !== undefined)
    throw new WorkerRegistrationError("Choose either an exact or a current default repository");
  const source = defaultRepositoryRoot === undefined ? null : await workerRepositoryHead(defaultRepositoryRoot);
  if (defaultRepositoryRoot !== undefined && (!source || source.subdir !== ""))
    throw new WorkerRegistrationError("A default worker requires the root of a clean head-side Git checkout with a verifiable network origin");
  const localPath = defaultCurrentRepositoryRoot === undefined ? undefined : workerPathSpelling(defaultCurrentRepositoryRoot);
  const current = localPath === undefined ? null : await workerRepositoryLocation(localPath);
  if (localPath !== undefined && (controls.test(localPath) || !current || current.subdir !== "" || !canonicalPath(current.root)))
    throw new WorkerRegistrationError("A current default worker requires a head-side Git checkout root with a verifiable network origin");
  const proposed: WorkerDefaultRepository | null = current && localPath !== undefined
    ? { mode: "current", root: current.root, repoId: current.repoId, localCheckout: current.localCheckout,
      ...(localPath !== current.root && { localPath }) }
    : source ? { root: source.root, repoId: source.repoId } : null;
  trustedWorkerPath(stateDir, [], "profile");
  privateDirectory(stateDir);
  const directory = join(stateDir, "workers");
  workerDirectory(directory, 0o700, true);
  return await withWorkerWriteLock(join(directory, "write.lock"), async () => {
    const registrations = listWorkers(stateDir);
    const previous = registrations.find(worker => worker.destination === destination);
    if (previous?.transport === "direct")
      throw new WorkerRegistrationError("This destination is registered as a direct worker; use worker add --direct");
    if (proposed && registrations.some(worker => worker.defaultRepository && worker !== previous
      && conflictingDefault(worker.defaultRepository, proposed)))
      throw new WorkerRegistrationError("A different verified worker is already the default for this checkout or placement mode");
    const endpoint = endpointFor(stateDir, destination);
    if (!previous && !lstatSync(endpoint.identityFile, { throwIfNoEntry: false }))
      return pendingEnrollment(destination, await createIdentity(endpoint.identityFile, directory), current !== null);
    checkWorkerIdentity(endpoint.identityFile);

    let observed: WorkerDescription;
    try { observed = await describe(endpoint); }
    catch (cause) {
      const message = "Worker could not be verified using its dedicated key and a known SSH host key";
      if (previous) throw new WorkerRegistrationError(message, { cause });
      return pendingEnrollment(destination, await identityPublicKey(endpoint.identityFile), current !== null, message);
    }
    const description = validateDescription(observed);
    if (description.transport !== undefined) throw new WorkerRegistrationError("The endpoint did not answer as a restricted worker");
    if (previous) {
      if (!sameEnrollment(previous.description, description))
        throw new WorkerRegistrationError("Worker description no longer matches the verified enrollment");
    } else if (registrations.some(worker => worker.description.workerId === description.workerId)) {
      throw new WorkerRegistrationError("Worker identity is already verified at a different SSH destination");
    }
    if (proposed) {
      if (!description.repos.some(repo => repo.id === proposed.repoId && (!proposed.mode || repo.currentWorkspace)))
        throw new WorkerRegistrationError(proposed.mode
          ? "Worker is not approved for a current default on this repository"
          : "Worker is not approved for the default repository identity");
      // Do not send the head-side path (or a revision for an unapproved repo).
      let scoped: WorkerDescription;
      checkWorkerIdentity(endpoint.identityFile);
      try {
        scoped = validateDescription(source
          ? await describe(endpoint, { repoId: proposed.repoId, subdir: "", revision: source.revision })
          : await describeCurrent(endpoint, { repoId: proposed.repoId, subdir: "" }));
      }
      catch (cause) {
        throw new WorkerRegistrationError(proposed.mode
          ? "Worker could not verify the current default checkout"
          : "Worker could not verify the default repository at the requested Git revision", { cause });
      }
      if (!sameEnrollment(description, scoped))
        throw new WorkerRegistrationError("Worker description no longer matches the verified enrollment");
      if (proposed.mode === "current" && !await verifyCurrentDefaultCheckout(proposed))
        throw new WorkerRegistrationError("The selected local checkout changed during current default enrollment");
    }
    const defaultRepository = proposed ?? previous?.defaultRepository;
    const registration = { ...endpoint, description, ...(defaultRepository && { default: true, defaultRepository }) };
    if (!Bun.deepEquals(registration, previous)) writeInventory(directory, registrations, previous, registration);
    return { status: "verified", destination, description, default: defaultRepository !== undefined,
      ...(defaultRepository?.mode === "current" && { defaultCurrent: true }) };
  });
}

function writeInventory(directory: string, registrations: readonly WorkerRegistration[],
  previous: WorkerRegistration | undefined, registration: WorkerRegistration): void {
  const updated = previous ? registrations.map(worker => worker === previous ? registration : worker)
    : [...registrations, registration];
  const path = join(directory, "verified.json");
  const temporary = stagePrivateFile(path, `${JSON.stringify(updated, null, 2)}\n`);
  try { renameSync(temporary, path); }
  finally {
    try { unlinkSync(temporary); }
    catch (error) { if (!isMissing(error)) throw error; }
  }
}

/** Register a worker reached through the operator's ordinary SSH login.
 * An explicit path-only bootstrap reuses worker init without modifying SSH access. */
export async function addDirectWorker(
  options: { readonly stateDir: string; readonly destination: string; readonly remoteCommand?: string;
    readonly initPaths?: { readonly capacity?: number } },
  describe: VerifyWorker,
): Promise<Extract<EnrollmentResult, { status: "verified" }>> {
  const { stateDir, destination, initPaths } = options;
  const remoteCommand = options.remoteCommand ?? "omp-sa";
  const capacity = initPaths?.capacity ?? 1;
  if (!parseDirectWorkerDestination(destination))
    throw new WorkerRegistrationError("Direct worker destination must be an SSH host or config alias, optionally user@host and :port");
  if (!validRemoteCommand(remoteCommand)) throw new WorkerRegistrationError("Invalid remote omp-sa command");
  trustedWorkerPath(stateDir, [], "profile");
  privateDirectory(stateDir);
  const directory = join(stateDir, "workers");
  workerDirectory(directory, 0o700, true);
  return await withWorkerWriteLock(join(directory, "write.lock"), async () => {
    const registrations = listWorkers(stateDir);
    const previous = registrations.find(worker => worker.destination === destination);
    if (previous && previous.transport !== "direct")
      throw new WorkerRegistrationError("This destination is a restricted enrollment; direct registration would not replace it");
    if (initPaths && previous && !previous.description.pathPlacement)
      throw new WorkerRegistrationError("This direct enrollment does not allow path placement; initialization would not replace it");
    if (previous && initPaths?.capacity !== undefined && previous.description.capacity !== capacity)
      throw new WorkerRegistrationError("Direct worker capacity differs from the existing enrollment; initialization would not replace it");
    const endpoint = { destination, transport: "direct" as const, remoteCommand };
    const initialize = initPaths && !previous;
    let observed: WorkerDescription;
    try { observed = initialize ? await workerInitializeDirectPaths(endpoint, capacity) : await describe(endpoint); }
    catch (cause) {
      if (initialize)
        throw new WorkerRegistrationError("Direct worker initialization was not verified. Check the SSH host key and make sure the worker supports --init-paths. If already initialized, use worker add --direct to verify the saved policy", { cause });
      throw new WorkerRegistrationError(`Direct worker could not be verified. Check that \`ssh ${destination}\` works without a prompt and that \`${remoteCommand}\` runs omp-sa on the worker (see --remote-command)`, { cause });
    }
    const description = validateDescription(observed);
    if (description.transport !== "direct") throw new WorkerRegistrationError("The worker did not answer as a direct worker");
    if (initialize && (!description.pathPlacement || description.repos.length !== 0 || description.capacity !== capacity))
      throw new WorkerRegistrationError("The worker did not confirm a path-only direct policy");
    if (previous && !sameEnrollment(previous.description, description))
      throw new WorkerRegistrationError("Worker description no longer matches the verified enrollment");
    if (!previous && registrations.some(worker => worker.description.workerId === description.workerId))
      throw new WorkerRegistrationError("Worker identity is already verified at a different SSH destination");
    const registration: WorkerRegistration = { ...endpoint, description };
    if (!Bun.deepEquals(registration, previous)) writeInventory(directory, registrations, previous, registration);
    return { status: "verified", destination, description, default: false };
  });
}

async function identityPublicKey(path: string): Promise<string> {
  checkWorkerIdentity(path);
  const keygen = Bun.spawn(["ssh-keygen", "-y", "-f", path],
    { stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: 10_000 });
  const [key, code] = await Promise.all([new Response(keygen.stdout).text(), keygen.exited]);
  if (code !== 0) throw new WorkerRegistrationError("Could not read the dedicated worker SSH identity");
  return workerPublicKey(key.trimEnd());
}

async function createIdentity(path: string, directory: string): Promise<string> {
  const temporary = mkdtempSync(join(directory, ".identity-"));
  try {
    const generated = join(temporary, "head");
    const keygen = Bun.spawn(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-C", "omp-sa-worker", "-f", generated],
      { stdin: "ignore", stdout: "ignore", stderr: "ignore", timeout: 10_000 });
    if (await keygen.exited !== 0) throw new WorkerRegistrationError("Could not generate a dedicated worker SSH key");
    const publicKey = workerPublicKey(readFileSync(`${generated}.pub`, "utf8").trimEnd());
    checkWorkerFile(lstatSync(generated), 0o600);
    linkSync(generated, path);
    return publicKey;
  } finally { rmSync(temporary, { recursive: true, force: true }); }
}
