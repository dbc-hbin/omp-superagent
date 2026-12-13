import { expect, spyOn, test } from "bun:test";
import * as childProcess from "node:child_process";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync,
  symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { HostConnection, startHost } from "../src/omp/host";
import { hostOwnerExecutable, requireHostOwner } from "../src/omp/host-owner-path";
import { readNativeSessionId } from "../src/omp/native-journal";
import { boundWorkspace, reserveCheckout, workerCheckoutIdentity } from "../src/worker/worker-checkout";
import { prepareWorkerJournalDirectory, readWorkerFiles, workerPaths } from "../src/worker/worker-host";
import { WorkerLedger } from "../src/worker/worker-ledger";
import { workerLaunchProfile } from "../src/worker/worker-profile";
import { workerRepositoryIdentity } from "../src/worker/worker-repository";
import { prepareWorker } from "../src/worker/worker-service";
import { remoteLanePaths, type WorkerGitWorkspace, type WorkerLaneRef, type WorkerPolicy } from "../src/worker/worker-wire";
import { offlineMnemopi } from "./fixtures/native-memory";
import { writeStockHostExecutable } from "./fixtures/stock-host";

async function fixture(startupFile?: string) {
  const root = mkdtempSync(join(realpathSync("/tmp"), "ow-"));
  try {
    const cwd = join(root, "checkout");
    const fingerprint = "a".repeat(64);
    const stateDir = join(root, ".omp-sa-worker", fingerprint.slice(0, 16));
    mkdirSync(cwd, { mode: 0o700 });
    mkdirSync(stateDir, { mode: 0o700, recursive: true });
    const git = (...args: string[]) => execFileSync("/usr/bin/git", ["-C", cwd, ...args], {
      encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
      env: { PATH: "/usr/bin:/bin", HOME: root, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    }).trim();
    git("init");
    git("remote", "add", "origin", "https://example.invalid/example/worker.git");
    mkdirSync(join(cwd, "src"));
    writeFileSync(join(cwd, "src", "entry.txt"), "pinned\n");
    if (startupFile) {
      const path = join(cwd, startupFile);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, "");
    }
    git("add", "--all");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "Fixture");
    const repoId = await workerRepositoryIdentity(cwd);
    if (!repoId) throw new Error("Fixture Git identity is missing");
    const policy: WorkerPolicy = { stateDir, workerId: "worker-11111111-1111-4111-8111-111111111111",
      capacity: 1, command: ["/usr/bin/false"], repos: [{ cwd, id: repoId }] };
    writeFileSync(join(stateDir, "policy.json"), JSON.stringify({ fingerprint, ...policy }), { mode: 0o600 });
    const ref: WorkerLaneRef = { laneId: "lane-service-test", repoId, revision: git("rev-parse", "HEAD"), subdir: "src", generation: 1 };
    return { root, cwd, policy, ref };
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

async function request(policy: WorkerPolicy, payload: object, extra = ""): Promise<unknown> {
  const home = dirname(dirname(policy.stateDir));
  const child = Bun.spawn([process.execPath, "--no-env-file", resolve(import.meta.dir, "../src/cli.ts"),
    "worker", "serve", "--policy", join(policy.stateDir, "policy.json")], {
    cwd: home, env: { ...process.env, HOME: home, SSH_ORIGINAL_COMMAND: "omp-sa-worker-v1" },
    stdin: Buffer.from(`${JSON.stringify({ version: 1, ...payload })}\n${extra}`), stdout: "pipe", stderr: "pipe", timeout: 20_000,
  });
  const [status, output, error] = await Promise.all([
    child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
  ]);
  if (status !== 0) throw new Error(`Fixture worker forced command exited ${status}: ${error}`);
  return JSON.parse(output);
}

test("stock journal modes require provenance for a freshly created private lane directory", async () => {
  const { root, cwd, policy, ref } = await fixture();
  try {
    const paths = workerPaths(policy, ref.laneId);
    mkdirSync(dirname(dirname(paths.sessionFile)), { mode: 0o700 });
    const directory = prepareWorkerJournalDirectory(paths);
    if (!directory) throw new Error("Fresh worker journal directory was not recorded");
    expect(prepareWorkerJournalDirectory(paths)).toBeUndefined(); // Do not infer provenance later.
    expect(prepareWorkerJournalDirectory(paths, directory)).toEqual(directory);
    const previousMask = process.umask(0o002);
    try {
      writeFileSync(paths.sessionFile, JSON.stringify({ type: "session", version: 3, id: "owned-session", cwd }) + "\n");
    } finally { process.umask(previousMask); }
    expect(lstatSync(paths.sessionFile).mode & 0o777).toBe(0o664);
    await expect(readWorkerFiles(paths)).rejects.toThrow("not an owned regular file");
    expect(await readWorkerFiles(paths, directory)).toMatchObject({ sessionId: "owned-session" });

    // A different newly created directory, with the same owner and mode, is not the recorded one.
    const other = workerPaths(policy, "lane-other-owned");
    const otherDirectory = prepareWorkerJournalDirectory(other);
    if (!otherDirectory) throw new Error("Second fixture journal directory was not recorded");
    await expect(readWorkerFiles(paths, otherDirectory)).rejects.toThrow("journal directory changed");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("worker requests use data schemas even under the native OMP extension loader", () => {
  // The stock extension loader remaps the TypeBox package root to callable
  // tool schemas. Exercise its real module graph in a separate Bun process.
  const output = execFileSync(process.execPath, ["--no-env-file", "-e", `
    const { loadLegacyPiModule } = await import("@oh-my-pi/pi-coding-agent/extensibility/plugins/legacy-pi-compat");
    const { parseWorkerRequest } = await loadLegacyPiModule(${JSON.stringify(join(import.meta.dir, "../src/worker/worker-request.ts"))});
    const parse = input => parseWorkerRequest(Buffer.from(JSON.stringify(input)));
    console.log(parse({ version: 1, op: "describe" }).op);
    try { parse({ version: 1, op: "describe", command: "unexpected" }); }
    catch (error) { console.log(error.message); }
  `], { encoding: "utf8", timeout: 20_000 });
  expect(output.trim().split("\n")).toEqual(["describe", "Invalid worker request"]);
});

test("scoped describe verifies the pinned directory without allocating worker state", async () => {
  const { root, cwd, policy, ref: { repoId, revision, subdir } } = await fixture();
  try {
    expect(await request(policy, { op: "describe", workspace: { repoId, revision, subdir } }))
      .toMatchObject({ ok: true, value: { workerId: policy.workerId, active: 0 } });
    symlinkSync(join(cwd, "src"), join(cwd, "alias"));
    expect(await request(policy, { op: "describe", workspace: { repoId, revision, subdir: "alias" } }))
      .toMatchObject({ ok: false, error: expect.stringContaining("canonical directory") });
    expect(existsSync(join(policy.stateDir, "worker.sqlite"))).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("scoped describe reports exactly the durable checkout leases counted toward capacity", async () => {
  const { root, cwd, policy, ref } = await fixture();
  try {
    const { prepareWorker } = await import("../src/worker/worker-service");
    const { repoId, revision, subdir } = ref;
    const request = Buffer.from(JSON.stringify({ version: 1, op: "describe", workspace: { repoId, revision, subdir } }));
    const ledger = new WorkerLedger(policy);
    try {
      const released = ledger.reserve({ ...ref, laneId: "lane-already-released" },
        { repoRoot: cwd, gitDir: join(cwd, ".git"), launchDigest: "a".repeat(64) }, null);
      ledger.retire(released);
      const opening = { ...ref, generation: 2 };
      ledger.reserve(opening, { repoRoot: cwd, gitDir: join(cwd, ".git"), launchDigest: "b".repeat(64) }, null);

      expect(await prepareWorker(policy, request)).toMatchObject({ kind: "reply", reply: { ok: true, value: {
        active: 1, checkoutBusy: true, occupancy: [opening],
      } } });
    } finally { ledger.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a scoped describe does not depend on an unrelated enrolled checkout", async () => {
  const { root, policy, ref: { repoId, revision, subdir } } = await fixture();
  try {
    const scoped = { ...policy, repos: [...policy.repos, { id: "b".repeat(64), cwd: join(root, "offline-checkout") }] };
    const fingerprint = "a".repeat(64);
    writeFileSync(join(policy.stateDir, "policy.json"), JSON.stringify({ fingerprint, ...scoped }));
    expect(await request(scoped, { op: "describe", workspace: { repoId, revision, subdir } }))
      .toMatchObject({ ok: true, value: { workerId: policy.workerId, active: 0 } });
    expect(await request(scoped, { op: "describe" })).toMatchObject({ ok: false });
    expect(await request(scoped, { op: "describe", workspace: { repoId: "b".repeat(64), revision, subdir } }))
      .toMatchObject({ ok: false });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

function allowCurrentWorkspace(policy: WorkerPolicy, trustedCheckout = false): WorkerPolicy {
  const approved: WorkerPolicy = { ...policy, repos: policy.repos.map(repo => ({
    ...repo, currentWorkspace: true as const, ...(trustedCheckout && { trustedCheckout: true as const }),
  })) };
  writeFileSync(join(policy.stateDir, "policy.json"), JSON.stringify({ fingerprint: "a".repeat(64), ...approved }));
  return approved;
}

test("worker-current placement reads a dirty target in place and does not bypass launch policy", async () => {
  const { root, cwd, policy, ref } = await fixture();
  try {
    const workspace = join(cwd, ref.subdir);
    const entry = join(workspace, "entry.txt");
    const note = join(workspace, "notes.txt");
    const describe = { op: "describe", workspace: { repoId: ref.repoId, subdir: ref.subdir, current: true } };
    const env = { PATH: "/usr/bin:/bin", HOME: root, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
    writeFileSync(entry, "staged content\n");
    execFileSync("/usr/bin/git", ["-C", cwd, "-c", "core.hooksPath=/dev/null", "add", "--", entry], { env });
    writeFileSync(entry, "further edits\n");
    writeFileSync(note, "untracked work\n");
    const gitDir = join(cwd, ".git");
    const workerCheckout = workerCheckoutIdentity(cwd, gitDir, workspace);
    if (!workerCheckout) throw new Error("Fixture checkout identity missing");
    const pinned = { ...ref, workerCheckout };
    const open = { op: "open", workerId: policy.workerId, ref: pinned, launch: { subagentConcurrency: 1 } };

    expect(await request(policy, describe)).toMatchObject({ ok: false, error: expect.stringContaining("not approved") });
    expect(await request(policy, { ...open, ref: { ...pinned, laneId: "lane-unapproved-current" } }))
      .toMatchObject({ ok: false, error: expect.stringContaining("not approved") });

    const approved = allowCurrentWorkspace(policy);
    expect(await request(approved, describe)).toMatchObject({ ok: true, value: { workspace: { revision: ref.revision, workerCheckout } } });
    expect(await request(approved, { ...describe, workspace: { repoId: ref.repoId, revision: ref.revision, subdir: ref.subdir } }))
      .toMatchObject({ ok: false, error: expect.stringContaining("must be clean") });
    writeFileSync(join(workspace, ".env"), "PRIVATE_FIXTURE=value\n");
    expect(await request(approved, open)).toMatchObject({ ok: false, error: expect.stringContaining("refuses project configuration (.env)") });
    expect(readFileSync(entry, "utf8")).toBe("further edits\n");
    expect(readFileSync(note, "utf8")).toBe("untracked work\n");
    expect(execFileSync("/usr/bin/git", ["-C", cwd, "show", ":src/entry.txt"], { env, encoding: "utf8" })).toBe("staged content\n");
    expect(existsSync(join(gitDir, "omp-sa-checkout.lock"))).toBe(false);
    expect(WorkerLedger.count(approved)).toBe(0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test.each(["exact", "current", "trusted exact"] as const)("a released %s lane reopens only its prior physical checkout, preserving edits", async mode => {
  const { root, cwd, policy: initialPolicy, ref: initialRef } = await fixture();
  try {
    const current = mode === "current";
    const policy = mode === "exact" ? initialPolicy : allowCurrentWorkspace(initialPolicy, mode === "trusted exact");
    const repo = policy.repos[0]!;
    const gitDir = join(cwd, ".git");
    const workspace = join(cwd, initialRef.subdir);
    const checkoutIdentity = workerCheckoutIdentity(cwd, gitDir, workspace);
    if (!checkoutIdentity) throw new Error("Fixture checkout must have a verifiable identity");
    const ref = current ? { ...initialRef, workerCheckout: checkoutIdentity } : initialRef;
    const sessionId = "closed-existing-session";
    const paths = workerPaths(policy, ref.laneId);
    mkdirSync(dirname(paths.sessionFile), { mode: 0o700, recursive: true });
    writeFileSync(paths.sessionFile, JSON.stringify({ type: "session", version: 3, id: sessionId, cwd: workspace }) + "\n", { mode: 0o600 });
    const ledger = new WorkerLedger(policy);
    try {
      const reserved = ledger.reserve(ref, { repoRoot: cwd, gitDir, launchDigest: "a".repeat(64) }, null);
      const launching = { ...reserved, checkoutIdentity, phase: "launching" } as const;
      expect(ledger.transition(reserved, launching)).toBe(true);
      // Synthetic prior release, no stock invocation or real user data.
      expect(ledger.retire(launching, { sessionId, clean: true, cleanup() {} })).toBe(true);
    } finally { ledger.close(); }

    writeFileSync(join(workspace, "entry.txt"), "edited by another collaborator\n");
    writeFileSync(join(workspace, "notes.txt"), "ordinary untracked notes\n");
    const check = { gitDir, checkoutIdentity };
    if (mode === "trusted exact") {
      // The lane staged a standard, not-yet-initialized submodule without advancing HEAD.
      execFileSync("/usr/bin/git", ["-C", cwd, "update-index", "--add", "--cacheinfo", `160000,${ref.revision},extra`], {
        env: { PATH: "/usr/bin:/bin", HOME: root, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
      });
      await expect(boundWorkspace(repo, ref, check)).rejects.toThrow("submodule layout");
      writeFileSync(join(cwd, ".gitmodules"), '[submodule "extra"]\n\tpath = extra\n\turl = https://example.invalid/group/module.git\n');
    }
    await expect(boundWorkspace(repo, initialRef)).rejects.toThrow("must be clean");
    expect(await boundWorkspace(repo, ref, check)).toBe(workspace);
    const probe = { op: "probe", workerId: policy.workerId, ref };
    expect(await request(policy, probe)).toMatchObject({ ok: true, value: {
      sessionId, exitGeneration: ref.generation, reopenActive: 0,
    } });
    if (current) expect(await request(policy, { ...probe, ref: initialRef }))
      .toMatchObject({ ok: false, error: expect.stringContaining("different durable checkout binding") });
    const unseen = await request(policy, { ...probe, ref: { ...ref, laneId: "lane-unbound" } });
    expect(unseen).not.toHaveProperty("value.reopenActive");

    renameSync(workspace, join(cwd, "previous-src"));
    mkdirSync(workspace, { mode: 0o700 });
    await expect(boundWorkspace(repo, ref, check)).rejects.toThrow("original checkout");
    const replaced = await request(policy, probe);
    expect(replaced).toMatchObject({ ok: true, value: { sessionId, exitGeneration: ref.generation } });
    expect(replaced).not.toHaveProperty("value.reopenActive");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test.serial("a routine checkout commit during the reopen index scan invalidates the exact Git pin", async () => {
  const { root, cwd, policy, ref } = await fixture();
  try {
    const gitDir = join(cwd, ".git");
    const checkoutIdentity = workerCheckoutIdentity(cwd, gitDir, join(cwd, ref.subdir));
    if (!checkoutIdentity) throw new Error("Fixture checkout must have a verifiable identity");
    let committed = false;
    const spawnProcess = Bun.spawn;
    const spawn = spyOn(Bun, "spawn").mockImplementation(new Proxy(spawnProcess, {
      apply(target, receiver, args: readonly unknown[]) {
        const [command] = args;
        if (!committed && Array.isArray(command) && command.includes("ls-files") && command.includes("--stage")) {
          execFileSync("/usr/bin/git", ["-C", cwd, "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgSign=false",
            "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-qm", "Next revision"], {
            env: { PATH: "/usr/bin:/bin", HOME: root, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
          });
          committed = true;
        }
        return Reflect.apply(target, receiver, args);
      },
    }));
    try {
      await expect(boundWorkspace(policy.repos[0]!, ref, { gitDir, checkoutIdentity })).rejects.toThrow("original checkout");
      expect(committed).toBe(true);
    } finally { spawn.mockRestore(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a benign worker-current subdirectory replacement during journal preparation never opens the native socket", async () => {
  const { root, cwd, policy, ref } = await fixture();
  try {
    const workspace = join(cwd, ref.subdir);
    const gitDir = join(cwd, ".git");
    const checkoutIdentity = workerCheckoutIdentity(cwd, gitDir, workspace);
    if (!checkoutIdentity) throw new Error("Fixture checkout identity is missing");
    const agent = join(root, "agent");
    mkdirSync(agent, { mode: 0o700 });
    const command = join(root, "stock-host.ts");
    const nativeStarted = join(root, "native-started");
    await writeStockHostExecutable(command, `await Bun.write(${JSON.stringify(nativeStarted)}, "started");`);
    const paths = workerPaths(policy, ref.laneId);
    mkdirSync(dirname(paths.sessionFile), { recursive: true, mode: 0o700 });
    await expect(startHost({
      ...paths, cwd: workspace, command: [command], subagentConcurrency: 1,
      extensionPath: resolve(import.meta.dir, "../src/lane-extension.ts"),
      worker: { config: offlineMnemopi, flags: ["--no-extensions", "--no-lsp"], extensionPaths: [],
        managedUlwPath: resolve(import.meta.dir, "fixtures/managed-super") },
      workerCheckoutPin: { checkoutIdentity, repoRoot: cwd, gitDir, subdir: ref.subdir, repoId: ref.repoId, revision: ref.revision },
      env: { HOME: root, PI_CODING_AGENT_DIR: agent, PATH: "/usr/bin:/bin",
        OMP_SUPERAGENT_WORKER_ATTEMPT: crypto.randomUUID(), OMP_SUPERAGENT_ROLE: "lane" },
    }, () => {
      // The SDK has completed discovery; replace with identical checked-out
      // bytes as it receives authorization to prepare the native journal.
      renameSync(workspace, `${workspace}.original`);
      mkdirSync(workspace, { mode: 0o700 });
      writeFileSync(join(workspace, "entry.txt"), "pinned\n");
    })).rejects.toThrow("checkout directories changed during Host preparation");
    expect(existsSync(paths.sessionFile)).toBe(true);
    expect(existsSync(paths.socketPath)).toBe(false);
    expect(existsSync(nativeStarted)).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

for (const failure of ["spawn refused", "owner exited"] as const) test.serial(
  failure === "spawn refused"
    ? "worker open frees a never-spawned owner's slot and checkout without adopting its prepared journal"
    : "worker open holds the slot and checkout when an owner exits without a verified receipt", async () => {
  const { root, cwd, policy: base, ref } = await fixture();
  const command = join(root, "stock-worker.ts");
  const policy = { ...base, command: [command] };
  const agent = join(root, "agent");
  const env = { HOME: root, PI_CODING_AGENT_DIR: agent, OMP_PROFILE: undefined, PI_PROFILE: undefined,
    XDG_DATA_HOME: undefined, XDG_STATE_HOME: undefined, XDG_CACHE_HOME: undefined };
  const previous = Object.keys(env).map(name => [name, process.env[name]] as const);
  const paths = workerPaths(policy, ref.laneId);
  const lock = join(cwd, ".git", "omp-sa-checkout.lock");
  const invoke = (fields: object) =>
    prepareWorker(policy, Buffer.from(JSON.stringify({ version: 1, workerId: policy.workerId, ...fields })));
  const open = { op: "open", ref, launch: { subagentConcurrency: 1 } };
  const probe = { op: "probe", ref, reconcile: true };
  const spawnOwner = childProcess.spawn;
  let injectFailure = true;
  const owners: { child: childProcess.ChildProcess; closed: Promise<void> }[] = [];
  const spawn = spyOn(childProcess, "spawn").mockImplementation(new Proxy(spawnOwner, {
    apply(target, receiver, args: Parameters<typeof spawnOwner>) {
      const [command, argv, options] = args;
      if (command !== hostOwnerExecutable) return Reflect.apply(target, receiver, args);
      if (injectFailure && failure === "spawn refused") {
        injectFailure = false;
        // The real SDK has already prepared the journal. Make the kernel refuse
        // just this owner creation, without touching the installed binary.
        return Reflect.apply(target, receiver, [command, argv, { ...options, cwd: join(root, "missing-cwd") }]);
      }
      const child: childProcess.ChildProcess = Reflect.apply(target, receiver,
        injectFailure ? [command, [join(root, "missing-manifest.json")], options] : args);
      injectFailure = false;
      owners.push({ child, closed: new Promise(done => child.once("close", () => done())) });
      return child;
    },
  }));
  try {
    for (const [name, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    mkdirSync(agent, { mode: 0o700 });
    writeFileSync(join(agent, "config.yml"), JSON.stringify(offlineMnemopi), { mode: 0o600 });
    await writeStockHostExecutable(command, `
import { strict as assert } from "node:assert";
import { stockHostFixture } from ${JSON.stringify(join(import.meta.dir, "fixtures/stock-host.ts"))};
const sessionFile = process.argv[process.argv.indexOf("--session") + 1];
const cwd = process.argv[process.argv.indexOf("--cwd") + 1];
const workerAttempt = process.env.OMP_SUPERAGENT_WORKER_ATTEMPT;
assert.ok(sessionFile && cwd && workerAttempt);
await stockHostFixture({ sessionFile, state: () => ({ workerCwd: cwd, workerAttempt }) });
`, "--no-extensions --no-lsp");

    expect(await invoke(open)).toMatchObject({ kind: "reply", reply: { ok: false } });
    const prepared = readFileSync(paths.sessionFile, "utf8");
    expect(await readNativeSessionId(paths.sessionFile, lstatSync(paths.sessionFile))).toEqual(expect.any(String));
    expect(existsSync(paths.socketPath)).toBe(false);
    const next = { ...ref, laneId: "lane-next-worker" };
    if (failure === "owner exited") {
      expect(existsSync(lock)).toBe(true);
      expect(await invoke(probe)).toMatchObject({ kind: "reply", reply: { ok: true, value: {
        sessionFile: true, sessionId: null, uncertain: true,
      } } });
      expect(await invoke({ ...open, ref: next })).toMatchObject({ kind: "reply", reply: { ok: false,
        error: expect.stringContaining("capacity is occupied") } });
      return;
    }
    expect(existsSync(lock)).toBe(false);
    for (const fields of [open, probe, { ...open, ref: { ...ref, generation: 2 } }]) {
      expect(await invoke(fields)).toMatchObject({ kind: "reply", reply: { ok: false,
        error: expect.stringContaining("journal remains unverified") } });
    }
    expect(await invoke({ op: "attach", ref })).toMatchObject({ kind: "reply", reply: { ok: false } });

    const started = await invoke({ ...open, ref: next });
    expect(started).toMatchObject({ kind: "reply", reply: { ok: true, value: { pid: expect.any(Number) } } });
    expect(await invoke({ op: "attach", ref: next })).toMatchObject({ kind: "attach", generation: next.generation });
    expect(readFileSync(paths.sessionFile, "utf8")).toBe(prepared);
  } finally {
    spawn.mockRestore();
    for (const { child, closed } of owners) {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
      await closed;
    }
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(root, { recursive: true, force: true });
  }
}, 20_000);

test("worker wire refuses injected launch arguments, traversal and a different enrollment before touching storage", async () => {
  const { root, policy, ref } = await fixture();
  try {
    const open = { op: "open", workerId: policy.workerId, ref, launch: { subagentConcurrency: 1 } };
    for (const payload of [
      { ...open, launch: { ...open.launch, command: ["/usr/bin/false"] } },
      { ...open, launch: { ...open.launch, memorySync: false } },
      { ...open, launch: { ...open.launch, memorySync: true, dbPath: "/foreign-bank.db" } },
      { ...open, launch: { ...open.launch, memorySync: true, memoryProject: { repoId: ref.repoId, subdir: "" } } },
      { ...open, ref: { ...ref, subdir: "../elsewhere" } },
      { ...open, ref: { ...ref, laneId: `${ref.laneId}\n` } },
      { ...open, workerId: "head-two" },
    ]) {
      expect(await request(policy, payload)).toMatchObject({ ok: false });
    }
    expect(existsSync(join(policy.stateDir, "worker.sqlite"))).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a dirty checkout refuses open, releases its unused slot and never reopens that generation", async () => {
  const { root, cwd, policy, ref } = await fixture();
  try {
    writeFileSync(join(cwd, "src", "entry.txt"), "unsent edits\n");
    const open = { op: "open", workerId: policy.workerId, ref, launch: { subagentConcurrency: 1 } };
    expect(await request(policy, open)).toMatchObject({ ok: false, error: expect.stringContaining("must be clean") });
    expect(await request(policy, { op: "describe" })).toMatchObject({ ok: true, value: { active: 0 } });
    expect(await request(policy, { op: "probe", workerId: policy.workerId, ref }))
      .toMatchObject({ ok: true, value: { sessionFile: false, sealedGeneration: ref.generation } });
    expect(await request(policy, { op: "probe", workerId: policy.workerId, ref: { ...ref, generation: 2 } }))
      .toMatchObject({ ok: true, value: { socket: false, sessionFile: false, pidAlive: false, ownerAlive: false, uncertain: false } });
    expect(await request(policy, open)).toMatchObject({ ok: false, error: expect.stringContaining("cannot reopen") });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("explicitly reconciling an unreceived open prevents a late reserve without consuming worker capacity", async () => {
  const { root, policy, ref } = await fixture();
  try {
    const probe = { op: "probe", workerId: policy.workerId, ref };
    const absent = { socket: false, sessionFile: false, sessionId: null, pid: null, pidAlive: false, ownerAlive: false, uncertain: false };
    expect(await request(policy, { ...probe, ref: { ...ref, generation: 0 } }))
      .toEqual({ ok: true, value: { ...absent, memoryLaunchVersion: 1 } });
    expect(await request(policy, probe)).toEqual({ ok: true, value: { ...absent, memoryLaunchVersion: 1 } });
    const sealed = { ok: true, value: { ...absent, sealedGeneration: ref.generation } };
    expect(await request(policy, { ...probe, reconcile: true })).toEqual(sealed);
    const open = { op: "open", workerId: policy.workerId, ref, launch: { subagentConcurrency: 1 } };
    expect(await request(policy, open)).toMatchObject({ ok: false, error: expect.stringContaining("was sealed") });
    expect(await request(policy, probe)).toEqual(sealed);
    expect(WorkerLedger.count(policy)).toBe(0);

    const next = { ...ref, generation: ref.generation + 1 };
    expect(await request(policy, { ...probe, ref: next })).toEqual({ ok: true, value: { ...absent, memoryLaunchVersion: 1 } });
    // A later open reaches its configured native preflight, which cannot launch /usr/bin/false.
    expect(await request(policy, { ...open, ref: next })).toMatchObject({ ok: false });
    expect(await request(policy, { ...probe, ref: next }))
      .toEqual({ ok: true, value: { ...absent, sealedGeneration: next.generation } });
    expect(await request(policy, { ...probe, reconcile: true })).toMatchObject({ ok: false, error: expect.stringContaining("stale") });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test.each([0, 1])("the persisted first native exit proves its matching generation only when clean (exit code %s)", async code => {
  const { root, cwd, policy, ref } = await fixture();
  try {
    const ledger = new WorkerLedger(policy);
    const attempt = (() => {
      try {
        const reserved = ledger.reserve(ref, { repoRoot: cwd, gitDir: join(cwd, ".git"), launchDigest: "a".repeat(64) }, null);
        reserveCheckout(reserved);
        expect(ledger.transition(reserved, { ...reserved, phase: "launching" })).toBe(true);
        return reserved.attempt;
      } finally { ledger.close(); }
    })();

    const { socketPath, sessionFile } = remoteLanePaths(policy, ref.laneId);
    mkdirSync(dirname(socketPath), { mode: 0o700 });
    mkdirSync(dirname(sessionFile), { mode: 0o700, recursive: true });
    const sessionId = "first-worker-session";
    writeFileSync(sessionFile, JSON.stringify({ type: "session", version: 3, id: sessionId, cwd }) + "\n", { mode: 0o600 });
    const native = Bun.spawn([code === 0 ? "/usr/bin/true" : "/usr/bin/false"]);
    const owner = Bun.spawn(["/usr/bin/true"]);
    const [exitCode] = await Promise.all([native.exited, owner.exited]);
    const exit = { sessionId, sessionFile, pid: native.pid, ownerPid: owner.pid, code: exitCode, signal: null,
      persisted: true, observationsFlushed: true };
    const exitPath = `${socketPath}.exit.json`;
    const probe = { op: "probe", workerId: policy.workerId, ref };
    writeFileSync(exitPath, JSON.stringify({ ...exit, workerAttempt: crypto.randomUUID() }), { mode: 0o600 });
    expect(await request(policy, { ...probe, reconcile: true })).toEqual({ ok: true, value: {
      socket: false, sessionFile: true, sessionId: null, pid: null, pidAlive: false, ownerAlive: false, uncertain: true,
    } });
    expect(WorkerLedger.count(policy)).toBe(1);

    writeFileSync(exitPath, JSON.stringify({ ...exit, workerAttempt: attempt }));
    const absent = { socket: false, sessionFile: true, sessionId, pid: null, pidAlive: false, ownerAlive: false, uncertain: false };
    const proved = { ok: true, value: { ...absent, sealedGeneration: ref.generation,
      ...(code === 0 ? { exitGeneration: ref.generation } : {}) } };
    expect(await request(policy, probe)).toEqual(proved);
    expect(WorkerLedger.count(policy)).toBe(0);
    expect(await request(policy, probe)).toEqual(proved);
    expect(await request(policy, { ...probe, ref: { ...ref, generation: ref.generation + 1 } }))
      .toEqual({ ok: true, value: absent });
    const next = { ...ref, generation: ref.generation + 1 };
    expect(await request(policy, { ...probe, ref: next, reconcile: true }))
      .toEqual({ ok: true, value: { ...absent, sealedGeneration: next.generation } });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test.each([
  [0o664, 0o775],
  [0o200, 0o700],
] as const)("worker placement frees a proven dead checkout without trusting or changing journal modes %s/%s", async (fileMode, dirMode) => {
  const { root, cwd, policy, ref } = await fixture();
  try {
    const gitDir = join(cwd, ".git");
    const lock = join(gitDir, "omp-sa-checkout.lock");
    const ledger = new WorkerLedger(policy);
    const reservation = ledger.reserve(ref, { repoRoot: cwd, gitDir, launchDigest: "a".repeat(64) }, null);
    try {
      reserveCheckout(reservation);
      expect(ledger.transition(reservation, { ...reservation, phase: "launching" })).toBe(true);
    } finally { ledger.close(); }

    const { socketPath, sessionFile } = remoteLanePaths(policy, ref.laneId);
    mkdirSync(dirname(socketPath), { mode: 0o700 });
    mkdirSync(dirname(sessionFile), { mode: 0o700, recursive: true });
    const journal = `${JSON.stringify({ type: "session", version: 3, id: "legacy-worker", cwd })}\n`;
    writeFileSync(sessionFile, journal, { mode: 0o600 });
    chmodSync(sessionFile, fileMode);
    chmodSync(dirname(sessionFile), dirMode);
    const native = Bun.spawn(["/usr/bin/true"]);
    const owner = Bun.spawn(["/bin/cat"], { stdin: "pipe", stdout: "ignore" });
    try {
      await native.exited;
      const exit = { sessionId: "legacy-worker", sessionFile, pid: native.pid, ownerPid: owner.pid,
        workerAttempt: reservation.attempt, code: 0, signal: null, persisted: true, observationsFlushed: true };
      const exitPath = `${socketPath}.exit.json`;
      const describe = { op: "describe", workspace: { repoId: ref.repoId, revision: ref.revision, subdir: ref.subdir } };
      writeFileSync(exitPath, JSON.stringify(exit), { mode: 0o600 });
      expect(await request(policy, describe)).toMatchObject({ ok: true, value: { active: 1 } });
      expect(existsSync(lock)).toBe(true);
      await owner.stdin.end();
      await owner.exited;

      writeFileSync(exitPath, JSON.stringify({ ...exit, workerAttempt: crypto.randomUUID() }));
      expect(await request(policy, describe)).toMatchObject({ ok: true, value: { active: 1 } });
      expect(existsSync(lock)).toBe(true);

      writeFileSync(exitPath, JSON.stringify(exit));
      const otherCwd = join(root, "other-checkout");
      execFileSync("git", ["clone", "-q", "--local", "--no-hardlinks", cwd, otherCwd]);
      execFileSync("git", ["-C", otherCwd, "remote", "set-url", "origin", "https://example.invalid/worker/other.git"]);
      const otherId = await workerRepositoryIdentity(otherCwd);
      if (!otherId) throw new Error("Fixture second checkout must have a verifiable identity");
      const scoped = { ...policy, repos: [...policy.repos, { id: otherId, cwd: otherCwd }] };
      writeFileSync(join(policy.stateDir, "policy.json"), JSON.stringify({ fingerprint: "a".repeat(64), ...scoped }));
      const previousOrigin = execFileSync("git", ["-C", cwd, "remote", "get-url", "origin"], { encoding: "utf8" }).trim();
      const setOrigin = (origin: string) => execFileSync("git", ["-C", cwd, "remote", "set-url", "origin", origin]);
      setOrigin("https://example.invalid/worker/moved.git");
      try {
        expect(await request(scoped, { ...describe, workspace: { ...describe.workspace, repoId: otherId } }))
          .toMatchObject({ ok: true, value: { active: 1 } });
        expect(existsSync(lock)).toBe(true);
      } finally { setOrigin(previousOrigin); }

      expect(await request(scoped, describe)).toMatchObject({ ok: true, value: { active: 0 } });
      expect(existsSync(lock)).toBe(false);
      expect(lstatSync(sessionFile).mode & 0o777).toBe(fileMode);
      expect(lstatSync(dirname(sessionFile)).mode & 0o777).toBe(dirMode);
      const probe = { op: "probe", workerId: policy.workerId, ref, reconcile: true };
      expect(await request(policy, probe)).toMatchObject({ ok: false, error: expect.stringContaining("journal remains unverified") });
      const ledger = new WorkerLedger(policy);
      try {
        const next = ledger.reserve({ ...ref, laneId: "lane-other-work" }, { repoRoot: cwd, gitDir, launchDigest: "b".repeat(64) }, null);
        reserveCheckout(next);
        expect(ledger.retire(next)).toBe(true);
      } finally { ledger.close(); }
      expect(await request(policy, { ...probe, ref: { ...ref, generation: 2 } }))
        .toMatchObject({ ok: false, error: expect.stringContaining("journal remains unverified") });
    } finally {
      if (owner.exitCode === null) owner.kill();
      await owner.exited;
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

const heldSessionId = "worker-retirement-fixture";
async function workerExitFixture(options: {
  readonly root: string; readonly cwd: string; readonly policy: WorkerPolicy; readonly ref: WorkerLaneRef & WorkerGitWorkspace;
  readonly mode: "startup-error" | "activation-error" | "checkout-identity-error" | "guarded" | "unsolicited";
}) {
  const { root, cwd, policy, ref, mode } = options;
  const gitDir = join(cwd, ".git");
  const workspace = ref.workerCheckout ? join(cwd, ref.subdir) : cwd;
  const checkoutPin = ref.workerCheckout && {
    repoRoot: cwd, gitDir, subdir: ref.subdir, repoId: ref.repoId, revision: ref.revision, checkoutIdentity: ref.workerCheckout,
  };
  const ledger = new WorkerLedger(policy);
  const reservation = ledger.reserve(ref, { repoRoot: cwd, gitDir, launchDigest: "a".repeat(64) }, null);
  const launching = { ...reservation, phase: "launching",
    ...(checkoutPin && { checkoutIdentity: checkoutPin.checkoutIdentity }) } as const;
  try {
    reserveCheckout(reservation);
    expect(ledger.transition(reservation, launching)).toBe(true);
  } finally { ledger.close(); }

  const { socketPath, sessionFile } = remoteLanePaths(policy, ref.laneId);
  mkdirSync(dirname(socketPath), { mode: 0o700 });
  if (mode !== "startup-error") {
    mkdirSync(dirname(sessionFile), { mode: 0o700, recursive: true });
    writeFileSync(sessionFile, `${JSON.stringify({ type: "session", version: 3, id: heldSessionId, cwd: workspace })}\n`, { mode: 0o600 });
  }
  const manifest = join(root, "owner.json");
  const command = mode === "startup-error" ? ["/usr/bin/false"]
    : [process.execPath, "--no-env-file", join(import.meta.dir, "fixtures/worker-retirement-peer.ts")];
  writeFileSync(manifest, JSON.stringify({
    options: { command, cwd: workspace, socketPath, sessionFile, managedUlwPath: root,
      ...(checkoutPin && { workerCheckoutPin: checkoutPin }) },
    args: [], configPath: join(root, "config.json"), nativeSocket: join(root, "native.sock"),
    helperPath: resolve(import.meta.dir, "../src/host-sdk-helper.ts"), toolsExplicitlySelected: false, noTools: false,
  }), { mode: 0o600 });
  const owner = Bun.spawn([await requireHostOwner(), manifest], {
    cwd: root, env: { PATH: "/usr/bin:/bin", HOME: root, OMP_SUPERAGENT_BUN: process.execPath,
      OMP_SUPERAGENT_WORKER_ATTEMPT: reservation.attempt, OMP_SUPERAGENT_MANAGED_ULW_PATH: root,
      FIXTURE_SESSION_ID: heldSessionId, FIXTURE_SESSION_FILE: sessionFile, FIXTURE_CWD: workspace, FIXTURE_EXIT_MODE: mode },
    stdin: "ignore", stdout: "ignore", stderr: "pipe", timeout: 5_000,
  });
  return { socketPath, sessionFile, owner, launching, lock: join(gitDir, "omp-sa-checkout.lock") };
}

test("a worker-current native activation with mismatched checkout proof never exposes a ready socket", async () => {
  const { root, cwd, policy: originalPolicy, ref: originalRef } = await fixture();
  try {
    const workerCheckout = workerCheckoutIdentity(cwd, join(cwd, ".git"), join(cwd, originalRef.subdir));
    if (!workerCheckout) throw new Error("Fixture checkout identity is missing");
    const ref = { ...originalRef, workerCheckout };
    const policy = allowCurrentWorkspace(originalPolicy);
    const { socketPath, owner } = await workerExitFixture({ root, cwd, policy, ref, mode: "checkout-identity-error" });
    const [status, log] = await Promise.all([owner.exited, new Response(owner.stderr).text()]);
    expect(status).toBe(1);
    expect(log).toContain("Worker checkout mismatch was private");
    expect(log).toContain("Native worker-current activation did not confirm the admitted checkout");
    expect(existsSync(socketPath)).toBe(false);
    expect(await request(policy, { op: "attach", workerId: policy.workerId, ref })).toMatchObject({ ok: false });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test.each(["startup-error", "activation-error"] as const)("a reaped child on %s frees checkout capacity without granting a resumable exit", async mode => {
  const { root, cwd, policy, ref } = await fixture();
  try {
    const { socketPath, owner, lock } = await workerExitFixture({ root, cwd, policy, ref, mode });
    const describe = { op: "describe", workspace: { repoId: ref.repoId, revision: ref.revision, subdir: ref.subdir } };
    expect(await owner.exited).toBe(1);
    expect(await new Response(owner.stderr).text()).toContain(
      mode === "startup-error" ? "Native RPC did not become ready" : "Native lifecycle activation failed");

    const exitPath = `${socketPath}.exit.json`;
    expect(existsSync(exitPath)).toBe(false);
    if (mode === "activation-error") {
      // An unreadable older receipt cannot mask the independent record.
      writeFileSync(exitPath, "{}", { mode: 0o200 });
    }
    expect(await request(policy, describe)).toMatchObject({ ok: true, value: { active: 0 } });
    expect(existsSync(lock)).toBe(false);
    if (mode === "activation-error") expect(lstatSync(exitPath).mode & 0o777).toBe(0o200);
    else expect(existsSync(exitPath)).toBe(false);
    const next = { ...ref, generation: ref.generation + 1 };
    expect(await request(policy, { op: "open", workerId: policy.workerId, ref: next, launch: { subagentConcurrency: 1 } }))
      .toMatchObject({ ok: false, error: expect.stringContaining("journal remains unverified") });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test.each(["unsolicited", "guarded"] as const)("a previously attached checkout needs a settled shutdown when its journal is untrusted (%s)", async mode => {
  const { root, cwd, policy, ref } = await fixture();
  try {
    const { socketPath, owner, lock, launching, sessionFile } = await workerExitFixture({ root, cwd, policy, ref, mode });
    const lines = createInterface({ input: Readable.fromWeb(owner.stderr) });
    try {
      let activated = false;
      for await (const line of lines) {
        if (line === "Worker fixture activated") {
          activated = true;
          break;
        }
        if (line.startsWith("Host owner:")) throw new Error(line);
      }
      expect(activated).toBe(true);
      const { connection, identity } = await HostConnection.open(socketPath);
      try {
        const ledger = new WorkerLedger(policy);
        try {
          expect(ledger.transition(launching, { ...launching, phase: "live", identity, sessionId: identity.sessionId })).toBe(true);
        } finally { ledger.close(); }
        if (mode === "guarded") {
          expect(await connection.request({ type: "shutdown_host" })).toMatchObject({ success: true });
        } else {
          // A stock process can exit without the idle/owned-work shutdown fence.
          process.kill(identity.pid, "SIGTERM");
        }
        expect(await owner.exited).toBe(mode === "guarded" ? 0 : 1);
      } finally { await connection.close(); }
    } finally {
      lines.close();
      if (owner.exitCode === null) owner.kill();
      await owner.exited;
    }

    expect(await Bun.file(`${socketPath}.exit.json`).json()).toMatchObject({
      workerAttempt: launching.attempt, ownerPid: owner.pid, sessionId: heldSessionId,
    });
    chmodSync(sessionFile, 0o664);
    const describe = { op: "describe", workspace: { repoId: ref.repoId, revision: ref.revision, subdir: ref.subdir } };
    expect(await request(policy, describe)).toMatchObject({ ok: true, value: { active: mode === "guarded" ? 0 : 1 } });
    expect(existsSync(lock)).toBe(mode === "unsolicited");
    expect(lstatSync(sessionFile).mode & 0o777).toBe(0o664);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test.each([
  [".omp/config.yml", ".omp"],
  [".env.local", ".env.local"],
  [".mcp.json", ".mcp.json"],
  [".claude/settings.local.json", ".claude"],
  ["src/bunfig.toml", "bunfig.toml"],
])("worker open refuses startup input %s at its selected directory or repository ancestor", async (file, name) => {
  const { root, policy, ref } = await fixture(file);
  try {
    const open = { op: "open", workerId: policy.workerId, ref, launch: { subagentConcurrency: 1 } };
    expect(await request(policy, open)).toMatchObject({ ok: false, error: expect.stringContaining(`(${name})`) });
    expect(existsSync(remoteLanePaths(policy, ref.laneId).sessionFile)).toBe(false);
    expect(await request(policy, { op: "describe" })).toMatchObject({ ok: true, value: { active: 0 } });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("the worker child retains the target model profile but discards ambient code and credential inputs", async () => {
  const { root, cwd, policy } = await fixture();
  try {
    const agent = join(root, "profile");
    mkdirSync(agent, { mode: 0o700 });
    const approved = join(agent, "approved-provider.ts");
    writeFileSync(approved, "export {};\n", { mode: 0o600 });
    writeFileSync(join(agent, "worker-extensions.json"), JSON.stringify([approved]), { mode: 0o600 });
    const { env, profile } = workerLaunchProfile(policy, cwd, { HOME: root, PATH: `.:${cwd}:/usr/bin`,
      PI_CODING_AGENT_DIR: agent, OPENAI_API_KEY: "fixture-only", SSH_AUTH_SOCK: "/tmp/ssh-agent",
      DISCORD_BOT_TOKEN: "fixture", CUSTOM_TOKEN_NAME: "fixture", PI_CONFIG_FILES: "/tmp/other-profile",
      BUN_OPTIONS: "--preload fixture", OMP_SUPERAGENT_TEST_MANAGED_ULW_PATH: cwd });
    expect(env).toMatchObject({ HOME: root, PI_CODING_AGENT_DIR: agent, OPENAI_API_KEY: "fixture-only" });
    expect(env.PATH?.split(":")).not.toContain(cwd);
    expect(env.PATH?.split(":")).not.toContain(".");
    for (const name of ["SSH_AUTH_SOCK", "DISCORD_BOT_TOKEN", "CUSTOM_TOKEN_NAME", "PI_CONFIG_FILES",
      "BUN_OPTIONS", "OMP_SUPERAGENT_TEST_MANAGED_ULW_PATH"]) expect(env).not.toHaveProperty(name);
    expect(profile.extensionPaths).toEqual([approved]);

    const rejected = join(agent, "checkout-module.ts");
    const source = join(cwd, "candidate.ts");
    writeFileSync(source, "export {};\n");
    symlinkSync(source, rejected);
    writeFileSync(join(agent, "worker-extensions.json"), JSON.stringify([rejected]), { mode: 0o600 });
    expect(() => workerLaunchProfile(policy, cwd, { HOME: root, PI_CODING_AGENT_DIR: agent })).toThrow(/owned canonical path/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("worker open refuses executable Git configuration before stock CLI startup", async () => {
  const { root, cwd, policy, ref } = await fixture();
  try {
    execFileSync("/usr/bin/git", ["-C", cwd, "config", "--local", "filter.unapproved.clean", "fixture-value"],
      { env: { PATH: "/usr/bin:/bin", HOME: root, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
    const open = { op: "open", workerId: policy.workerId, ref, launch: { subagentConcurrency: 1 } };
    expect(await request(policy, open)).toMatchObject({ ok: false, error: expect.stringContaining("nonstandard local Git configuration") });
    expect(existsSync(remoteLanePaths(policy, ref.laneId).sessionFile)).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("the worker profile refuses model credentials that need a command run from the checkout", async () => {
  const { root, cwd, policy } = await fixture();
  try {
    const agent = join(root, "profile");
    mkdirSync(agent, { mode: 0o700 });
    writeFileSync(join(agent, "models.yaml"), "providers:\n  fixture:\n    apiKey: '!fixture-value'\n", { mode: 0o600 });
    expect(() => workerLaunchProfile(policy, cwd, { HOME: root, PI_CODING_AGENT_DIR: agent }))
      .toThrow(/command-backed settings or model credentials/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a journal file not bound by a worker receipt cannot be opened or attached", async () => {
  const { root, policy, ref } = await fixture();
  try {
    const { sessionFile } = remoteLanePaths(policy, ref.laneId);
    mkdirSync(dirname(sessionFile), { recursive: true, mode: 0o700 });
    writeFileSync(sessionFile, `${JSON.stringify({ type: "session", id: "unrelated" })}\n`, { mode: 0o600 });
    const bound = { workerId: policy.workerId, ref };
    expect(await request(policy, { ...bound, op: "probe", ref: { ...ref, generation: 0 } }))
      .toMatchObject({ ok: true, value: { sessionFile: true, sessionId: null, uncertain: true } });
    expect(await request(policy, { ...bound, op: "open", launch: { subagentConcurrency: 1 } }))
      .toMatchObject({ ok: false, error: expect.stringContaining("unverified socket or journal") });
    expect(await request(policy, { ...bound, op: "attach" })).toMatchObject({ ok: false });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test.each(["stale attempt", "wrong session", "replaced journal", "wrong checkout proof", "replaced checkout"] as const)(
  "the native attach socket refuses %s after admission without forwarding pipelined work", async drift => {
    const { root, cwd, policy: originalPolicy, ref: originalRef } = await fixture();
    const current = drift === "wrong checkout proof" || drift === "replaced checkout";
    const policy = current ? allowCurrentWorkspace(originalPolicy) : originalPolicy;
    const gitDir = join(cwd, ".git");
    const workspace = join(cwd, originalRef.subdir);
    const checkoutIdentity = workerCheckoutIdentity(cwd, gitDir, workspace);
    if (!checkoutIdentity) throw new Error("Fixture checkout identity is missing");
    const ref = current ? { ...originalRef, workerCheckout: checkoutIdentity } : originalRef;
    const { socketPath, sessionFile } = remoteLanePaths(policy, ref.laneId);
    const sessionId = "fixture-session";
    const journal = `${JSON.stringify({ type: "session", version: 3, id: sessionId, cwd })}\n`;
    mkdirSync(dirname(socketPath), { mode: 0o700 });
    mkdirSync(dirname(sessionFile), { mode: 0o700, recursive: true });
    writeFileSync(sessionFile, journal, { mode: 0o600 });

    const ledger = new WorkerLedger(policy);
    const reservation = ledger.reserve(ref, { repoRoot: cwd, gitDir, launchDigest: "a".repeat(64) }, null);
    reserveCheckout(reservation);
    const native = Bun.spawn(["/bin/sleep", "60"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    const ready = { type: "ready", protocolVersion: 1, supportedProtocolVersions: [1, 2] };
    const workerCheckoutProof = { checkoutIdentity, revision: ref.revision };
    const launch = { hostPid: native.pid, adapterOwnerPid: process.pid, sessionFile, sessionId, workerAttempt: reservation.attempt,
      ...(current && { workerCheckoutProof }) };
    const peers = new Set<Socket>();
    const receivedAfterAdmission: string[] = [];
    let connections = 0;
    const server = createServer(socket => {
      peers.add(socket);
      socket.on("close", () => peers.delete(socket));
      socket.on("error", () => socket.destroy());
      const admission = ++connections === 1;
      const lines = createInterface({ input: socket });
      lines.on("line", line => {
        if (!admission) { receivedAfterAdmission.push(line); return; }
        const command: unknown = JSON.parse(line);
        if (!command || typeof command !== "object" || !("id" in command) || !("type" in command)) return;
        const data = command.type === "negotiate_protocol" ? { protocolVersion: 2 }
          : { ...launch, adapterProtocol: "owned-stock-stdio-v1", loadedSuperkitPath: root };
        socket.write(`${JSON.stringify({ type: "response", id: command.id, command: command.type, success: true, data })}\n`);
      });
      if (admission) { socket.write(`${JSON.stringify(ready)}\n`); return; }
      if (drift === "replaced journal") {
        writeFileSync(`${sessionFile}.replacement`, journal, { mode: 0o600 });
        renameSync(`${sessionFile}.replacement`, sessionFile);
      } else if (drift === "replaced checkout") {
        renameSync(workspace, `${workspace}.original`);
        mkdirSync(workspace, { mode: 0o700 });
        writeFileSync(join(workspace, "entry.txt"), "pinned\n");
      }
      const workerIdentity = {
        ...launch,
        ...(drift === "stale attempt" && { workerAttempt: crypto.randomUUID() }),
        ...(drift === "wrong session" && { sessionId: "other-fixture-session" }),
        ...(drift === "wrong checkout proof" && {
          workerCheckoutProof: { ...workerCheckoutProof, revision: "f".repeat(40) },
        }),
      };
      socket.write(`${JSON.stringify({ ...ready, workerIdentity })}\n`);
    });

    try {
      await new Promise<void>((done, fail) => { server.once("error", fail).listen(socketPath, done); });
      chmodSync(socketPath, 0o600);
      const { dev, ino } = lstatSync(socketPath);
      expect(ledger.transition(reservation, { ...reservation, phase: "live", sessionId,
        ...(current && { checkoutIdentity }),
        identity: { dev, ino, pid: native.pid, ownerPid: process.pid, sessionId, sessionFile } })).toBe(true);
      const prompt = `${JSON.stringify({ type: "prompt", id: "must-not-reach-host", message: "Do not submit this turn" })}\n`;
      expect(await request(policy, { op: "attach", workerId: policy.workerId, ref }, prompt))
        .toEqual({ ok: false, error: "Worker lane changed before attach" });
      expect(connections).toBe(2);
      expect(receivedAfterAdmission).toEqual([]);
    } finally {
      ledger.close();
      native.kill();
      await native.exited;
      for (const socket of peers) socket.destroy();
      if (server.listening) await new Promise<void>(done => server.close(() => done()));
      rmSync(root, { recursive: true, force: true });
    }
  },
);
