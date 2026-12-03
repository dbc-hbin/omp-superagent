import { afterEach, expect, jest, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { addDirectWorker, addWorker, listWorkers } from "../src/worker/worker-registration";
import { workerRepositoryHead, workerRepositoryIdentity } from "../src/worker/worker-repository";
import { pullWorkerMemory, recordWorkerMemoryRequest, verifyMemoryCheckout, workerMemoryStatus } from "../src/runtime/worker-memory";
import { Store } from "../src/storage/store";
import type { WorkerDescription, WorkerLaneRef, WorkerSelector } from "../src/worker/worker-wire";

const placementModule = fileURLToPath(new URL("../src/worker/worker-placement.ts", import.meta.url));
const registrationModule = fileURLToPath(new URL("../src/worker/worker-registration.ts", import.meta.url));
const origin = "https://github.com/example/project.git";
const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  const result = Bun.spawnSync(["/usr/bin/git", "-C", cwd, "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
    "-c", "commit.gpgSign=false", ...args], {
    env: { PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
    stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 10_000,
  });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return result.stdout.toString().trimEnd();
}

async function repo(cwd: string, url: string): Promise<void> {
  await mkdir(join(cwd, "docs"), { recursive: true });
  git(cwd, "init", "--quiet", "--template=");
  git(cwd, "remote", "add", "origin", url);
  await writeFile(join(cwd, "docs", "note"), "committed text\n");
  await writeFile(join(cwd, ".gitignore"), "private.txt\n");
  git(cwd, "add", ".");
  git(cwd, "commit", "--quiet", "-m", "Fixture");
}

async function setup() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "omp-sa-placement-")));
  roots.push(root);
  const cwd = join(root, "source", "project");
  const stateDir = join(root, "state");
  const bin = join(root, "bin");
  const replies = join(root, "replies");
  const calls = join(root, "describes");
  await Promise.all([mkdir(bin), mkdir(replies), repo(cwd, origin)]);
  await writeFile(join(bin, "ssh"), `#!/bin/sh
while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do shift; done
[ "$#" -eq 3 ] && { [ "$3" = "omp-sa-worker-v1" ] || [ "$3" = "omp-sa worker serve --direct" ]; } || exit 11
IFS= read -r request || exit 12
case "$request" in *'"op":"describe"'*'"workspace":'*) ;; *) exit 13 ;; esac
printf '%s\\n' "$2" >> "$DESCRIBE_CALLS"
printf '%s\\n' "$request" >> "$DESCRIBE_CALLS.requests"
exec /bin/cat "$DESCRIBE_REPLIES/$2.json"
`, { mode: 0o700 });
  // Measure the paired inventory independently from the source checkout.
  const workerRepo = join(root, "worker", "project");
  await repo(workerRepo, "git@github.com:example/project");
  const repoId = await workerRepositoryIdentity(workerRepo);
  if (!repoId) throw new Error("Fixture could not identify the worker repository");
  return { root, cwd, stateDir, bin, calls, replies, workerRepo, repoId };
}

type Fixture = Awaited<ReturnType<typeof setup>>;

async function memoryFixture() {
  const f = await setup();
  await mkdir(f.stateDir);
  const store = new Store(join(f.stateDir, "coordination.sqlite"));
  const registration = { description: { workerId: "lab", stateDir: "/worker/state", platform: "linux" as const,
    capacity: 1, active: 1, repos: [{ id: f.repoId, cwd: "/worker/project" }] },
    destination: "worker@lab.invalid", identityFile: "/head/worker.key" };
  const remote = { workerId: "lab", stateDir: "/worker/state", subdir: "", repoId: f.repoId, revision: git(f.cwd, "rev-parse", "HEAD") };
  const lane = { id: "lane-scope", generation: 3, cwd: f.cwd, repoRoot: f.cwd, sessionId: "native-session",
    sessionFile: "/worker/state/sessions/lane-scope/session.jsonl", pid: 42, remote };
  const probe = async () => ({ socket: true, sessionFile: true, ownerAlive: true, pidAlive: true,
    uncertain: false, pid: lane.pid, sessionId: lane.sessionId, memorySyncVersion: 1 as const });
  return { f, lane, registration, store, probe };
}

test("an idle read that loses its enrollment or native owner cannot commit or advance the pull cursor", async () => {
  const { lane, registration, store, probe } = await memoryFixture();
  try {
    git(lane.cwd, "branch", "-m", "release+hotfix");
    for (const revoked of ["owner", "enrollment", "head work", "native policy", "checkout revision"]) {
      let responded = false, writes = 0;
      await pullWorkerMemory(store, lane, {
        registration, lookup: async () => responded && revoked === "enrollment"
          ? { ...registration, destination: "worker@other.invalid" } : registration,
        current: () => !(responded && revoked === "owner"), confirmIdleHead: async () => {
          if (revoked === "checkout revision") git(lane.cwd, "commit", "--allow-empty", "-qm", "Changed during idle readback");
          return revoked !== "head work";
        },
        ownsStatus: () => true, canIndex: () => true,
        probe,
        connection: { request: async command => {
          expect(command).toEqual({ type: "get_worker_memory", after: 0 });
          responded = true;
          return { success: true, data: { after: 0, next: 1, stamp: "b".repeat(64), records: [] } };
        } },
        destination: () => {
          const revision = responded;
          return { namespace: "original-project", receiptNamespace: "project-scope", importPage() {
            if (revoked === "native policy" && revision !== responded) return undefined;
            writes++; return undefined;
          } };
        },
      });
      expect(responded).toBe(true);
      expect(writes).toBe(0);
      expect(workerMemoryStatus(store, lane.id)).toBeNull();
    }
  } finally { store.close(); }
});

test("ordinary placement with a Git include does not qualify for a private memory bank", async () => {
  const { lane, store, f } = await memoryFixture();
  try {
    const before = await verifyMemoryCheckout(lane);
    expect(before?.unchanged()).toBe(true);
    const extra = join(f.root, "user.gitconfig");
    await writeFile(extra, "[user]\n\tname = Offline Fixture\n");
    git(lane.cwd, "config", "include.path", extra);
    expect(await workerRepositoryIdentity(lane.cwd)).toBe(lane.remote.repoId);
    expect(git(lane.cwd, "rev-parse", "HEAD")).toBe(lane.remote.revision);
    expect(before?.unchanged()).toBe(false);
    expect(await verifyMemoryCheckout(lane)).toBeUndefined();
  } finally { store.close(); }
});

