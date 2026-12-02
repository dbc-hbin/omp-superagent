import { afterAll, expect, test } from "bun:test";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { assertWorkerDirectoryStartup } from "../src/worker/worker-profile";
import { parseWorkerRequest } from "../src/worker/worker-request";

const cli = resolve(import.meta.dir, "../src/cli.ts");
const roots: string[] = [];
afterAll(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });

function account() {
  // Keep the private socket paths below the portable Unix socket limit.
  const home = mkdtempSync(join(realpathSync("/tmp"), "owd-"));
  roots.push(home);
  const bin = join(home, ".local", "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "omp"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  return home;
}

// No SSH_ORIGINAL_COMMAND: a direct worker is run by the account's ordinary SSH login.
function worker(home: string, args: string[], stdin: Uint8Array | string = "") {
  const env: Record<string, string> = {
    ...process.env as Record<string, string>, HOME: home,
    PATH: ["/usr/bin", "/bin", join(process.execPath, "..")].join(delimiter)
  };
  delete env.SSH_ORIGINAL_COMMAND;
  const child = Bun.spawnSync([process.execPath, "--no-env-file", cli, "worker", ...args],
    { cwd: home, env, stdin: typeof stdin === "string" ? Buffer.from(stdin) : stdin, stdout: "pipe", stderr: "pipe", timeout: 20_000 });
  return { code: child.exitCode, stdout: child.stdout.toString(), stderr: child.stderr.toString() };
}

function serve(home: string, payload: object) {
  const result = worker(home, ["serve", "--direct"], `${JSON.stringify({ version: 1, ...payload })}\n`);
  if (result.code !== 0) throw new Error(`Direct worker serve exited ${result.code}: ${result.stderr}`);
  return JSON.parse(result.stdout);
}

test("the first ordinary SSH contact creates one private direct policy without touching authorized_keys", () => {
  const home = account();
  const first = serve(home, { op: "describe" });
  const stateDir = join(home, ".omp-sa-worker", "direct");
  expect(first).toEqual({
    ok: true, value: {
      workerId: expect.stringMatching(/^worker-/), platform: process.platform,
      stateDir, repos: [], capacity: 4, active: 0, transport: "direct"
    }
  });
  expect(lstatSync(stateDir).mode & 0o777).toBe(0o700);
  expect(lstatSync(join(stateDir, "policy.json")).mode & 0o777).toBe(0o600);
  expect(JSON.parse(readFileSync(join(stateDir, "policy.json"), "utf8")).command).toEqual([join(home, ".local", "bin", "omp")]);
  expect(serve(home, { op: "describe" }).value.workerId).toBe(first.value.workerId);
  expect(lstatSync(join(home, ".ssh"), { throwIfNoEntry: false })).toBeUndefined();
});

test("a direct describe accepts any existing directory, including uncommitted work", () => {
  const home = account();
  const project = join(home, "work", "notes");
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, "draft.md"), "not committed\n");
  expect(serve(home, { op: "describe", workspace: { cwd: project } })).toMatchObject({ ok: true, value: { transport: "direct" } });
  expect(serve(home, { op: "describe", workspace: { cwd: "~/work/notes" } })).toMatchObject({ ok: true });
  expect(serve(home, { op: "describe", workspace: { cwd: join(home, "missing") } }))
    .toEqual({ ok: false, error: "Worker directory does not exist or is not accessible" });
  expect(serve(home, { op: "describe", workspace: { repoId: "a".repeat(64), revision: "b".repeat(40), subdir: "" } }))
    .toEqual({ ok: false, error: "A direct worker opens a directory, not an enrolled checkout" });
});

test("direct directory requests stay normalized data, never traversal or options", () => {
  const parse = (cwd: string) => parseWorkerRequest(Buffer.from(JSON.stringify({ version: 1, op: "describe", workspace: { cwd } })));
  expect(parse("/home/dev/project").op).toBe("describe");
  expect(parse("~").op).toBe("describe");
  for (const cwd of ["relative", "/home/dev/../root", "/home/dev/", "/home//dev", "~other/x", "/home/dev\nx"])
    expect(() => parse(cwd)).toThrow();
  const ref = { laneId: "lane-direct", generation: 1, cwd: "/home/dev/project" };
  expect(parseWorkerRequest(Buffer.from(JSON.stringify({ version: 1, op: "attach", workerId: "worker-a", ref }))).op).toBe("attach");
  expect(() => parseWorkerRequest(Buffer.from(JSON.stringify({
    version: 1, op: "attach", workerId: "worker-a",
    ref: { ...ref, repoId: "a".repeat(64) }
  })))).toThrow("Invalid worker request");
});

test("a direct policy refuses an unsafe state directory instead of repairing it", () => {
  const home = account();
  serve(home, { op: "describe" });
  chmodSync(join(home, ".omp-sa-worker", "direct"), 0o755);
  expect(worker(home, ["serve", "--direct"], `${JSON.stringify({ version: 1, op: "describe" })}\n`).code).not.toBe(0);
});

function git(cwd: string, ...args: string[]): void {
  const result = Bun.spawnSync(["/usr/bin/git", ...args], { cwd, stdout: "ignore", stderr: "pipe",
    env: { PATH: "/usr/bin:/bin", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
}

test("a directory lane keeps the isolated profile's Git startup rules", async () => {
  const home = account();
  const plain = join(home, "plain");
  mkdirSync(join(plain, "sub"), { recursive: true });
  await assertWorkerDirectoryStartup(join(plain, "sub"));
  const checkout = join(home, "checkout");
  mkdirSync(join(checkout, "src"), { recursive: true });
  git(checkout, "init", "-q");
  writeFileSync(join(checkout, "src", "draft.md"), "uncommitted\n");
  // An uncommitted ordinary checkout, from its root or a subdirectory.
  await assertWorkerDirectoryStartup(checkout);
  await assertWorkerDirectoryStartup(join(checkout, "src"));
  git(checkout, "config", "filter.lfs.smudge", "git-lfs smudge %f");
  await expect(assertWorkerDirectoryStartup(join(checkout, "src"))).rejects.toThrow("nonstandard local Git configuration");
  const linked = join(home, "linked");
  mkdirSync(linked);
  writeFileSync(join(linked, ".git"), `gitdir: ${join(checkout, ".git")}\n`);
  await expect(assertWorkerDirectoryStartup(linked)).rejects.toThrow("linked worktree or submodule");
});
