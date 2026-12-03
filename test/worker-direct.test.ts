import { afterAll, expect, test } from "bun:test";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { initDirectWorker } from "../src/worker/worker-direct";
import { parseDirectWorkerDestination, parseWorkerDestination } from "../src/worker/worker-destination";
import { workerRepositoryHead } from "../src/worker/worker-repository";

const cli = resolve(import.meta.dir, "../src/cli.ts");
const roots: string[] = [];
afterAll(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });

function git(cwd: string, ...args: string[]): void {
  const result = Bun.spawnSync(["/usr/bin/git", ...args], {
    cwd, stdout: "ignore", stderr: "pipe",
    env: { PATH: "/usr/bin:/bin", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" }
  });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
}

/** A worker account with one committed checkout. Short paths keep worker sockets portable. */
function account() {
  const home = realpathSync(mkdtempSync(join(realpathSync("/tmp"), "owd-")));
  roots.push(home);
  const checkout = join(home, "src", "app");
  mkdirSync(checkout, { recursive: true });
  git(checkout, "init", "-q");
  git(checkout, "remote", "add", "origin", "https://example.invalid/team/app.git");
  writeFileSync(join(checkout, "README.md"), "app\n");
  git(checkout, "add", "README.md");
  git(checkout, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Fixture");
  return { home, checkout };
}

// No SSH_ORIGINAL_COMMAND: a direct worker is run by the account's ordinary SSH login.
function worker(home: string, args: string[], stdin = "", path?: string) {
  const env: Record<string, string> = {
    ...process.env as Record<string, string>, HOME: home,
    PATH: [path, "/usr/bin", "/bin", join(process.execPath, "..")].filter(Boolean).join(delimiter),
    OMP_SUPERAGENT_TEST_MANAGED_ULW_PATH: resolve(import.meta.dir, "fixtures/managed-super"),
  };
  delete env.SSH_ORIGINAL_COMMAND;
  const child = Bun.spawnSync([process.execPath, "--no-env-file", cli, "worker", ...args],
    { cwd: home, env, stdin: Buffer.from(stdin), stdout: "pipe", stderr: "pipe", timeout: 20_000 });
  return { code: child.exitCode, stdout: child.stdout.toString(), stderr: child.stderr.toString() };
}

function serve(home: string, payload: object) {
  const result = worker(home, ["serve", "--direct"], `${JSON.stringify({ version: 1, ...payload })}\n`);
  if (result.code !== 0) throw new Error(`Direct worker serve exited ${result.code}: ${result.stderr}`);
  return JSON.parse(result.stdout);
}

test("direct init enrolls checkouts privately, keeps its identity and never touches authorized_keys", async () => {
  const { home, checkout } = account();
  const policy = await initDirectWorker(home, { executable: process.execPath, repositories: [checkout] });
  const stateDir = join(home, ".omp-sa-worker", "direct");
  expect(policy).toMatchObject({
    stateDir, capacity: 1, command: [process.execPath], direct: true,
    repos: [{ cwd: checkout, id: expect.stringMatching(/^[0-9a-f]{64}$/) }]
  });
  expect(await initDirectWorker(home, { executable: process.execPath, repositories: [checkout] })).toEqual(policy);
  await expect(initDirectWorker(home, { executable: process.execPath, repositories: [checkout], pathPlacement: true }))
    .rejects.toThrow("different policy");
  await expect(initDirectWorker(home, { executable: process.execPath, repositories: [checkout], capacity: 2 }))
    .rejects.toThrow("number of independent enrolled checkouts");
  const replacement = join(home, "replacement");
  git(home, "clone", "--quiet", "--local", "--no-hardlinks", checkout, replacement);
  git(replacement, "remote", "set-url", "origin", "https://example.invalid/team/app.git");
  const untrustedExecutable = join(checkout, "omp");
  writeFileSync(untrustedExecutable, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  let probed = false;
  await expect(initDirectWorker(home, {
    executable: untrustedExecutable, repositories: [replacement],
    checkExecutable: async () => { probed = true; },
  })).rejects.toThrow("different policy");
  expect(probed).toBe(false);
  expect(lstatSync(stateDir).mode & 0o777).toBe(0o700);
  expect(lstatSync(join(stateDir, "policy.json")).mode & 0o777).toBe(0o600);
  expect(JSON.parse(readFileSync(join(stateDir, "policy.json"), "utf8"))).toEqual(policy);
  expect(lstatSync(join(home, ".ssh"), { throwIfNoEntry: false })).toBeUndefined();
});

test("direct init refuses anything but the root of a checkout with a network origin", async () => {
  const { home, checkout } = account();
  await expect(initDirectWorker(home, { executable: process.execPath, repositories: [] })).rejects.toThrow("Git checkouts");
  await expect(initDirectWorker(home, { executable: process.execPath, repositories: [join(checkout, "..")] })).rejects.toThrow();
  git(checkout, "remote", "remove", "origin");
  await expect(initDirectWorker(home, { executable: process.execPath, repositories: [checkout] })).rejects.toThrow("network origin");
  expect(lstatSync(join(home, ".omp-sa-worker"), { throwIfNoEntry: false })).toBeUndefined();
});

test("path-enabled workers with multiple slots cannot enroll nested exact checkouts", async () => {
  const { home, checkout } = account();
  const nested = join(checkout, "nested");
  git(home, "clone", "--quiet", "--local", "--no-hardlinks", checkout, nested);
  git(nested, "remote", "set-url", "origin", "https://example.invalid/team/nested.git");
  await expect(initDirectWorker(home, {
    executable: process.execPath, repositories: [checkout, nested], capacity: 2, pathPlacement: true,
  })).rejects.toThrow("outside enrolled checkouts");
  expect(lstatSync(join(home, ".omp-sa-worker"), { throwIfNoEntry: false })).toBeUndefined();
});

test("direct init does not execute an omp found inside its enrolled checkout", () => {
  const { home, checkout } = account();
  const marker = join(home, "was-executed");
  writeFileSync(join(checkout, "omp"), "#!/bin/sh\n: > \"$HOME/was-executed\"\n", { mode: 0o700 });
  const result = worker(home, ["init", "--direct", "--repo", checkout], "", checkout);
  expect(result.code).not.toBe(0);
  expect(result.stderr).toContain("outside enrolled checkouts");
  expect(lstatSync(marker, { throwIfNoEntry: false })).toBeUndefined();
});

test("direct destinations keep IPv6 address colons separate from an explicit port", () => {
  expect(parseDirectWorkerDestination("dev@2001:db8::1")).toMatchObject({ login: "dev@2001:db8::1", port: undefined });
  expect(parseDirectWorkerDestination("dev@[2001:db8::1]:2222")).toMatchObject({ login: "dev@2001:db8::1", port: "2222" });
  expect(parseDirectWorkerDestination("dev@[2001:db8::1]:65536")).toBeUndefined();
  expect(parseDirectWorkerDestination("tailscale://dev@[2001:db8::1]")).toBeUndefined();
  expect(parseWorkerDestination("tailscale://dev@[2001:db8::1]:2222")).toEqual({
    login: "dev@2001:db8::1", port: "2222", tailnet: true,
  });
  expect(parseWorkerDestination("dev@2001:db8::1")).toBeUndefined();
});

test("direct init records the native profile immutably and only with path placement", async () => {
  const { home, checkout } = account();
  await expect(initDirectWorker(home, { executable: process.execPath, repositories: [checkout], nativeProfile: true }))
    .rejects.toThrow("requires path placement");
  expect(lstatSync(join(home, ".omp-sa-worker"), { throwIfNoEntry: false })).toBeUndefined();
  const policy = await initDirectWorker(home, {
    executable: process.execPath, repositories: [checkout], pathPlacement: true, nativeProfile: true,
  });
  expect(policy).toMatchObject({ direct: true, pathPlacement: true, nativeProfile: true });
  expect(JSON.parse(readFileSync(join(policy.stateDir, "policy.json"), "utf8"))).toEqual(policy);
  expect(await initDirectWorker(home, {
    executable: process.execPath, repositories: [checkout], pathPlacement: true, nativeProfile: true,
  })).toEqual(policy);
  // The flag is part of the policy: it cannot be added to or removed from an existing one.
  await expect(initDirectWorker(home, { executable: process.execPath, repositories: [checkout], pathPlacement: true }))
    .rejects.toThrow("different policy");
});

test("a stored native profile without path placement is refused by serve", async () => {
  const { home, checkout } = account();
  const policy = await initDirectWorker(home, {
    executable: process.execPath, repositories: [checkout], pathPlacement: true, nativeProfile: true,
  });
  const { pathPlacement: _pathPlacement, ...malformed } = policy;
  writeFileSync(join(policy.stateDir, "policy.json"), JSON.stringify(malformed));
  const result = worker(home, ["serve", "--direct"], `${JSON.stringify({ version: 1, op: "describe" })}\n`);
  expect(result.code).not.toBe(0);
  expect(result.stdout).toBe("");
});

test("worker init accepts --native-profile once and only with --allow-paths", () => {
  const { home, checkout } = account();
  const usage = "Usage: omp-sa worker init";
  for (const args of [
    ["init", "--direct", "--native-profile", "--repo", checkout],
    ["init", "--direct", "--allow-paths", "--native-profile", "--native-profile"],
    ["init", "--native-profile", "--repo", checkout],
  ]) expect(worker(home, args).stderr).toContain(usage);
  expect(lstatSync(join(home, ".omp-sa-worker"), { throwIfNoEntry: false })).toBeUndefined();
});

test("an ordinary SSH login serves the direct policy without a forced command, with the enrolled-checkout rules", async () => {
  const { home, checkout } = account();
  const policy = await initDirectWorker(home, { executable: process.execPath, repositories: [checkout] });
  expect(serve(home, { op: "describe" })).toEqual({
    ok: true, value: {
      workerId: policy.workerId, platform: process.platform,
      stateDir: policy.stateDir, repos: policy.repos, capacity: 1, active: 0, transport: "direct"
    }
  });
  const head = await workerRepositoryHead(checkout);
  if (!head) throw new Error("Fixture checkout is not clean");
  expect(serve(home, { op: "describe", workspace: { requested: checkout } }))
    .toMatchObject({ ok: false, error: expect.stringContaining("did not authorize direct path placement") });
  const { root: _root, ...workspace } = head;
  expect(serve(home, { op: "describe", workspace })).toMatchObject({ ok: true, value: { transport: "direct" } });
  // The transport changes; the clean enrolled-revision rule does not.
  writeFileSync(join(checkout, "README.md"), "edited\n");
  expect(serve(home, { op: "describe", workspace })).toMatchObject({ ok: false, error: expect.stringContaining("clean") });
  writeFileSync(join(policy.stateDir, "policy.json"), JSON.stringify({
    ...policy, repos: policy.repos.map(repo => ({ ...repo, currentWorkspace: true })),
  }));
  const overbroad = worker(home, ["serve", "--direct"], `${JSON.stringify({ version: 1, op: "describe" })}\n`);
  expect(overbroad.code).not.toBe(0);
  expect(overbroad.stdout).toBe("");
});

test("serve --direct refuses without a direct policy or with an unsafe state directory", async () => {
  const { home, checkout } = account();
  const missing = worker(home, ["serve", "--direct"], `${JSON.stringify({ version: 1, op: "describe" })}\n`);
  expect(missing.code).not.toBe(0);
  expect(missing.stdout).toBe("");
  await initDirectWorker(home, { executable: process.execPath, repositories: [checkout] });
  chmodSync(join(home, ".omp-sa-worker", "direct"), 0o755);
  expect(worker(home, ["serve", "--direct"], `${JSON.stringify({ version: 1, op: "describe" })}\n`).code).not.toBe(0);
});