test("an enrolled subdirectory replaced by a nested clone of the same revision cannot pull facts", async () => {
  const { lane, registration, store, probe } = await memoryFixture();
  try {
    const cwd = join(lane.cwd, "docs");
    const nested = join(lane.repoRoot, "nested-clone");
    git(lane.repoRoot, "clone", "--local", "--no-hardlinks", "--no-checkout", lane.repoRoot, nested);
    git(nested, "remote", "set-url", "origin", origin);
    await fs.rename(join(nested, ".git"), join(cwd, ".git"));
    expect(git(cwd, "rev-parse", "HEAD")).toBe(lane.remote.revision);
    expect(await workerRepositoryIdentity(cwd)).toBe(lane.remote.repoId);
    let pages = 0;
    await pullWorkerMemory(store, { ...lane, cwd, remote: { ...lane.remote, subdir: "docs" } }, {
      registration, lookup: async () => registration, probe, current: () => true, confirmIdleHead: async () => true,
      ownsStatus: () => true, canIndex: () => true,
      connection: { request: async () => { pages++; return { success: false }; } },
      destination: () => ({ namespace: "original", receiptNamespace: "project", importPage() { return undefined; } }),
    });
    expect(pages).toBe(0);
    expect(workerMemoryStatus(store, lane.id)).toBeNull();
  } finally { store.close(); }
});

test.each(["before the pull", "after the worker replies"] as const)(
  "directory memory survives a commit and HEAD restart, but not a same-path replacement %s", async when => {
    const { f, lane, registration, store, probe } = await memoryFixture();
    const cwd = join(f.cwd, "docs");
    const directoryLane = { ...lane, cwd, repoRoot: null, remote: { workerId: lane.remote.workerId,
      stateDir: lane.remote.stateDir, directory: { requested: "~/project/docs", cwd: "/worker/project/docs", identity: "3:7" } } };
    const direct = { destination: registration.destination, transport: "direct" as const, remoteCommand: "omp-sa worker serve --direct",
      description: { ...registration.description, pathPlacement: true as const, repos: [] } };
    // Use the origin of a separate worker checkout and do not compare revisions.
    const project = { repoId: f.repoId, subdir: "docs" };
    let opened = store, requests = 0, replaceOnReply = false;
    const facts: string[] = [];
    const replaceDirectory = async () => {
      await rename(cwd, join(f.cwd, "old-docs"));
      await mkdir(cwd);
      await writeFile(join(cwd, "note"), "committed text\n");
    };
    const read = () => pullWorkerMemory(opened, directoryLane, {
      registration: direct, lookup: async () => direct, probe, current: () => true, confirmIdleHead: async () => true,
      ownsStatus: () => true, canIndex: () => true,
      connection: { request: async () => {
        requests++;
        if (replaceOnReply) await replaceDirectory();
        const stamp = requests === 1 ? "1" : "2";
        return { success: true, data: { after: 0, next: 0, stamp: stamp.repeat(64),
          records: [{ at: requests, id: stamp.repeat(16), content: requests === 1 ? "Local build fixture." : "Another fact." }] } };
      } },
      destination: () => ({ namespace: "bank", receiptNamespace: "project", importPage(records) {
        facts.push(...records.map(record => record.content));
        return { inserted: 1, skipped: 0, rejected: 0, lexical: 1, indexed: 0, disabled: 0, pending: 0, deferred: 0 };
      } }),
    });
    try {
      await read();
      expect(requests).toBe(0); // A live-capability probe alone cannot authorize a directory.
      expect(await verifyMemoryCheckout(directoryLane, { ...project, subdir: "" })).toBeUndefined();
      expect(await verifyMemoryCheckout(directoryLane, { ...project, repoId: "f".repeat(64) })).toBeUndefined();
      const proof = await verifyMemoryCheckout(directoryLane, project);
      if (!proof) throw new Error("Fixture did not prove the matching HEAD project");
      expect(recordWorkerMemoryRequest(store, directoryLane.id, proof)).toEqual({ memorySync: true, memoryProject: project });
      git(f.cwd, "commit", "--allow-empty", "-qm", "Different HEAD revision");
      opened.close();
      opened = new Store(join(f.stateDir, "coordination.sqlite"));
      await read();
      expect(workerMemoryStatus(opened, directoryLane.id)).toMatchObject({ status: "checked", inserted: 1 });
      expect(facts).toEqual(["Local build fixture."]);
      if (when === "before the pull") await replaceDirectory();
      else replaceOnReply = true;
      await read();
      expect(requests).toBe(when === "before the pull" ? 1 : 2);
      expect(facts).toEqual(["Local build fixture."]);
    } finally { opened.close(); }
  },
);

test("only a complete stable scan suppresses retransmission after HEAD reopens its coordination store", async () => {
  const { f, lane, registration, store, probe } = await memoryFixture();
  let currentStore = store;
  const first = "1".repeat(64), second = "2".repeat(64);
  const requests: Record<string, unknown>[] = [];
  const pages = [{ after: 0, next: 1, stamp: first }, { after: 1, next: 0, stamp: second },
    { after: 0, next: 0, stamp: second }, null, { after: 0, next: 0, stamp: second }];
  let imports = 0;
  try {
    for (const page of pages) {
      await pullWorkerMemory(currentStore, lane, {
        registration, lookup: async () => registration, current: () => true, confirmIdleHead: async () => true,
        ownsStatus: () => true, canIndex: () => true, probe,
        connection: { request: async command => {
          requests.push(command);
          if (!page) return { success: false };
          return { success: true, data: { ...page, records: [] } };
        } },
        destination: () => ({ namespace: "original-project", receiptNamespace: "project-scope", importPage() {
          imports++;
          return { inserted: 0, skipped: 0, rejected: 0, lexical: 0, indexed: 0, disabled: 0, pending: 0, deferred: 0 };
        } }),
      });
      if (!page) expect(workerMemoryStatus(currentStore, lane.id)?.status).toBe("unavailable");
      currentStore.close();
      currentStore = new Store(join(f.stateDir, "coordination.sqlite"));
    }
    expect(requests).toEqual([0, 1, 0, 0, 0].map((after, i) => ({
      type: "get_worker_memory", after, ...(i >= 3 && { unchanged: second }),
    })));
    expect(imports).toBe(3);
    expect(workerMemoryStatus(currentStore, lane.id)?.status).toBe("unchanged");
  } finally { currentStore.close(); }
});

