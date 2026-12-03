import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { workerCheckoutIdentity, workerDirectoryIdentity } from "./worker-checkout";
import { checkWorkerFile, readWorkerFile } from "./worker-registration";
import { gitWorkerRepository, workerIndexHasOrdinaryFiles } from "./worker-repository";
import { WorkerRefusal } from "./worker-request";
import { trustedWorkerPath } from "./worker-trust";
import type { WorkerRepo } from "./worker-wire";

const gitSettings = [
  /^core\.(repositoryformatversion|filemode|bare|logallrefupdates|ignorecase|precomposeunicode|symlinks|autocrlf|eol|safecrlf)$/,
  /^extensions\.objectformat$/,
  /^remote\.[A-Za-z0-9._/-]+\.(url|pushurl|fetch|push|tagopt|prune|prunetags|mirror|followremotehead)$/,
  /^branch\.[A-Za-z0-9._/-]+\.(remote|merge|rebase|pushremote|description)$/,
  /^user\.(name|email|useconfigonly)$/,
];
// These preferences choose behavior for explicit Git operations, not startup executables.
const trustedGitPreferences = /^(?:fetch\.prune|pull\.(?:ff|rebase)|push\.default)$/u;
const filterKey = /^filter\.[A-Za-z0-9._/-]+\.(clean|smudge|process|required)$/u;
const moduleKey = /^submodule\.(.+)\.(path|url|update|branch|ignore|active|fetchrecursesubmodules|shallow)$/u;
const moduleUpdates = new Set(["checkout", "rebase", "merge", "none"]);
const controls = /[\u0000-\u001f\u007f\\]/u;

type ConfigEntry = readonly [key: string, value: string];
type GitCheckout = { readonly cwd: string; readonly gitDir: string; readonly submodule?: true };

export interface WorkerDirectoryGitBinding {
  readonly repoRoot: string;
  readonly gitDir: string;
  readonly checkoutIdentity: string;
  readonly gitMetadata: { readonly path: string; readonly identity: string };
}

function readGitRoute(path: string): string | undefined {
  const bytes = readWorkerFile(path, 0o644);
  if (!bytes) return;
  // A replacement character must not turn an on-disk path into a different lease.
  try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch (error) {
    if (!(error instanceof TypeError)) throw error;
    throw new WorkerRefusal("Worker Git metadata path is not valid UTF-8");
  }
}

function gitfilePath(marker: string): string | undefined {
  return /^gitdir: ([^\r\n]+)\r?\n?$/u.exec(readGitRoute(marker) ?? "")?.[1];
}

/** Resolve the nearest Git metadata binding without running Git or reading mutable worktree files. */
export function workerDirectoryGitBinding(cwd: string): WorkerDirectoryGitBinding | undefined {
  for (let repoRoot = cwd; ; repoRoot = dirname(repoRoot)) {
    const marker = join(repoRoot, ".git");
    const entry = lstatSync(marker, { throwIfNoEntry: false });
    if (!entry) {
      // Git also discovers metadata rooted directly in an ancestor, with no .git entry.
      const exists = (name: string) => !!lstatSync(join(repoRoot, name), { throwIfNoEntry: false });
      if (exists("HEAD") && (exists("commondir") || exists("objects") && exists("refs")))
        throw new WorkerRefusal("Worker directory does not support bare Git repositories");
      if (dirname(repoRoot) === repoRoot) return;
      continue;
    }
    let path = marker;
    let gitDir = marker;
    if (!entry.isDirectory()) {
      const location = gitfilePath(marker);
      if (!location) throw new WorkerRefusal("Worker directory has unverifiable Git metadata");
      path = trustedWorkerPath(resolve(repoRoot, location), [], "directory");
      const raw = isAbsolute(location) ? location : `${repoRoot}/${location}`;
      // Git strips line endings (not spaces) from commondir and follows
      // symlinks in the raw gitfile path before interpreting parent traversal.
      const relative = readGitRoute(join(path, "commondir"))?.replace(/[\r\n]+$/u, "");
      const backlink = readGitRoute(join(path, "gitdir"))?.replace(/[ \t\r\n\v\f]+$/u, "");
      if (realpathSync.native(raw) !== path || relative !== "../.." || backlink !== marker || basename(dirname(path)) !== "worktrees" ||
        lstatSync(join(path, "config.worktree"), { throwIfNoEntry: false }))
        throw new WorkerRefusal("Worker directory is not an independently verified linked worktree");
      gitDir = dirname(dirname(path));
    }
    trustedWorkerPath(gitDir, [], "directory");
    const checkoutIdentity = workerCheckoutIdentity(repoRoot, gitDir, cwd);
    const identity = workerDirectoryIdentity(path);
    if (!checkoutIdentity || !identity || lstatSync(join(gitDir, "commondir"), { throwIfNoEntry: false }))
      throw new WorkerRefusal("Worker Git metadata is not a canonical physical checkout");
    return { repoRoot, gitDir, checkoutIdentity, gitMetadata: { path, identity } };
  }
}

