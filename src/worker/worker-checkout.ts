import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { Type, type Static } from "@sinclair/typebox/type";
import { assertWorkerGitRead, assertWorkerGitStartup } from "./worker-git-startup";
import { gitWorkerRepository, workerCurrentRevision, workerIndexHasOrdinaryFiles, workerMemoryRepositoryMatches,
  workerRepositoryHead, workerRepositoryIdentity } from "./worker-repository";
import { WorkerRefusal } from "./worker-request";
import { trustedWorkerPath } from "./worker-trust";
import { workerCheckoutSchema, workerRevisionSchema, type WorkerPolicy, type WorkerRepo, type WorkerWorkspace } from "./worker-wire";

export const workerCheckoutPinSchema = Type.Object({
  repoRoot: Type.String(), gitDir: Type.String(), subdir: Type.String(), repoId: Type.String(),
  checkoutIdentity: workerCheckoutSchema, revision: workerRevisionSchema,
}, { additionalProperties: false });
export type WorkerCheckoutPin = Readonly<Static<typeof workerCheckoutPinSchema>>;
export type WorkerCheckoutProof = Pick<WorkerCheckoutPin, "checkoutIdentity" | "revision">;

export function privateWorkerDirectory(directory: string, create = false): boolean {
  if (create) mkdirSync(directory, { mode: 0o700, recursive: true });
  const info = lstatSync(directory, { throwIfNoEntry: false });
  if (!info) return false;
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o777) !== 0o700
    || realpathSync(directory) !== directory) throw new WorkerRefusal("Worker storage must be canonical and private (0700)");
  return true;
}

function within(root: string, candidate: string): boolean {
  const suffix = relative(root, candidate);
  return !isAbsolute(suffix) && suffix !== ".." && !suffix.startsWith(`..${sep}`);
}

export async function enrolledRepo(policy: WorkerPolicy, repo: WorkerRepo): Promise<string> {
  const root = lstatSync(repo.cwd, { throwIfNoEntry: false });
  const uid = process.getuid?.();
  if (!root?.isDirectory() || root.uid !== uid || (root.mode & 0o022) !== 0 || realpathSync(repo.cwd) !== repo.cwd
    || within(policy.stateDir, repo.cwd) || within(repo.cwd, policy.stateDir))
    throw new WorkerRefusal("Enrolled repository must be a canonical checkout separate from worker storage");
  const [top, id, gitDir] = await Promise.all([
    gitWorkerRepository(repo.cwd, ["rev-parse", "--show-toplevel"]),
    workerRepositoryIdentity(repo.cwd),
    gitWorkerRepository(repo.cwd, ["rev-parse", "--absolute-git-dir"]),
  ]);
  const gitPath = gitDir?.replace(/\n$/, "");
  const stat = gitPath && lstatSync(gitPath, { throwIfNoEntry: false });
  if (top !== `${repo.cwd}\n` || id !== repo.id || !gitPath || !isAbsolute(gitPath)
    || !stat || !stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o022) !== 0 || realpathSync(gitPath) !== gitPath)
    throw new WorkerRefusal("Configured checkout does not match its enrolled Git identity");
  return gitPath;
}

/** Durable identity of the enrolled physical checkout, not its mutable documents. */
export function workerCheckoutIdentity(repoRoot: string, gitDir: string, cwd: string): string | null {
  const uid = process.getuid?.();
  if (uid === undefined || !within(repoRoot, cwd)) return null;
  try {
    trustedWorkerPath(repoRoot, [], "directory");
    for (let dir = cwd; dir !== repoRoot; dir = dirname(dir)) {
      const stat = lstatSync(dir, { throwIfNoEntry: false });
      if (!stat?.isDirectory() || stat.uid !== uid || (stat.mode & 0o022) !== 0) return null;
    }
    const identities = [repoRoot, gitDir, cwd].map(path => {
      const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
      return stat?.isDirectory() && stat.uid === BigInt(uid) && (stat.mode & 0o022n) === 0n
        && realpathSync(path) === path ? `${stat.dev}:${stat.ino}` : null;
    });
    return identities.includes(null) ? null : identities.join("/");
  } catch (error) {
    if (error instanceof WorkerRefusal || error instanceof Error && "code" in error
      && ["ENOENT", "ENOTDIR", "EACCES", "ELOOP"].includes(String(error.code))) return null;
    throw error;
  }
}