test("optional memory receipts yield to durable Gateway admission without blocking HEAD", async () => {
  const { f, store } = await memoryFixture();
  const keys = ["worker-memory:imported:first", "worker-memory:imported:second"];
  try {
    using gateway = new Database(join(f.stateDir, "coordination.sqlite"), { readwrite: true });
    gateway.exec("BEGIN IMMEDIATE");
    try {
      const before = performance.now();
      expect(store.tryWorkerMemoryMeta(keys, "1")).toBe(false);
      expect(performance.now() - before).toBeLessThan(750);
      expect(keys.map(key => store.getMeta(key))).toEqual([null, null]);
    } finally { gateway.exec("ROLLBACK"); }
    expect(store.tryWorkerMemoryMeta(keys, "1")).toBe(true);
    expect(keys.map(key => store.getMeta(key))).toEqual(["1", "1"]);
  } finally { store.close(); }
});

test("an index task lost on HEAD restart is reported as unconfirmed without copying the fact again", async () => {
  const { f, lane, registration, store, probe } = await memoryFixture();
  const task = Promise.withResolvers<undefined>();
  const stamp = "a".repeat(64);
  let imports = 0, opened = store;
  try {
    for (const restarted of [false, true]) {
      await pullWorkerMemory(opened, lane, {
        registration, lookup: async () => registration, probe, current: () => true, confirmIdleHead: async () => true,
        ownsStatus: () => opened === store, canIndex: () => true,
        connection: { request: async command => {
          expect(command.unchanged).toBe(restarted ? stamp : undefined);
          return { success: true, data: { after: 0, next: 0, stamp,
            records: restarted ? [] : [{ at: 1, id: "1".repeat(16), content: "Local build fixture." }] } };
        } },
        destination: () => ({ namespace: "bank", receiptNamespace: "project", importPage() {
          imports++;
          return { inserted: 1, skipped: 0, rejected: 0, lexical: 1, indexed: 0, disabled: 0,
            pending: 1, deferred: 0, confirmation: task.promise };
        } }),
      });
      expect(workerMemoryStatus(opened, lane.id)).toMatchObject({
        indexed: 0, pending: restarted ? 0 : 1, deferred: restarted ? 1 : 0,
      });
      if (!restarted) {
        opened.close();
        opened = new Store(join(f.stateDir, "coordination.sqlite"));
      }
    }
    expect(imports).toBe(1);
  } finally { task.resolve(undefined); opened.close(); }
});

test("replacing the native bank invalidates the scan but preserves forget receipts for that logical destination", async () => {
  const { lane, registration, store, probe } = await memoryFixture();
  const seenBefore: boolean[] = [];
  const put = "a".repeat(64);
  try {
    for (const namespace of ["old-inode", "new-inode"]) {
      await pullWorkerMemory(store, lane, {
        registration, lookup: async () => registration, current: () => true, confirmIdleHead: async () => true,
        ownsStatus: () => true, canIndex: () => true, probe,
        connection: { request: async command => {
          expect(command).toEqual({ type: "get_worker_memory", after: 0 });
          return { success: true, data: { after: 0, next: 0, stamp: "c".repeat(64),
            records: [{ at: 1, id: "a".repeat(16), content: "The manifest uses a four byte tag." }] } };
        } },
        destination: () => ({ namespace, receiptNamespace: "same-native-project", importPage(_records, _origin, receipts) {
          if (!receipts) throw new Error("Expected private HEAD coordination receipts");
          seenBefore.push(receipts.seen(put));
          receipts.mark([put]);
          return { inserted: 0, skipped: 0, rejected: 0, lexical: 0, indexed: 0, disabled: 0, pending: 0, deferred: 0 };
        } }),
      });
    }
    expect(seenBefore).toEqual([false, true]);
  } finally { store.close(); }
});

async function pair(f: Fixture, worker: {
  readonly id: string;
  readonly platform?: WorkerDescription["platform"];
  readonly capacity?: number;
  readonly repos?: WorkerDescription["repos"];
  readonly preferred?: boolean | "current";
  readonly defaultRoot?: string;
  readonly currentWorkspace?: true;
  readonly workspace?: { readonly revision: string; readonly workerCheckout: string };
  readonly live?: Partial<WorkerDescription> & { readonly occupancy?: readonly WorkerLaneRef[] };
  readonly refusal?: string;
}) {
  const destination = `worker@${worker.id}.example.invalid`;
  const description = {
    workerId: worker.id, platform: worker.platform ?? "linux", stateDir: `/worker/${worker.id}/state`,
    repos: worker.repos ? [...worker.repos] : [{ id: f.repoId, cwd: f.workerRepo, ...(worker.currentWorkspace && { currentWorkspace: true as const }) }],
    capacity: worker.capacity ?? 1, active: 0,
  };
  const defaultRoot = worker.defaultRoot ?? f.cwd;
  const add = { stateDir: f.stateDir, destination, ...(worker.preferred === true && { defaultRepositoryRoot: defaultRoot }),
    ...(worker.preferred === "current" && { defaultCurrentRepositoryRoot: defaultRoot }) };
  const current = async () => {
    if (!worker.workspace) throw new Error("Missing current workspace description for fixture enrollment");
    return { ...description, workspace: worker.workspace };
  };
  await addWorker(add, async () => description);
  await addWorker(add, async () => description, current);
  const reply = worker.refusal ? { ok: false, error: worker.refusal }
    : { ok: true, value: { ...description, ...worker.live, ...(worker.workspace && { workspace: worker.workspace }) } };
  await writeFile(join(f.replies, `${destination}.json`), `${JSON.stringify(reply)}\n`);
  return { destination, description };
}

async function place(f: Fixture, cwd: string, selector?: WorkerSelector, options: {
  readonly count?: number;
  readonly queued?: readonly (Partial<WorkerLaneRef> & { workerId: string; stateDir?: string })[];
} = {},
): Promise<unknown> {
  return runPlacement(f, `
    import { selectWorkerPlacement } from ${JSON.stringify(placementModule)};
    const { stateDir, cwd, selector, count = 1, queued = [] } = JSON.parse(process.env.PLACEMENT_ARGS);
    const admission = { queued: () => queued, reserve: assignment => queued.push(assignment) };
    try {
      const placements = await Promise.all(Array.from({ length: count }, () => selectWorkerPlacement({ stateDir }, cwd, selector, admission)));
      console.log(JSON.stringify({ value: count === 1 ? placements[0] : placements.map(p => p.workerId).sort() }));
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      console.log(JSON.stringify({ error: error.message }));
    }
  `, { cwd, selector, ...options });
}

