import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { managedUlwLaunch } from "../src/omp/managed-super";
import { workerDirectoryGitBinding } from "../src/worker/worker-git-startup";
import { prepareWorkerMemory, workerMemoryPaths,
  type WorkerMemoryBinding } from "../src/worker/worker-memory-storage";
import { workerDirectoryMemoryCheckout, workerMemoryCheckoutStamp, workerMemoryRepositoryMatches,
  workerRepositoryIdentity } from "../src/worker/worker-repository";

const bank = "fixture-project";
const bankKey = "00000000-0000-4000-8000-000000000000";
const fixtureCheckout = (repoRoot: string) => ({ repoRoot, gitDir: join(repoRoot, ".git"),
  repoId: "a".repeat(64), revision: "b".repeat(40), subdir: "" });
test("the opted-in lane restores its original physical bank without mutating any native settings except dbPath", () => {
  const dir = mkdtempSync(join(realpathSync("/tmp"), "worker-memory-"));
  try {
    const launch = { cwd: dir, sessionFile: join(dir, "lane", "session.jsonl") };
    mkdirSync(join(dir, "lane"), { mode: 0o700 });
    const request = { key: bankKey, checkout: fixtureCheckout(dir) };
    const profile = { version: 2, agentDir: dir, dataDir: dir, sessionsDir: dir } as const;
    const plan = { profile, bank: bank };
    const first = prepareWorkerMemory(request, launch, plan);
    const { dir: memoryDir, dbPath, base } = workerMemoryPaths({ key: request.key, bank: plan.bank, sessionFile: launch.sessionFile });
    expect(first.config).toEqual({ mnemopi: { dbPath: base } });
    expect(prepareWorkerMemory({ ...request, previous: first.binding }, launch, plan)).toEqual(first);
    const archivedProof = join(memoryDir, "fact-proofs.sqlite");
    writeFileSync(archivedProof, "retired optional evidence", { mode: 0o600 });
    const previous = { ...first.binding, proof: "1:2" };
    expect(prepareWorkerMemory({ ...request, previous }, launch, plan).binding).toEqual(previous);
    expect(readFileSync(archivedProof, "utf8")).toBe("retired optional evidence");
    expect(() => prepareWorkerMemory({ ...request, previous: first.binding }, launch,
      { ...plan, profile: { ...profile, agentDir: "/other-agent" } })).toThrow("profile");
    symlinkSync(dbPath, `${dbPath}-wal`);
    expect(() => prepareWorkerMemory({ ...request, previous: first.binding }, launch, plan)).toThrow("non-private");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a directory lane can reopen its private bank only for the same project", () => {
  const dir = mkdtempSync(join(realpathSync("/tmp"), "worker-memory-"));
  try {
    const launch = { cwd: join(dir, "sub"), sessionFile: join(dir, "lane", "session.jsonl") };
    mkdirSync(join(dir, "lane"), { mode: 0o700 });
    const project = { repoId: "a".repeat(64), subdir: "sub" };
    const checkout = { repoRoot: dir, gitDir: join(dir, ".git"), ...project, project };
    const request = { key: bankKey, checkout };
    const plan = { profile: { version: 2, agentDir: dir, dataDir: dir, sessionsDir: dir } as const, bank: bank };
    const first = prepareWorkerMemory(request, launch, plan);
    expect(first.binding.project).toEqual(project);
    expect(prepareWorkerMemory({ ...request, previous: first.binding }, launch, plan)).toEqual(first);
    for (const different of [{ ...project, repoId: "c".repeat(64) }, { ...project, subdir: "other" }]) {
      expect(() => prepareWorkerMemory({ ...request, checkout: { ...checkout, ...different, project: different },
        previous: first.binding }, launch, plan)).toThrow("project binding changed");
      expect(() => prepareWorkerMemory({ ...request, checkout: { ...checkout, project: different } },
        launch, plan)).toThrow("does not match its project");
    }
    const { project: _project, ...unbound } = checkout;
    expect(() => prepareWorkerMemory({ ...request, checkout: { ...unbound, revision: "b".repeat(40) },
      previous: first.binding }, launch, plan)).toThrow("project binding changed");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("worker launch discovery opts in only the effective native per-project Mnemopi profile", async () => {
  const root = mkdtempSync(join(realpathSync("/tmp"), "worker-memory-"));
  try {
    const discover = async (backend: "local" | "mnemopi", scoping: "per-project" | "global", previous?: WorkerMemoryBinding) => {
      const home = join(root, `${backend}-${scoping}`);
      const cwd = join(home, "project");
      const agent = join(home, "agent");
      for (const dir of [home, cwd, agent]) mkdirSync(dir, { mode: 0o700 });
      writeFileSync(join(agent, "config.yml"), JSON.stringify({ memory: { backend }, mnemopi: { scoping } }));
      const configPath = join(home, "host.json");
      writeFileSync(configPath, "{}");
      const { composition } = await managedUlwLaunch({
        cwd, configPath, managedUlwPath: join(import.meta.dir, "fixtures", "managed-super"),
        extensionPaths: [], commandArgs: [], launchArgs: ["--mode", "rpc-ui", "--cwd", cwd, "--no-extensions",
          "--no-lsp", "--config", configPath],
        env: { HOME: home, PI_CODING_AGENT_DIR: agent, PATH: "/usr/bin:/bin" }, bunCommand: [process.execPath, "--no-env-file"],
        worker: { extensionPaths: [], memory: { key: bankKey, checkout: fixtureCheckout(cwd), previous } },
      });
      return composition;
    };
    const [isolated, shared, local] = await Promise.all([
      discover("mnemopi", "per-project"), discover("mnemopi", "global"), discover("local", "per-project"),
    ]);
    expect(isolated.workerMemory?.bank).toStartWith("project-");
    expect(isolated.workerMemory?.profile.agentDir).toEndWith("/mnemopi-per-project/agent");
    expect(shared.workerMemory).toBeUndefined();
    expect(local.workerMemory).toBeUndefined();
    const dormant = await discover("local", "global", { key: bankKey, bank: bank, profile: "a".repeat(64), file: "1:2" });
    expect(dormant.workerMemoryDormant).toBe(true);
    expect(dormant.workerMemory).toBeUndefined();
  } finally { rmSync(root, { recursive: true, force: true }); }
}, { timeout: 15_000 });

test("memory identity checks catch worker checkout drift without treating dirty tracked files as a new checkout", async () => {
  const root = mkdtempSync(join(realpathSync("/tmp"), "worker-memory-"));
  const cwd = join(root, "sub");
  const git = (...args: readonly string[]) => fixtureGit(root, ...args);
  try {
    git("init", "-q");
    git("remote", "add", "origin", "https://example.invalid/fixture/repo.git");
    mkdirSync(cwd);
    writeFileSync(join(cwd, "file.txt"), "first\n");
    git("add", "--all");
    const commit = () => git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Fixture");
    commit();
    const repoId = await workerRepositoryIdentity(cwd);
    if (!repoId) throw new Error("Fixture repository identity is unavailable");
    const expected = { repoRoot: root, gitDir: join(root, ".git"), subdir: "sub", repoId, revision: git("rev-parse", "HEAD") };
    writeFileSync(join(cwd, "file.txt"), "dirty local edits\n");
    expect(await workerMemoryRepositoryMatches(cwd, expected)).toBe(true);
    const beforeOriginChange = workerMemoryCheckoutStamp(cwd, expected);
    expect(beforeOriginChange).toBeTruthy();
    git("remote", "set-url", "origin", "https://example.invalid/fixture/unrelated.git");
    expect(await workerMemoryRepositoryMatches(cwd, expected)).toBe(false);
    git("remote", "set-url", "origin", "https://example.invalid/fixture/repo.git");
    expect(await workerMemoryRepositoryMatches(cwd, expected)).toBe(true);
    const beforeCommit = workerMemoryCheckoutStamp(cwd, expected);
    expect(beforeCommit).not.toBe(beforeOriginChange);
    git("add", "--all");
    commit();
    expect(await workerMemoryRepositoryMatches(cwd, expected)).toBe(false);
    const newer = git("rev-parse", "HEAD");
    git("update-ref", "HEAD", expected.revision, newer);
    expect(await workerMemoryRepositoryMatches(cwd, expected)).toBe(true);
    expect(workerMemoryCheckoutStamp(cwd, expected)).not.toBe(beforeCommit);
    const renamed = join(root, "renamed");
    renameSync(cwd, renamed);
    symlinkSync(renamed, cwd);
    expect(await workerMemoryRepositoryMatches(cwd, { ...expected, revision: git("rev-parse", "HEAD") })).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

function fixtureGit(cwd: string, ...args: readonly string[]) {
  return execFileSync("/usr/bin/git", args, {
    cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: "/usr/bin:/bin", HOME: cwd, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  }).trim();
}

function commitDirectories(root: string, text: string, ...subdirs: readonly string[]) {
  for (const subdir of subdirs) {
    mkdirSync(join(root, subdir));
    writeFileSync(join(root, subdir, "file.txt"), text);
  }
  fixtureGit(root, "add", "--all");
  fixtureGit(root, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Fixture");
}

test("directory memory proves the same normalized origin and exact subdirectory across different commits", async () => {
  const dir = mkdtempSync(join(realpathSync("/tmp"), "worker-memory-"));
  try {
    const headRoot = join(dir, "head");
    const workerRoot = join(dir, "worker");
    for (const root of [headRoot, workerRoot]) {
      mkdirSync(root);
      fixtureGit(root, "init", "-q");
      commitDirectories(root, root === headRoot ? "head\n" : "worker\n", "sub", "other");
    }
    fixtureGit(headRoot, "remote", "add", "origin", "https://github.com/fixture/dir-memory.git");
    fixtureGit(workerRoot, "remote", "add", "origin", "git@github.com:fixture/dir-memory.git");
    const head = await workerDirectoryMemoryCheckout(join(headRoot, "sub"), { repoRoot: headRoot, gitDir: join(headRoot, ".git") });
    if (!head) throw new Error("Expected the first fixture checkout to be eligible");
    const binding = { repoRoot: workerRoot, gitDir: join(workerRoot, ".git") };
    const workerCwd = join(workerRoot, "sub");
    const expected = { ...binding, ...head.project, project: head.project };
    writeFileSync(join(workerCwd, "file.txt"), "dirty local edits\n");
    expect(await workerDirectoryMemoryCheckout(workerCwd, binding)).toEqual(expected);
    expect(await workerMemoryRepositoryMatches(workerCwd, expected)).toBe(true);
    expect(await workerMemoryRepositoryMatches(join(workerRoot, "other"), expected)).toBe(false);
    fixtureGit(workerRoot, "remote", "set-url", "origin", "git@github.com:fixture/other-memory.git");
    expect(await workerMemoryRepositoryMatches(workerCwd, expected)).toBe(false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("ordinary directories without an unambiguous committed project and linked worktrees cannot opt into directory memory", async () => {
  const dir = mkdtempSync(join(realpathSync("/tmp"), "worker-memory-"));
  try {
    expect(await workerDirectoryMemoryCheckout(dir, { repoRoot: dir })).toBeUndefined();
    const root = join(dir, "repo");
    const linked = join(dir, "linked");
    const untracked = join(root, "untracked");
    const binding = { repoRoot: root, gitDir: join(root, ".git") };
    mkdirSync(root);
    fixtureGit(root, "init", "-q");
    fixtureGit(root, "remote", "add", "origin", "https://example.invalid/fixture/dir-memory.git");
    expect(await workerDirectoryMemoryCheckout(root, binding)).toBeUndefined();
    commitDirectories(root, "committed\n", "tracked");
    mkdirSync(untracked);
    expect(await workerDirectoryMemoryCheckout(untracked, binding)).toBeUndefined();
    fixtureGit(root, "worktree", "add", "--detach", linked, "HEAD");
    const linkedBinding = workerDirectoryGitBinding(linked);
    if (!linkedBinding) throw new Error("Expected an ordinary worker binding for the linked fixture");
    expect(await workerDirectoryMemoryCheckout(linked, linkedBinding)).toBeUndefined();
    fixtureGit(root, "remote", "set-url", "--add", "origin", "https://example.invalid/fixture/other.git");
    expect(await workerDirectoryMemoryCheckout(root, binding)).toBeUndefined();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