export function matchesWorkerCheckoutDirectory(cwd: string, pin: WorkerCheckoutPin): boolean {
  return join(pin.repoRoot, pin.subdir) === cwd && join(pin.repoRoot, ".git") === pin.gitDir
    && workerCheckoutIdentity(pin.repoRoot, pin.gitDir, cwd) === pin.checkoutIdentity;
}

/** Re-attest the physical checkout and base commit for the exact native session. */
export async function attestWorkerCheckout(cwd: string, pin: WorkerCheckoutPin): Promise<WorkerCheckoutProof> {
  const observe = () => {
    // "." denotes the directory stock OMP actually entered, even if its
    // former pathname (still in session metadata) now names another inode.
    const { dev, ino } = lstatSync(".", { bigint: true });
    const observed = workerCheckoutIdentity(pin.repoRoot, pin.gitDir, cwd);
    return observed?.endsWith(`/${dev}:${ino}`) && join(pin.repoRoot, pin.subdir) === cwd ? observed : null;
  };
  const checkoutIdentity = observe();
  if (checkoutIdentity !== pin.checkoutIdentity)
    throw new WorkerRefusal("Worker-current checkout directories changed during native attestation");
  await assertWorkerGitRead(pin.repoRoot, pin.gitDir);
  const revision = await workerCurrentRevision(pin.repoRoot, pin.gitDir, cwd, pin.repoId);
  if (revision !== pin.revision || observe() !== checkoutIdentity)
    throw new WorkerRefusal("Worker-current checkout identity or Git revision changed during native attestation");
  return { checkoutIdentity, revision };
}

function workspaceDirectory(repo: WorkerRepo, subdir: string): string {
  const cwd = join(repo.cwd, subdir);
  if (!lstatSync(cwd, { throwIfNoEntry: false })?.isDirectory() || realpathSync(cwd) !== cwd || !within(repo.cwd, cwd))
    throw new WorkerRefusal("Worker subdirectory is not a canonical directory inside its enrolled checkout");
  return cwd;
}

/** First placement only reads the worker's physical binding and base commit, not its changed files. */
export async function workerCurrentCheckout(repo: WorkerRepo, subdir: string, gitDir = join(repo.cwd, ".git")) {
  if (!repo.currentWorkspace) throw new WorkerRefusal("Worker-current placement is not approved for this repository");
  const cwd = workspaceDirectory(repo, subdir);
  const workerCheckout = workerCheckoutIdentity(repo.cwd, gitDir, cwd);
  if (!workerCheckout) throw new WorkerRefusal("Worker-current requires an owned physical checkout");
  for (let dir = cwd; dir !== repo.cwd; dir = dirname(dir)) {
    if (lstatSync(join(dir, ".git"), { throwIfNoEntry: false }))
      throw new WorkerRefusal("Worker-current placement cannot select a nested Git checkout");
  }
  await assertWorkerGitStartup(repo);
  if (!repo.trustedCheckout && !await workerIndexHasOrdinaryFiles(repo.cwd, gitDir))
    throw new WorkerRefusal("Worker-current placement requires a verifiable index without submodules");
  const revision = await workerCurrentRevision(repo.cwd, gitDir, cwd, repo.id);
  if (!revision || workerCheckout !== workerCheckoutIdentity(repo.cwd, gitDir, cwd))
    throw new WorkerRefusal("Worker-current checkout identity or Git base could not be verified");
  return { revision, workerCheckout };
}