async function runPlacement(f: Fixture, program: string, args: object): Promise<unknown> {
  // Isolate PATH in a child instead of modifying the test runner's environment.
  const child = Bun.spawn([process.execPath, "--no-env-file", "-e", program], {
    cwd: f.root,
    env: {
      PATH: f.bin, HOME: f.root, DESCRIBE_CALLS: f.calls, DESCRIBE_REPLIES: f.replies,
      PLACEMENT_ARGS: JSON.stringify({ stateDir: f.stateDir, ...args }),
    },
    stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 10_000, killSignal: "SIGKILL",
  });
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  if (code !== 0) throw new Error(stderr);
  return JSON.parse(stdout);
}

test("pairing a matching worker without a default does not opt ordinary lanes into remote execution", async () => {
  const f = await setup();
  await pair(f, { id: "worker-a" });

  expect(await place(f, f.cwd)).toEqual({ value: null });
  expect(existsSync(f.calls)).toBe(false);
});

test("a verified default pins the exact committed subdirectory without looking at ignored private files", async () => {
  const f = await setup();
  const { destination, description } = await pair(f, { id: "worker-a", preferred: true, currentWorkspace: true });
  git(f.cwd, "remote", "set-url", "origin", "https://user:fixture-only@github.com/example/project.git");
  await writeFile(join(f.cwd, "private.txt"), "ignored secret fixture");
  const revision = git(f.cwd, "rev-parse", "HEAD");

  expect(await place(f, f.cwd, { target: "local" })).toEqual({ value: null });
  expect(existsSync(f.calls)).toBe(false);
  expect(await place(f, join(f.cwd, "docs"))).toEqual({ value: {
    workerId: description.workerId, stateDir: description.stateDir, repoId: f.repoId, revision, subdir: "docs",
  } });
  expect(await readFile(f.calls, "utf8")).toBe(`${destination}\n`);
  expect(JSON.parse(await readFile(`${f.calls}.requests`, "utf8")).workspace)
    .toEqual({ repoId: f.repoId, revision, subdir: "docs" });
});

test("only the named approved worker can supply its current workspace, without receiving local changes or revision", async () => {
  const f = await setup();
  const workerWorkspace = { revision: "d".repeat(40), workerCheckout: "4:1/4:2/4:3" };
  const { destination, description } = await pair(f, { id: "worker-a", currentWorkspace: true, workspace: workerWorkspace });
  await pair(f, { id: "worker-b", preferred: true, workspace: workerWorkspace });
  const cwd = join(f.cwd, "docs");
  await writeFile(join(cwd, "note"), "uncommitted private value");
  await writeFile(join(cwd, "private.txt"), "untracked private value");
  const selection = { repoId: f.repoId, subdir: "docs" };

  expect(await place(f, cwd)).toEqual({ value: null });
  expect(await place(f, cwd, { currentWorkspace: selection })).toEqual({ error: expect.stringContaining("one exact paired worker") });
  expect(await place(f, cwd, { worker: "worker-b", currentWorkspace: selection })).toEqual({ error: expect.stringContaining("not approved") });
  expect(await place(f, f.cwd, { worker: "worker-a", currentWorkspace: selection })).toEqual({ error: expect.stringContaining("subdirectory") });
  expect(existsSync(f.calls)).toBe(false);

  expect(await place(f, cwd, { worker: "worker-a", currentWorkspace: selection })).toEqual({ value: {
    workerId: description.workerId, stateDir: description.stateDir, ...selection, ...workerWorkspace,
  } });
  expect(await readFile(f.calls, "utf8")).toBe(`${destination}\n`);
  expect(JSON.parse(await readFile(`${f.calls}.requests`, "utf8"))).toEqual({
    version: 1, op: "describe", workspace: { ...selection, current: true },
  });
});

test("an operator-approved current default uses only its original local checkout and never falls back", async () => {
  const f = await setup();
  const workerWorkspace = { revision: "d".repeat(40), workerCheckout: "4:1/4:2/4:3" };
  const nested = join(f.cwd, "docs");
  await writeFile(join(nested, "note"), "dirty counterpart, do not copy");
  const { destination, description } = await pair(f, { id: "worker-current", preferred: "current", currentWorkspace: true, workspace: workerWorkspace });
  const clone = join(f.root, "same-origin");
  git(f.root, "clone", "--quiet", "--local", "--no-hardlinks", f.cwd, clone);
  git(clone, "remote", "set-url", "origin", origin);
  const alias = join(f.root, "workspace-alias");
  await symlink(f.cwd, alias);

  expect(await place(f, join(clone, "docs"))).toEqual({ value: null });
  expect(await place(f, `${f.cwd}/../../same-origin/docs`)).toEqual({ value: null });
  expect(await place(f, nested, {})).toEqual({ value: null });
  expect(await place(f, nested, { target: "local" })).toEqual({ value: null });
  expect(await place(f, nested, { worker: description.workerId })).toEqual({ error: expect.stringContaining("clean Git checkout") });
  expect(existsSync(f.calls)).toBe(false);

  const docsAlias = join(f.root, "docs-alias");
  await symlink(join(alias, "docs"), docsAlias);
  for (const [path, subdir] of [[f.cwd, ""], [nested, "docs"], [join(alias, "docs"), "docs"], [docsAlias, "docs"]] as const) {
    expect(await place(f, path)).toEqual({ value: {
      workerId: description.workerId, stateDir: description.stateDir, repoId: f.repoId, subdir, ...workerWorkspace,
    } });
  }
  const requestPath = `${f.calls}.requests`;
  expect((await readFile(requestPath, "utf8")).trimEnd().split("\n").map(line => JSON.parse(line))).toEqual(
    ["", "docs", "docs", "docs"].map(subdir => ({ version: 1, op: "describe", workspace: { repoId: f.repoId, subdir, current: true } })),
  );
  await writeFile(join(f.replies, `${destination}.json`), JSON.stringify({ ok: false, error: "Not reachable" }) + "\n");
  expect(await place(f, nested)).toEqual({ error: expect.stringContaining("no lane was placed") });

  // Replacing the checkout at the approved path with a canonical clone of
  // the same origin cannot silently adopt it, even if the remote is restored.
  await rename(f.cwd, join(f.root, "original"));
  await rename(clone, f.cwd);
  await writeFile(join(f.replies, `${destination}.json`), JSON.stringify({ ok: true, value: { ...description, workspace: workerWorkspace } }) + "\n");
  const before = await readFile(requestPath, "utf8");
  expect(await place(f, nested)).toEqual({ error: expect.stringContaining("original local checkout") });
  expect(await readFile(requestPath, "utf8")).toBe(before);
});

