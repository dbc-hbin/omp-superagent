import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { assertWorkerGitStartup } from "../src/worker/worker-git-startup";
import { workerLaunchProfile } from "../src/worker/worker-profile";
import { workerIndexHasOrdinaryFiles, workerRepositoryIdentity } from "../src/worker/worker-repository";
import { prepareWorker } from "../src/worker/worker-service";
import type { WorkerPolicy } from "../src/worker/worker-wire";

const fixtures: string[] = [];
afterEach(() => { for (const root of fixtures.splice(0)) rmSync(root, { recursive: true, force: true }); });

function git(cwd: string, ...args: string[]): string {
  return execFileSync("/usr/bin/git", ["-C", cwd, ...args], {
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: "/usr/bin:/bin", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  }).trim();
}

function fixture() {
  const root = mkdtempSync(join(realpathSync("/tmp"), "worker-project-"));
  fixtures.push(root);
  const home = join(root, "home");
  const parent = join(home, "repos");
  const cwd = join(parent, "checkout");
  const stateDir = join(home, "worker-state");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(stateDir, { mode: 0o700 });
  git(cwd, "init");
  git(cwd, "remote", "add", "origin", "https://example.invalid/group/repo.git");
  const exact = { cwd, id: "a".repeat(64) };
  const trusted = { ...exact, currentWorkspace: true as const, trustedCheckout: true as const };
  const legacy: WorkerPolicy = { workerId: "fixture", stateDir, capacity: 1, repos: [exact], command: [realpathSync(process.execPath)] };
  const policy: WorkerPolicy = { ...legacy, repos: [trusted] };
  return { cwd, parent, home, root, exact, trusted, legacy, policy };
}

function file(root: string, name: string, data: string) {
  const path = join(root, name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, data);
}

test("trusted launch uses passive project settings without reading dotenv into the Host or exporting provider keys", () => {
  const { cwd, home, legacy, policy, exact } = fixture();
  file(cwd, ".omp/config.yml", "defaultThinkingLevel: low\nmodelRoles:\n  default: fixture/project-model\n");
  file(cwd, ".env", "OPENAI_API_KEY=project-only\nPI_CODING_AGENT_DIR=also-project-only\n");
  const env = { HOME: home, PATH: `${cwd}:/usr/bin`, OPENAI_API_KEY: "operator-only", SSH_AUTH_SOCK: "/fixture" };
  expect(() => workerLaunchProfile(legacy, cwd, env)).toThrow(/project configuration/);
  const current = { ...policy, repos: [{ ...exact, currentWorkspace: true as const }] };
  expect(() => workerLaunchProfile(current, cwd, env)).toThrow(/project configuration/);
  file(cwd, ".omp/README.md", "# Project configuration notes\n");
  file(cwd, ".omp/.gitignore", "scratch/\n");
  const launch = workerLaunchProfile(policy, cwd, env);
  expect(launch.profile.config).toMatchObject({
    defaultThinkingLevel: "low", modelRoles: { default: "fixture/project-model" },
    mcp: { enableProjectConfig: false },
  });
  expect(launch.env).not.toHaveProperty("OPENAI_API_KEY");
  expect(launch.env).not.toHaveProperty("SSH_AUTH_SOCK");
  expect(launch.env.PI_CODING_AGENT_DIR).toBe(join(home, ".omp", "agent"));
  expect(launch.env.PATH?.split(":")).not.toContain(cwd);
});

test.each([
  [".omp/config.yml", "extensions: [./startup.ts]\n", ".omp"],
  [".omp/hooks/startup.ts", "throw new Error('should never load');", ".omp"],
  [".omp/mcp.json", "{}", ".omp"],
  [".bunfig.toml", 'preload = ["./startup.ts"]\n', ".bunfig.toml"],
  [".env", "", ".env"],
] as const)("trusted startup still refuses an executable input or unsafe file at %s", (path, contents, input) => {
  const { cwd, home, policy } = fixture();
  if (path === ".env") {
    file(home, "owned-private-credentials", "never read me\n");
    symlinkSync(join(home, "owned-private-credentials"), join(cwd, path));
  } else file(cwd, path, contents);
  expect(() => workerLaunchProfile(policy, cwd, { HOME: home })).toThrow(`(${input})`);
});

test("checkout trust does not extend to its surrounding directories or private worker state", () => {
  const { cwd, home, parent, policy } = fixture();
  file(parent, ".env", "AMBIENT=not-approved\n");
  expect(() => workerLaunchProfile(policy, cwd, { HOME: home })).toThrow(/project configuration \(\.env\)/);
  rmSync(join(parent, ".env"));
  file(policy.stateDir, ".omp/config.yml", "defaultThinkingLevel: low\n");
  expect(() => workerLaunchProfile(policy, cwd, { HOME: home })).toThrow(/project configuration \(\.omp\)/);
});