function safeRelative(path: string): boolean {
  return !!path && !isAbsolute(path) && !controls.test(path) &&
    path.split("/").every(part => part && part !== "." && part !== ".." && part.toLowerCase() !== ".git");
}

function moduleValue(key: string, value: string): boolean {
  if (key === "update") return moduleUpdates.has(value);
  if (key !== "url") return true;
  // Known Git network protocols, scp-style SSH and ordinary local/relative paths.
  // No external remote-helper transport selectors (name::payload).
  return !!value && !controls.test(value) && !value.startsWith("-") && !value.includes("::") &&
    (!value.includes("://") || /^(?:https?|ssh|git|file):\/\//u.test(value));
}

async function configEntries(cwd: string, path: string): Promise<ConfigEntry[]> {
  const values = await gitWorkerRepository(cwd, ["config", "--file", path, "--no-includes", "--null", "--list"]);
  if (values === "") return [];
  if (!values?.endsWith("\0")) throw new WorkerRefusal("Worker startup could not read bounded local Git configuration");
  return values.slice(0, -1).split("\0").map(entry => {
    const newline = entry.indexOf("\n");
    return newline < 0 ? [entry, ""] : [entry.slice(0, newline), entry.slice(newline + 1)];
  });
}

async function assertConfig(checkout: GitCheckout, trusted: boolean): Promise<void> {
  const { cwd, gitDir, submodule } = checkout;
  const configFile = join(gitDir, "config");
  try {
    checkWorkerFile(lstatSync(configFile), 0o644);
    if (lstatSync(join(gitDir, "config.worktree"), { throwIfNoEntry: false })) throw new Error();
  } catch {
    throw new WorkerRefusal("Worker startup requires an owned regular Git config without worktree overrides");
  }
  const values = await configEntries(cwd, configFile);
  const worktrees = values.filter(([key]) => key === "core.worktree");
  if (values.some(([key, value]) => {
    if (gitSettings.some(allowed => allowed.test(key)))
      return trusted && /^remote\..+\.(url|pushurl)$/u.test(key) && !moduleValue("url", value);
    if (!trusted) return true;
    if (trustedGitPreferences.test(key) || filterKey.test(key) || key === "submodule.active") return false;
    if (submodule && key === "core.worktree")
      return worktrees.length !== 1 || !value || controls.test(value) || resolve(gitDir, value) !== cwd;
    const [, name, field] = moduleKey.exec(key) ?? [];
    return !name || !field || !safeRelative(name) || field === "path" || !moduleValue(field, value);
  })) throw new WorkerRefusal("Worker startup refuses nonstandard local Git configuration (including hooks and includes; filters require checkout opt-in)");
}

/** Read-only Git plumbing does not run configured filters or inspect submodules. */
export async function assertWorkerGitRead(cwd: string, gitDir: string): Promise<void> {
  if (lstatSync(join(gitDir, "commondir"), { throwIfNoEntry: false }))
    throw new WorkerRefusal("Worker-current checkout cannot use a shared Git metadata directory");
  await assertConfig({ cwd, gitDir }, true);
}

async function moduleNames(cwd: string): Promise<Map<string, string>> {
  const path = join(cwd, ".gitmodules");
  const modules = new Map<string, string>();
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) return modules;
  checkWorkerFile(info, 0o644);
  const names = new Set<string>();
  for (const [key, value] of await configEntries(cwd, path)) {
    const [, name, field] = moduleKey.exec(key) ?? [];
    if (!name || !field || !safeRelative(name) || !moduleValue(field, value))
      throw new WorkerRefusal("Worker startup refuses nonstandard submodule declarations");
    if (field !== "path") continue;
    if (!safeRelative(value) || names.has(name) || modules.has(value))
      throw new WorkerRefusal("Worker startup requires uniquely bound submodule paths");
    names.add(name);
    modules.set(value, name);
  }
  return modules;
}