test.each(["root", "ancestor", "ancestor before .."] as const)("replacing the enrolled current-default %s alias holds placement", async component => {
  const f = await setup();
  const alias = join(f.root, "selected");
  const rootAlias = component === "root";
  const dotParent = component === "ancestor before ..";
  const supplied = rootAlias ? alias : `${alias}/${dotParent ? "../" : ""}project`;
  const target = join(f.root, "other");
  const otherCheckout = rootAlias ? target : join(target, "project");
  await repo(otherCheckout, origin);
  const localParent = join(f.cwd, "..");
  const localLink = rootAlias ? f.cwd : dotParent ? join(localParent, "leaf") : localParent;
  const otherLink = dotParent ? join(target, "leaf") : target;
  if (dotParent) await Promise.all([mkdir(localLink), mkdir(otherLink)]);
  await symlink(localLink, alias);
  const workspace = { revision: "d".repeat(40), workerCheckout: "4:1/4:2/4:3" };
  const { description } = await pair(f, { id: "worker-current", preferred: "current", defaultRoot: supplied,
    currentWorkspace: true, workspace });
  const selected = { workerId: description.workerId, stateDir: description.stateDir, repoId: f.repoId, subdir: "docs", ...workspace };
  expect(await place(f, `${supplied}/docs`)).toEqual({ value: selected });

  const before = await readFile(f.calls, "utf8");
  await rm(alias);
  await symlink(otherLink, alias);
  for (const cwd of [`${supplied}/docs`, join(f.cwd, "docs")]) {
    expect(await place(f, cwd)).toEqual({ error: expect.stringContaining("original local checkout") });
  }
  expect(await place(f, `${supplied}/docs`, { target: "local" })).toEqual({ value: null });
  expect(await readFile(f.calls, "utf8")).toBe(before);
});

test.each(["within the same checkout", "to another named default"] as const)(
  "a symlink substituting a current-default subdirectory %s cannot change its placement", async destination => {
    const f = await setup();
    const workspace = { revision: "d".repeat(40), workerCheckout: "4:1/4:2/4:3" };
    await pair(f, { id: "worker-current", preferred: "current", currentWorkspace: true, workspace });
    const requested = join(f.root, "workspace-alias");
    const docs = join(f.cwd, "docs");
    const target = destination === "within the same checkout" ? join(f.cwd, "next") : join(f.root, "next", "docs");
    if (destination === "within the same checkout") await mkdir(target);
    else {
      const next = join(f.root, "next");
      await repo(next, origin);
      await pair(f, { id: "worker-other", preferred: "current", defaultRoot: next, currentWorkspace: true, workspace });
    }
    await symlink(docs, requested);
    await rename(docs, `${docs}-original`);
    await symlink(target, docs);

    expect(await place(f, requested)).toEqual({ error: expect.stringContaining("original local checkout") });
    expect(existsSync(f.calls)).toBe(false);
  },
);

test.each(["root", "subdir"] as const)("a differently cased current-default %s follows actual filesystem identity", async replaced => {
  const f = await setup();
  const workspace = { revision: "d".repeat(40), workerCheckout: "4:1/4:2/4:3" };
  await pair(f, { id: "worker-current", preferred: "current", currentWorkspace: true, workspace });
  const alternateRoot = join(f.root, "source", "PROJECT");
  const alternate = join(alternateRoot, "DOCS");

  if (!existsSync(alternate)) {
    // A case-sensitive volume can contain both trees, even with the same Git origin.
    await repo(alternateRoot, origin);
    await rename(join(alternateRoot, "docs"), alternate);
    expect(await place(f, alternate)).toEqual({ value: null });
    expect(existsSync(f.calls)).toBe(false);
    return;
  }

  const destination = join(f.root, "different-default");
  const sibling = join(f.cwd, "next");
  if (replaced === "root") {
    await repo(destination, origin);
    await pair(f, { id: "worker-other", preferred: "current", defaultRoot: destination, currentWorkspace: true, workspace });
  } else {
    await mkdir(sibling);
  }
  const direct = join(f.root, "SOURCE", "PROJECT", "DOCS");
  const alias = join(f.root, "spelled-alias");
  await symlink(alternate, alias);
  for (const path of [direct, alias, join(f.cwd, "DOCS")]) {
    expect(await place(f, path)).toEqual({ value: {
      workerId: "worker-current", stateDir: "/worker/worker-current/state", repoId: f.repoId, subdir: "docs", ...workspace,
    } });
  }
  const before = await readFile(f.calls, "utf8");
  const original = replaced === "root" ? f.cwd : join(f.cwd, "docs");
  await rename(original, `${original}-original`);
  await symlink(replaced === "root" ? destination : sibling, original);

  for (const path of [direct, alias, join(f.cwd, "DOCS")]) {
    expect(await place(f, path)).toEqual({ error: expect.stringContaining("original local checkout") });
  }
  expect(await place(f, alias, { target: "local" })).toEqual({ value: null });
  expect(await readFile(f.calls, "utf8")).toBe(before);
});

test.each([false, true])("a same-origin, same-revision second checkout needs explicit remote placement (%s)", async explicit => {
  const f = await setup();
  const { destination, description } = await pair(f, { id: "worker-a", preferred: true });
  const otherCheckout = join(f.root, "other");
  git(f.root, "clone", "--quiet", "--local", "--no-hardlinks", f.cwd, otherCheckout);
  git(otherCheckout, "remote", "set-url", "origin", origin);
  const revision = git(f.cwd, "rev-parse", "HEAD");

  const result = await place(f, otherCheckout, explicit ? { target: "remote" } : undefined);

  if (explicit) {
    expect(result).toEqual({ value: {
      workerId: description.workerId, stateDir: description.stateDir, repoId: f.repoId, revision, subdir: "",
    } });
    expect(await readFile(f.calls, "utf8")).toBe(`${destination}\n`);
  } else {
    expect(result).toEqual({ value: null });
    expect(existsSync(f.calls)).toBe(false);
  }
});

