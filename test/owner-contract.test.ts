import { test } from "bun:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, watch } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { requireHostOwner } from "../src/omp/host-owner-path";
import { HostChannel, type Frame } from "../src/omp/host-protocol";
import { fixtureManagedUlw, within } from "./fixtures/native-subprocess";

const nativeTest = process.env.OMP_SUPERAGENT_NATIVE_TEST === "1" ? test : test.skip;
const sessionId = "4c73d767-0a25-4c61-9341-f89bb272e76e";

async function checkOwner(mode: "clean" | "child-nonzero") {
  const executable = await requireHostOwner();
  const root = await mkdtemp(join(await realpath(tmpdir()), "ora-"));
  const home = join(root, "home");
  const agent = join(root, "agent");
  const socketPath = join(root, "h.sock");
  const sessionFile = join(root, "session.jsonl");
  const manifest = join(root, "owner.json");
  const stock = join(root, "stock");
  const configPath = join(root, "config.json");
  const activation = join(root, "activation");
  const header = { type: "session", version: 3, id: sessionId, timestamp: "2024-01-01T00:00:00.000Z", cwd: root };
  const managedUlwPath = fixtureManagedUlw;
  const env = {
    PATH: "/usr/bin:/bin", HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: agent, TMPDIR: root,
    FIXTURE_ROOT: root, FIXTURE_SESSION: sessionFile, FIXTURE_MODE: mode, OMP_SUPERAGENT_MANAGED_ULW_PATH: managedUlwPath,
    OMP_SUPERAGENT_BUN: process.execPath, FIXTURE_STOCK_PEER: join(import.meta.dir, "fixtures/native-owner-contract-peer.ts"),
  };
  const privateFile = { mode: 0o600, flag: "wx" };
  const peers = new Set<HostChannel>();
  let owner: Bun.Subprocess<"ignore", "pipe", "pipe"> | undefined;

  async function attach(label: string) {
    const socket = createConnection(socketPath);
    const peer = new HostChannel(socket, socket, true);
    peers.add(peer);
    let ready: unknown;
    peer.on("frame", frame => { if (frame.type === "ready") ready = frame; });
    await peer.ready.promise;
    assert.deepEqual(ready, {
      type: "ready", protocolVersion: 1, supportedProtocolVersions: [1, 2],
      maxFrameBytes: 1_048_576, maxReassembledFrameBytes: 67_108_864,
    });
    let sequence = 0;
    async function call(command: string, fields: Frame, expected: Frame) {
      const id = `${label}:${command}:${++sequence}`;
      assert.deepEqual(await peer.request({ type: command, ...fields }, id, 5_000),
        { type: "response", id, command, success: true, ...expected });
    }
    async function negotiate() {
      await call("negotiate_protocol", { protocolVersion: 2 }, { data: { protocolVersion: 2 } });
      peer.encoder.setProtocolVersion(2);
    }
    return { peer, call, negotiate };
  }

  try {
    await mkdir(home, { mode: 0o700 });
    await mkdir(agent, { mode: 0o700 });
    await Promise.all([
      writeFile(stock, "#!/bin/sh\nexec \"$OMP_SUPERAGENT_BUN\" --no-env-file --no-install \"$FIXTURE_STOCK_PEER\" \"$@\"\n", { ...privateFile, mode: 0o700 }),
      writeFile(configPath, "{}\n", privateFile),
      writeFile(sessionFile, `${JSON.stringify(header)}\n`, privateFile),
      writeFile(manifest, JSON.stringify({
        options: { cwd: root, sessionFile, socketPath, command: [stock], logPath: join(root, "owner.log"), subagentConcurrency: 1, managedUlwPath },
        args: ["--mode", "rpc-ui", "--session", sessionFile, "--cwd", root, "--config", configPath, "--no-tools"],
        nativeSocket: join(root, "n.sock"), configPath,
        helperPath: join(import.meta.dir, "../src/host-sdk-helper.ts"), toolsExplicitlySelected: false, noTools: true,
      }), privateFile),
    ]);
    const appeared = Promise.withResolvers<void>();
    const watcher = watch(root, () => { if (existsSync(activation)) appeared.resolve(); });
    let stderr: Promise<string>;
    let stdout: Promise<string>;
    try {
      owner = Bun.spawn([executable, manifest], { cwd: root, env, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 25_000 });
      stderr = owner.stderr.text();
      stdout = owner.stdout.text();
      await within(Promise.race([appeared.promise, owner.exited.then(async code => {
        throw new Error(`owner exited before activation: ${code}\n${await stderr}`);
      })]), 12_000, "fixture activation timed out");
    } finally { watcher.close(); }
    const { nativePid, instanceKey } = JSON.parse(await readFile(activation, "utf8"));
    const ownerPid = owner.pid;
    assert.ok(typeof nativePid === "number" && Number.isSafeInteger(nativePid) && nativePid > 1 && nativePid !== ownerPid);
    assert.equal(typeof instanceKey, "string");
    assert.match(instanceKey, /^[0-9a-f-]{36}$/);
    const nativeJournal = await readFile(sessionFile, "utf8");
    const nativeActivation = JSON.parse(nativeJournal.trim().split("\n").at(-1)!);
    assert.equal(nativeActivation.customType, "session_activation");
    const nativeActivationId: string = nativeActivation.id;
    const state = (busy: boolean) => ({ data: {
      hostPid: nativePid, adapterOwnerPid: ownerPid, instanceKey, sessionFile, sessionId, nativeActivationId, loadedSuperkitPath: managedUlwPath,
      adapterProtocol: "owned-stock-stdio-v1", admitted: false, fixtureAskDialog: true, fixtureNativeProtocol: 2,
      generation: 1, goal: null, hasOwnedRunningWork: false, hasPendingAsyncWork: false,
      isCompacting: false, isSettled: !busy, isStreaming: busy,
      modelSettings: { modelRoles: {}, defaultThinkingLevel: "high" }, mutationHeld: false, pendingUiRequests: [],
      postPromptWork: false, queuedMessageCount: 0, settingsScope: "session",
    } });
    const first = await attach("first");
    await first.call("negotiate_protocol", { protocolVersion: 91 }, { success: false, error: "Unsupported adapter protocol" });
    await first.negotiate();
    await first.call("get_state", {}, state(false));
    const socketBefore = await lstat(socketPath);
    assert.equal(socketBefore.mode & 0o777, 0o600);
    await first.call("fixture_set_busy", { busy: true }, { data: { busy: true } });
    await first.call("get_state", {}, state(true));
    await first.call("shutdown_host", {}, { success: false, code: "session_busy", error: "Host is busy (session_busy)" });
    first.peer.destroy();
    await first.peer.exited;
    peers.delete(first.peer);

    const second = await attach("second");
    await second.negotiate();
    await second.call("get_state", {}, state(true));
    const socketAfter = await lstat(socketPath);
    assert.equal(socketBefore.ino, socketAfter.ino, "reattached endpoint must be the same inode");
    assert.equal(socketAfter.mode & 0o777, 0o600);
    await second.call("fixture_set_busy", { busy: false }, { data: { busy: false } });
    await second.call("get_state", {}, state(false));
    await second.call("get_host_admission", {}, { data: { fenced: false, generation: 0, pendingGoalResumes: [] } });
    const arrived = Promise.withResolvers<Frame>();
    second.peer.on("frame", frame => { if (frame.type === "fixture_large") arrived.resolve(frame); });
    const [, frame] = await Promise.all([second.call("get_fixture_large", {}, { data: { emitted: true } }),
      within(arrived.promise, 5_000, "v2 event did not arrive")]);
    const { unicode, ...envelope } = frame;
    assert.deepEqual(envelope, { type: "fixture_large" });
    assert.ok(typeof unicode === "string");
    assert.equal(Buffer.byteLength(unicode), 1_305_000);
    assert.equal(createHash("sha256").update(unicode).digest("hex"), "36d8ed470dbaa300724d1f3fabd9884becfbb68f50df6f99869dfd36ca55c844");

    await second.call("shutdown_host", {}, { data: { shutdown: true, sessionId, sessionFile,
      journalCheckpoint: { activationId: nativeActivationId, leafId: nativeActivationId } } });
    const exitCode = await within(owner.exited, 5_000, "owner did not exit after shutdown");
    assert.equal(exitCode, mode === "clean" ? 0 : 1);
    assert.equal(owner.signalCode, null);
    await second.peer.exited;
    assert.equal(await stderr, "");
    assert.equal(await stdout, "");
    assert.deepEqual(JSON.parse(await readFile(`${socketPath}.exit.json`, "utf8")), {
      code: mode === "clean" ? 0 : 23, signal: null, persisted: true, observationsFlushed: true,
      pid: nativePid, ownerPid, sessionId, sessionFile,
    });
    assert.equal(await readFile(sessionFile, "utf8"), nativeJournal);
  } finally {
    for (const peer of peers) peer.destroy();
    if (owner) {
      if (owner.exitCode === null && owner.signalCode === null) owner.kill("SIGKILL");
      await owner.exited;
    }
    await rm(root, { recursive: true, force: true });
  }
}

for (const mode of ["clean", "child-nonzero"] as const)
  nativeTest(`native owner preserves the reattached SDK session and publishes the exact ${mode} exit`, () => checkOwner(mode), 30_000);