function initializedModule(parent: GitCheckout, path: string, name: string): GitCheckout | undefined {
  const cwd = join(parent.cwd, path);
  const info = lstatSync(cwd, { throwIfNoEntry: false });
  if (!info) return;
  trustedWorkerPath(cwd, [], "directory");
  const marker = join(cwd, ".git");
  const metadata = lstatSync(marker, { throwIfNoEntry: false });
  if (!metadata) {
    if (readdirSync(cwd).length) throw new WorkerRefusal("Worker submodule has no verified Git metadata");
    return;
  }
  let gitDir = marker;
  if (!metadata.isDirectory()) {
    const gitfile = gitfilePath(marker);
    if (!gitfile || controls.test(gitfile)) throw new WorkerRefusal("Worker submodule has an invalid Git marker");
    gitDir = resolve(cwd, gitfile);
    if (gitDir !== join(parent.gitDir, "modules", name))
      throw new WorkerRefusal("Worker submodule Git metadata is outside its parent checkout binding");
  }
  trustedWorkerPath(gitDir, [], "directory");
  if (realpathSync(gitDir) !== gitDir || lstatSync(join(gitDir, "commondir"), { throwIfNoEntry: false }))
    throw new WorkerRefusal("Worker submodule does not have independent local Git metadata");
  return { cwd, gitDir, submodule: true };
}

async function assertTrustedModules(checkout: GitCheckout, budget: { left: number }, depth: number): Promise<void> {
  const names = await moduleNames(checkout.cwd);
  if (!await workerIndexHasOrdinaryFiles(checkout.cwd, checkout.gitDir, async path => {
    const name = names.get(path);
    if (!name || depth >= 8 || --budget.left < 0) return false;
    const module = initializedModule(checkout, path, name);
    if (module) {
      await assertConfig(module, true);
      const layout = await gitWorkerRepository(module.cwd, ["rev-parse", "--path-format=absolute",
        "--show-toplevel", "--absolute-git-dir", "--git-common-dir"]);
      if (layout !== `${module.cwd}\n${module.gitDir}\n${module.gitDir}\n`)
        throw new WorkerRefusal("Worker submodule layout no longer matches its validated Git metadata");
      await assertTrustedModules(module, budget, depth + 1);
    }
    return true;
  })) throw new WorkerRefusal("Worker startup could not verify the enrolled submodule layout");
}

/** Verify Git's effective layout with the same config policy at admission and live attestation. */
export async function attestWorkerDirectoryGit(cwd: string, binding: WorkerDirectoryGitBinding): Promise<void> {
  const { repoRoot, gitDir, gitMetadata } = binding;
  await assertConfig({ cwd: repoRoot, gitDir }, false);
  const layout = await gitWorkerRepository(cwd, ["rev-parse", "--path-format=absolute", "--show-toplevel",
    "--absolute-git-dir", "--git-common-dir"]);
  if (layout !== `${repoRoot}\n${gitMetadata.path}\n${gitDir}\n`)
    throw new WorkerRefusal("Worker directory Git layout or physical binding changed");
}

/** Explicit native lane work may use enrolled local filters. */
export async function assertWorkerGitStartup(repo: WorkerRepo): Promise<void> {
  const checkout: GitCheckout = { cwd: repo.cwd, gitDir: join(repo.cwd, ".git") };
  await assertConfig(checkout, repo.trustedCheckout === true);
  if (!repo.trustedCheckout) return;
  try {
    trustedWorkerPath(checkout.cwd, [], "directory");
    trustedWorkerPath(checkout.gitDir, [], "directory");
    await assertTrustedModules(checkout, { left: 128 }, 0);
  } catch (error) {
    if (error instanceof WorkerRefusal) throw error;
    throw new WorkerRefusal("Worker startup could not verify local submodule configuration");
  }
}