test("a legacy boolean default remains non-disclosing after ordinary registration refresh", async () => {
  const f = await setup();
  const { destination, description } = await pair(f, { id: "worker-a" });
  await writeFile(join(f.stateDir, "workers", "verified.json"),
    JSON.stringify(listWorkers(f.stateDir).map(worker => ({ ...worker, default: true }))));
  await addWorker({ destination, stateDir: f.stateDir }, async () => description);

  expect(await place(f, f.cwd)).toEqual({ value: null });
  expect(existsSync(f.calls)).toBe(false);
});

test.each([true, false])("the bound checkout's new revision needs a fresh scoped worker receipt (ready: %s)", async ready => {
  const f = await setup();
  const { description } = await pair(f, { id: "worker-a", preferred: true,
    refusal: ready ? undefined : "Checkout is not at the requested revision" });
  git(f.cwd, "commit", "--quiet", "--allow-empty", "-m", "New revision");
  const revision = git(f.cwd, "rev-parse", "HEAD");

  expect(await place(f, f.cwd)).toEqual({ value: ready ? {
    workerId: description.workerId, stateDir: description.stateDir, repoId: f.repoId, revision, subdir: "",
  } : null });
  expect(JSON.parse(await readFile(`${f.calls}.requests`, "utf8")).workspace)
    .toEqual({ repoId: f.repoId, revision, subdir: "" });
});

test("a direct worker reached by an ssh alias is placed like an enrolled one, only on explicit request", async () => {
  const f = await setup();
  const description = { workerId: "worker-direct", platform: "linux" as const, stateDir: "/home/dev/.omp-sa-worker/direct",
    repos: [{ id: f.repoId, cwd: f.workerRepo }], capacity: 2, active: 0, transport: "direct" as const };
  const expanded = { ...description, repos: [{ id: f.repoId, cwd: f.workerRepo, currentWorkspace: true as const }] };
  await expect(addDirectWorker({ stateDir: f.stateDir, destination: "omarchy" }, async () => expanded))
    .rejects.toThrow("Invalid worker description");
  expect(listWorkers(f.stateDir)).toEqual([]);
  await addDirectWorker({ stateDir: f.stateDir, destination: "omarchy" }, async endpoint => {
    expect(endpoint).toEqual({ destination: "omarchy", transport: "direct", remoteCommand: "omp-sa" });
    return description;
  });
  expect(listWorkers(f.stateDir)).toEqual([{ destination: "omarchy", transport: "direct", remoteCommand: "omp-sa", description }]);
  await writeFile(join(f.replies, "omarchy.json"), `${JSON.stringify({ ok: true, value: description })}\n`);

  expect(await place(f, f.cwd)).toEqual({ value: null });
  expect(await place(f, f.root, { worker: description.workerId, workerDirectory: "~/notes" }))
    .toEqual({ error: expect.stringContaining("not approved for ordinary SSH directory placement") });
  expect(existsSync(f.calls)).toBe(false);
  const revision = git(f.cwd, "rev-parse", "HEAD");
  expect(await place(f, join(f.cwd, "docs"), { worker: "worker-direct" })).toEqual({ value: {
    workerId: "worker-direct", stateDir: description.stateDir, repoId: f.repoId, revision, subdir: "docs" } });
  expect(await readFile(f.calls, "utf8")).toBe("omarchy\n");
  const healthy = await pair(f, { id: "worker-z" });
  const { transport: _transport, ...restrictedReply } = description;
  await writeFile(join(f.replies, "omarchy.json"), `${JSON.stringify({ ok: true, value: restrictedReply })}\n`);
  expect(await place(f, f.cwd, { target: "remote" })).toMatchObject({ value: { workerId: healthy.description.workerId } });
  // A restricted enrollment never silently becomes a direct one at the same destination, or the reverse.
  await expect(addWorker({ stateDir: f.stateDir, destination: "dev@omarchy" }, async () => description)).resolves.toMatchObject({ status: "pending" });
  await expect(addDirectWorker({ stateDir: f.stateDir, destination: "-oProxyCommand=x" }, async () => description)).rejects.toThrow("destination");
  await expect(addDirectWorker({ stateDir: f.stateDir, destination: "omarchy", remoteCommand: "omp-sa\nrm" }, async () => description))
    .rejects.toThrow("remote omp-sa command");
});

test("worker-path admission pins only the named verified worker's scoped directory even when full", async () => {
  const f = await setup();
  const description = { workerId: "worker-direct", platform: "linux" as const, stateDir: "/worker/state",
    capacity: 1, active: 0, transport: "direct" as const, pathPlacement: true as const, repos: [] };
  const directory = { requested: "~/work notes", cwd: "/home/dev/work notes", identity: "4:62" };
  await addDirectWorker({ stateDir: f.stateDir, destination: "omarchy" }, async () => description);
  await pair(f, { id: "worker-other", preferred: true });
  const reply = async (proof: object) => writeFile(join(f.replies, "omarchy.json"),
    `${JSON.stringify({ ok: true, value: { ...description, active: 1, ...proof } })}\n`);
  const placeDirectory = (selector: WorkerSelector = {}) => place(f, f.root, { workerDirectory: directory.requested, ...selector });

  expect(await placeDirectory()).toEqual({ error: expect.stringContaining("exact paired worker ID") });
  expect(existsSync(f.calls)).toBe(false);
  for (const proof of [{}, { directory: { ...directory, requested: directory.cwd } },
    { directory: { ...directory, cwd: "/home/dev/../work notes" } }, { directory, stateDir: "/other/state" }]) {
    await reply(proof);
    expect(await placeDirectory({ worker: description.workerId })).toEqual({ error: expect.stringContaining("no lane was placed") });
  }
  await reply({ directory });
  expect(await placeDirectory({ worker: description.workerId })).toEqual({
    value: { workerId: description.workerId, stateDir: description.stateDir, directory },
  });
  expect(new Set((await readFile(f.calls, "utf8")).trimEnd().split("\n"))).toEqual(new Set(["omarchy"]));
});