export async function boundWorkspace(repo: WorkerRepo, ref: Pick<WorkerWorkspace, "revision" | "subdir" | "workerCheckout">,
  continuation?: { readonly gitDir: string; readonly checkoutIdentity: string }): Promise<string> {
  const cwd = workspaceDirectory(repo, ref.subdir);
  if (ref.workerCheckout) {
    const observed = await workerCurrentCheckout(repo, ref.subdir, continuation?.gitDir);
    if (observed.workerCheckout !== ref.workerCheckout || observed.revision !== ref.revision
      || continuation && observed.workerCheckout !== continuation.checkoutIdentity)
      throw new WorkerRefusal("Worker-current placement no longer matches the original checkout and Git revision");
    return cwd;
  }
  if (continuation) {
    const { gitDir, checkoutIdentity } = continuation;
    const unchanged = () => workerCheckoutIdentity(repo.cwd, gitDir, cwd) === checkoutIdentity;
    if (!unchanged()) throw new WorkerRefusal("Worker continuation no longer matches the original checkout and Git revision");
    // Trusted startup already verifies the index, including approved submodules.
    // In either mode, check the exact Git binding after the asynchronous scan.
    await assertWorkerGitStartup(repo);
    if ((!repo.trustedCheckout && !await workerIndexHasOrdinaryFiles(repo.cwd, gitDir))
      || !await workerMemoryRepositoryMatches(cwd, { ...ref, repoId: repo.id, repoRoot: repo.cwd, gitDir }) || !unchanged())
      throw new WorkerRefusal("Worker continuation no longer matches the original checkout and Git revision");
    return cwd;
  }
  const observed = await workerRepositoryHead(cwd);
  if (!observed || observed.repoId !== repo.id || observed.revision !== ref.revision || observed.subdir !== ref.subdir)
    throw new WorkerRefusal("Worker checkout must be clean at the exact requested Git revision and subdirectory");
  return cwd;
}

const claimName = "omp-sa-checkout.lock";
type CheckoutClaim = { readonly gitDir: string; readonly attempt: string; readonly checkoutIdentity?: string };

/** Occupancy is only a readiness hint; an exclusive claim still arbitrates simultaneous opens. */
export function checkoutClaimed(gitDir: string): boolean {
  return !!lstatSync(join(gitDir, claimName), { throwIfNoEntry: false });
}

function readClaim(gitDir: string) {
  const path = join(gitDir, claimName);
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) return null;
  if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o777) !== 0o600 || info.size > 128)
    throw new WorkerRefusal("Checkout reservation is not a private worker claim");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const opened = fstatSync(fd);
    if (opened.dev !== info.dev || opened.ino !== info.ino || opened.size !== info.size)
      throw new WorkerRefusal("Checkout reservation changed during verification");
    return { value: readFileSync(fd, "utf8"), info };
  } finally { closeSync(fd); }
}

export function syncDirectory(path: string): void {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

/** One physical checkout can be used by only one resident lane, even across enrolled keys. */
export function reserveCheckout({ gitDir, attempt }: CheckoutClaim): void {
  const temporary = join(gitDir, `.omp-sa-${attempt}.tmp`);
  const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    try {
      writeFileSync(fd, attempt);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    linkSync(temporary, join(gitDir, claimName));
    syncDirectory(gitDir);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EEXIST")
      throw new WorkerRefusal("An independent worker lane already reserves this checkout");
    throw error;
  } finally { unlinkSync(temporary); }
}

export function ownsCheckout({ gitDir, attempt }: CheckoutClaim): boolean {
  return realpathSync(gitDir) === gitDir && readClaim(gitDir)?.value === attempt;
}

/** Never remove another attempt's claim. The lane ledger serializes release of our own claim. */
export function releaseCheckout({ gitDir, attempt, checkoutIdentity }: CheckoutClaim): void {
  if (realpathSync(gitDir) !== gitDir) throw new WorkerRefusal("Checkout reservation directory changed");
  const claim = readClaim(gitDir);
  if (claim?.value !== attempt) return;
  if (checkoutIdentity) {
    // A replaced work directory can cause launch to fail without moving the
    // claim. Match the metadata directory that actually holds the lock.
    const git = lstatSync(gitDir, { bigint: true });
    if (`${git.dev}:${git.ino}` !== checkoutIdentity.split("/")[1])
      throw new WorkerRefusal("Checkout reservation directory changed");
  }
  const path = join(gitDir, claimName);
  const current = lstatSync(path, { throwIfNoEntry: false });
  if (!current || claim.info.dev !== current.dev || claim.info.ino !== current.ino)
    throw new WorkerRefusal("Checkout reservation changed before release");
  unlinkSync(path);
  syncDirectory(gitDir);
}