test("native direct path profiles keep exported provider keys out and reject redirected authentication", () => {
  const { cwd, home, legacy } = fixture();
  const policy = { ...legacy, direct: true, pathPlacement: true, nativeProfile: true } as const;
  const env = { HOME: home, OPENAI_API_KEY: "login-only", SSH_AUTH_SOCK: "/fixture" };
  file(cwd, ".env", "APP_MODE=project-only\n");
  const launch = workerLaunchProfile(policy, cwd, env, cwd);
  expect(launch.env).not.toHaveProperty("OPENAI_API_KEY");
  expect(launch.env).not.toHaveProperty("SSH_AUTH_SOCK");
  expect(launch.env).not.toHaveProperty("APP_MODE");
  file(home, ".omp/agent/config.yml", "auth:\n  broker:\n    url: https://example.invalid/broker\n");
  expect(() => workerLaunchProfile(policy, cwd, env, cwd)).toThrow("does not allow auth brokers");
});

test("a large ordinary index still checks every gitlink in order and stops on refusal", async () => {
  const { cwd } = fixture();
  const gitDir = join(cwd, ".git");
  file(cwd, "seed", "synthetic");
  git(cwd, "add", "seed");
  git(cwd, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "seed");
  const blob = git(cwd, "rev-parse", "HEAD:seed"), commit = git(cwd, "rev-parse", "HEAD");
  const rows = Array.from({ length: 2048 }, (_, i) => {
    const mode = i === 700 || i === 1600 ? "160000" : "100644";
    return `${mode} ${mode === "160000" ? commit : blob}\titem-${String(i).padStart(4, "0")}\0`;
  });
  execFileSync("/usr/bin/git", ["-C", cwd, "update-index", "-z", "--index-info"], { input: rows.join(""),
    env: { PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } });
  const seen: string[] = [];
  expect(await workerIndexHasOrdinaryFiles(cwd, gitDir)).toBe(false);
  expect(await workerIndexHasOrdinaryFiles(cwd, gitDir, async name => { seen.push(name); return true; })).toBe(true);
  expect(seen).toEqual(["item-0700", "item-1600"]);
  seen.length = 0;
  expect(await workerIndexHasOrdinaryFiles(cwd, gitDir, async name => { seen.push(name); return false; })).toBe(false);
  expect(seen).toEqual(["item-0700"]);
});

test("trusted Git inventory accepts initialized local submodules and filters without running them", async () => {
  const { root, cwd, exact, trusted, policy } = fixture();
  const child = join(root, "child-repo");
  mkdirSync(child);
  git(child, "init");
  file(child, "file.txt", "child content\n");
  git(child, "add", "file.txt");
  git(child, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "fixture");
  git(cwd, "-c", "protocol.file.allow=always", "submodule", "add", child, "nested/module");
  git(cwd, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "fixture root");
  const marker = join(root, "filter-ran");
  const nested = join(cwd, "nested", "module");
  git(nested, "config", "--local", "filter.fixture.clean", `touch "${marker}"; cat`);
  file(nested, ".gitattributes", "*.txt filter=fixture\n");
  file(nested, "file.txt", "dirty child content\n");
  git(cwd, "config", "--local", "filter.fixture.clean", `touch "${marker}"; cat`);
  file(cwd, ".gitattributes", "*.txt filter=fixture\n");
  file(cwd, "example.txt", "dirty root content\n");

  await expect(assertWorkerGitStartup(exact)).rejects.toThrow(/nonstandard local Git configuration/);
  git(cwd, "config", "--local", "fetch.prune", "true");
  git(cwd, "config", "--local", "pull.ff", "only");
  git(cwd, "config", "--local", "pull.rebase", "false");
  git(cwd, "config", "--local", "push.default", "simple");
  const repoId = await workerRepositoryIdentity(cwd);
  if (!repoId) throw new Error("Fixture origin identity missing");
  const repo = { ...trusted, id: repoId };
  const header = Buffer.from(JSON.stringify({ version: 1, op: "describe", workspace: { repoId, subdir: "", current: true } }));
  expect(await prepareWorker({ ...policy, repos: [repo] }, header)).toMatchObject({
    kind: "reply", reply: { ok: true, value: { repos: [repo], active: 0, workspace: { revision: git(cwd, "rev-parse", "HEAD") } } },
  });
  expect(existsSync(join(policy.stateDir, "worker.sqlite"))).toBe(false);
  expect(existsSync(marker)).toBe(false);

  git(nested, "config", "--local", "core.hooksPath", "startup-hooks");
  await expect(assertWorkerGitStartup(trusted)).rejects.toThrow(/nonstandard local Git configuration/);
  git(nested, "config", "--local", "--unset", "core.hooksPath");
  git(cwd, "config", "--file", ".gitmodules", "submodule.nested/module.update", "!fixture-command");
  await expect(assertWorkerGitStartup(trusted)).rejects.toThrow(/nonstandard submodule declarations/);
  expect(existsSync(marker)).toBe(false);
});