test("a directory lane waits unless the scoped describe proves the durable spelling, path and identity", async () => {
  const f = await setup();
  const description = { workerId: "worker-direct", platform: "linux" as const, stateDir: "/worker/state",
    capacity: 1, active: 0, transport: "direct" as const, pathPlacement: true as const, repos: [] };
  const directory = { requested: "~/notes", cwd: "/home/dev/notes", identity: "4:62" };
  await addDirectWorker({ stateDir: f.stateDir, destination: "omarchy" }, async () => description);
  for (const [proof, expected] of [
    [{ directory }, true],
    [{ directory, active: 1 }, false],
    [{ directory: { ...directory, identity: "4:63" } }, false],
    [{ directory: { ...directory, cwd: "/home/dev/moved" } }, false],
    [{ directory: { ...directory, requested: directory.cwd } }, false],
    [{}, false],
  ] as const) {
    await writeFile(join(f.replies, "omarchy.json"), `${JSON.stringify({ ok: true, value: { ...description, ...proof } })}\n`);
    expect(await runPlacement(f, `
      import { workerPlacementReady } from ${JSON.stringify(placementModule)};
      import { listWorkers } from ${JSON.stringify(registrationModule)};
      const { stateDir, directory } = JSON.parse(process.env.PLACEMENT_ARGS);
      const [registration] = listWorkers(stateDir);
      console.log(JSON.stringify(await workerPlacementReady(registration, { directory })));
    `, { directory })).toBe(expected);
  }
});

test.each([true, false])("Git placement accounts for directory opens when the worker can only report a count (pending: %s)", async pending => {
  const f = await setup();
  const description = { workerId: "worker-a", platform: "linux" as const, stateDir: "/worker/state",
    capacity: 2, active: 0, transport: "direct" as const, pathPlacement: true as const,
    repos: [{ id: f.repoId, cwd: f.workerRepo }] };
  const directory = { requested: "~/notes", cwd: "/home/dev/notes", identity: "4:62" };
  const ref = { laneId: "lane-directory", generation: 2, directory };
  await addDirectWorker({ stateDir: f.stateDir, destination: "omarchy" }, async () => description);
  await pair(f, { id: "worker-z" });
  await writeFile(join(f.replies, "omarchy.json"), `${JSON.stringify({ ok: true, value: { ...description, active: 1 } })}\n`);
  expect(await place(f, f.cwd, { target: "remote" }, {
    queued: pending ? [{ workerId: description.workerId, stateDir: description.stateDir, ...ref }] : [],
  })).toMatchObject({ value: { workerId: pending ? "worker-z" : "worker-a" } });
});

test("platform selection deterministically skips stale, full, and changed worker inventory", async () => {
  const f = await setup();
  const high = await pair(f, { id: "worker-e" });
  const selected = await pair(f, { id: "worker-d" });
  const moved = await pair(f, { id: "worker-c", live: { repos: [{ id: f.repoId, cwd: "/moved/project" }] } });
  const full = await pair(f, { id: "worker-b", live: { active: 1 } });
  const stale = await pair(f, { id: "worker-aa", refusal: "Checkout is not at the requested revision" });
  await pair(f, { id: "worker-a", platform: "darwin" });
  const revision = git(f.cwd, "rev-parse", "HEAD");

  expect(await place(f, f.cwd, { platform: "linux" })).toEqual({ value: {
    workerId: "worker-d", stateDir: selected.description.stateDir, repoId: f.repoId, revision, subdir: "",
  } });
  expect((await readFile(f.calls, "utf8")).trimEnd().split("\n").sort()).toEqual([
    stale.destination, full.destination, moved.destination, selected.destination, high.destination,
  ]);
});

test("an exact unavailable worker remains pinned instead of substituting another connected worker", async () => {
  const f = await setup();
  await pair(f, { id: "worker-a" });
  const { destination, description } = await pair(f, { id: "worker-b", live: { active: 1 } });
  const revision = git(f.cwd, "rev-parse", "HEAD");

  expect(await place(f, f.cwd, { worker: "worker-b" })).toEqual({
    value: { workerId: "worker-b", stateDir: description.stateDir, repoId: f.repoId, revision, subdir: "" },
  });
  expect(await readFile(f.calls, "utf8")).toBe(`${destination}\n`);
});

test("concurrent remote admissions reserve distinct one-slot workers before either starts", async () => {
  const f = await setup();
  await pair(f, { id: "worker-a" });
  await pair(f, { id: "worker-b" });
  expect(await place(f, f.cwd, { target: "remote" }, { count: 2 })).toEqual({ value: ["worker-a", "worker-b"] });
});

test.each(["same checkout queued", "capacity reserved by another repo"] as const)("multi-slot placement skips a worker with %s", async reason => {
  const f = await setup();
  const otherRepoId = "c".repeat(64);
  const repos = [{ id: f.repoId, cwd: f.workerRepo }, { id: otherRepoId, cwd: join(f.root, "worker", "other") },
    { id: "d".repeat(64), cwd: join(f.root, "worker", "third") }];
  const sameCheckout = reason === "same checkout queued";
  const a = await pair(f, { id: "worker-a", capacity: 2, repos, live: { active: sameCheckout ? 0 : 1 } });
  const b = await pair(f, { id: "worker-b", capacity: 2, repos });
  const queued = [
    { workerId: a.description.workerId, repoId: sameCheckout ? f.repoId : otherRepoId },
    { workerId: b.description.workerId, repoId: otherRepoId },
  ];

  expect(await place(f, f.cwd, { target: "remote" }, { queued })).toEqual({ value: {
    workerId: b.description.workerId, stateDir: b.description.stateDir, repoId: f.repoId, revision: git(f.cwd, "rev-parse", "HEAD"), subdir: "",
  } });
});

test.each(["exact occupancy", "another generation", "another lane", "another checkout", "legacy count", "incomplete snapshot", "same checkout queued"] as const)(
  "scoped capacity accounts for a pending open with %s", async observation => {
    const f = await setup();
    const otherRepoId = "c".repeat(64);
    const revision = git(f.cwd, "rev-parse", "HEAD");
    const opening: WorkerLaneRef = {
      laneId: "lane-already-opening", generation: 2, repoId: observation === "same checkout queued" ? f.repoId : otherRepoId,
      revision, subdir: "",
    };
    const occupancy = observation === "legacy count" ? undefined : [{
      ...opening,
      ...(observation === "another generation" && { generation: 1 }),
      ...(observation === "another lane" && { laneId: "lane-different" }),
      ...(observation === "another checkout" && { repoId: f.repoId }),
    }];
    const active = observation === "incomplete snapshot" ? 2 : 1;
    const { description } = await pair(f, { id: "worker-a", capacity: active + 1, preferred: true, live: { active, occupancy },
      repos: [{ id: f.repoId, cwd: f.workerRepo }, { id: otherRepoId, cwd: join(f.root, "worker", "other") }] });
    const { workerId, stateDir } = description;

    expect(await place(f, f.cwd, undefined, { queued: [{ workerId, stateDir, ...opening }] })).toEqual({
      value: observation === "exact occupancy" ? { workerId, stateDir, repoId: f.repoId, revision, subdir: "" } : null,
    });
  },
);

test("remote placement refuses identical repository basenames under different owners before SSH", async () => {
  const f = await setup();
  await pair(f, { id: "worker-a", preferred: true });
  git(f.cwd, "remote", "set-url", "origin", "https://github.com/another-owner/project.git");

  expect(await place(f, f.cwd, { target: "remote" })).toEqual({
    error: expect.stringContaining("this repository identity"),
  });
  expect(existsSync(f.calls)).toBe(false);
});

test("a local-only clone without a verifiable network origin stays local despite a paired default", async () => {
  const f = await setup();
  await pair(f, { id: "worker-a", preferred: true });
  git(f.cwd, "remote", "set-url", "origin", f.workerRepo);

  expect(await place(f, f.cwd)).toEqual({ value: null });
  expect(existsSync(f.calls)).toBe(false);
});

test("the default does not disclose when Git rewrites the pinned checkout's origin to another repository", async () => {
  const f = await setup();
  await pair(f, { id: "worker-a", preferred: true });
  git(f.cwd, "config", "--local", "url.https://github.com/other/project.git.insteadOf", origin);

  expect(await place(f, f.cwd)).toEqual({ value: null });
  expect(existsSync(f.calls)).toBe(false);
});

test.each(["tracked", "staged", "untracked", "assume-unchanged", "skip-worktree"] as const)(
  "required remote placement refuses %s source changes", async kind => {
  const f = await setup();
  await pair(f, { id: "worker-a" });
  const file = kind === "untracked" ? "untracked.txt" : "docs/note";
  if (kind === "assume-unchanged" || kind === "skip-worktree") git(f.cwd, "update-index", `--${kind}`, file);
  await writeFile(join(f.cwd, file), "uncommitted contents\n");
  if (kind === "staged") git(f.cwd, "add", file);

  expect(await place(f, f.cwd, { target: "remote" })).toEqual({
    error: expect.stringContaining("clean Git checkout"),
  });
  expect(existsSync(f.calls)).toBe(false);
});

test.each(["clean", "process"])("read-only preflight accepts identical tracked bytes without invoking a configured %s converter", async filter => {
  const f = await setup();
  const { description } = await pair(f, { id: "worker-a" });
  await writeFile(join(f.cwd, ".gitattributes"), "docs/note filter=fixture\n");
  git(f.cwd, "add", ".gitattributes");
  git(f.cwd, "commit", "--quiet", "-m", "Declare converter attribute");
  git(f.cwd, "config", "--local", `filter.fixture.${filter}`, "/usr/bin/false");
  git(f.cwd, "config", "--local", "filter.fixture.required", "true");
  // Force a normal Git refresh to re-read the file instead of trusting its stat cache.
  const old = new Date("2020-01-01T00:00:00Z");
  await utimes(join(f.cwd, "docs", "note"), old, old);
  const revision = git(f.cwd, "rev-parse", "HEAD");

  expect(await place(f, f.cwd, { target: "remote" })).toEqual({ value: {
    workerId: description.workerId, stateDir: description.stateDir, repoId: f.repoId, revision, subdir: "",
  } });
});

test.serial.each(["hashing", "stdout"] as const)("Git inventory deadline distinguishes file hashing from a producer stall (%s)", async phase => {
  const f = await setup();
  const workspace = { root: f.cwd, repoId: f.repoId, revision: git(f.cwd, "rev-parse", "HEAD"), subdir: "" };
  const spawned = Promise.withResolvers<void>();
  let producer: Bun.Subprocess<"pipe", "pipe", "ignore"> | undefined;
  const spawnProcess = Bun.spawn;
  const spawn = spyOn(Bun, "spawn").mockImplementation(new Proxy(spawnProcess, {
    apply(target, receiver, args: readonly unknown[]) {
      const [command, options] = args;
      if (!Array.isArray(command) || !command.includes("ls-tree") || !options || typeof options !== "object")
        return Reflect.apply(target, receiver, args);
      // Run real Git for inventory bytes, but keep the producing command alive
      // until hashing starts, or leave it waiting before it emits any output.
      const script = phase === "hashing" ? '"$@" || exit "$?"; IFS= read -r gate; exit 0' : "IFS= read -r gate";
      const child = target(["/bin/sh", "-c", script, "inventory-fixture", ...command], {
        ...options, timeout: undefined, stdin: "pipe", stdout: "pipe", stderr: "ignore",
      });
      producer = child;
      // Model a native spawn-time deadline on the same clock as read deadlines.
      if ("timeout" in options && typeof options.timeout === "number" && options.timeout > 0)
        setTimeout(() => child.kill("SIGKILL"), options.timeout);
      spawned.resolve();
      return child;
    },
  }));
  const open = fs.open;
  const hashing = spyOn(fs, "open").mockImplementation((...args) => {
    if (phase === "hashing" && args[0] === join(f.cwd, ".gitignore")) {
      if (!producer) throw new Error("Tree producer did not enter the fixture");
      jest.advanceTimersByTime(10_001);
      producer.stdin.end();
    }
    return open(...args);
  });

  try {
    const watchdog = new Promise<never>((_, reject) => {
      AbortSignal.timeout(4_000).addEventListener("abort", () => reject(new Error("Git inventory did not settle")), { once: true });
    });
    jest.useFakeTimers();
    const inspected = Promise.race([workerRepositoryHead(f.cwd), watchdog]);
    if (phase === "stdout") {
      await Promise.race([spawned.promise, inspected.then(() => { throw new Error("Tree producer did not enter the fixture"); })]);
      jest.advanceTimersByTime(10_001);
    }
    expect(await inspected).toEqual(phase === "hashing" ? workspace : null);
  } finally {
    jest.useRealTimers();
    spawn.mockRestore();
    hashing.mockRestore();
    if (producer?.exitCode === null && producer.signalCode === null) producer.kill("SIGKILL");
    await producer?.exited;
  }
});

test("a checkout with a separate Git directory is refused before contacting the worker", async () => {
  const f = await setup();
  await pair(f, { id: "worker-a" });
  git(f.cwd, "init", "--quiet", `--separate-git-dir=${join(f.root, "redirected-metadata")}`);

  expect(await place(f, f.cwd, { target: "remote" })).toEqual({
    error: expect.stringContaining("clean Git checkout"),
  });
  expect(existsSync(f.calls)).toBe(false);
});
