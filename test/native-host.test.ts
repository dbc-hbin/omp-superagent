import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { startHost, HostConnection, type HostFrame } from "../src/omp/host";
import { nativeDisabledProviders } from "./fixtures/native-extension";
import { fixtureTeardown, stopHostFixtures, waitForFixtureProcessExit } from "./fixtures/host-fixture-processes";
import { nativeTestSuperkitPackage } from "./fixtures/native-command";
import { offlineMnemopi } from "./fixtures/native-memory";
import { fixtureManagedSuperkit, nativeRuntimeFixture, waitForNativeCondition, within, writeNativeSettings } from "./fixtures/native-subprocess";

const nativeTest = process.env.OMP_SUPERAGENT_NATIVE_TEST === "1" ? test : test.skip;

function observe(connection: HostConnection, matches: (frame: HostFrame) => boolean) {
  const deferred = Promise.withResolvers<HostFrame>();
  const cancel = connection.onFrame(frame => { if (matches(frame)) deferred.resolve(frame); });
  const promise = within(deferred.promise, 10_000, "native RPC observation");
  void promise.catch(() => {});
  return { promise, cancel };
}
function notification(frame: HostFrame) {
  if (frame.type === "extension_ui_request" && frame.method === "notify" && typeof frame.message === "string") {
    try {
      const data = JSON.parse(frame.message);
      if (data?.fixture === "omp-superagent-native-test") return data;
    } catch {}
  }
}

nativeTest("native approval reconnects once and resident SDK inventory stays fresh and bounded", async () => {
  const { command, root, env, agentDir } = await nativeRuntimeFixture("osn-");
  const cwd = path.join(root, "workspace");
  await fs.mkdir(cwd, { mode: 0o700 });
  const daemonDir = path.join(root, "project-daemon");
  await writeNativeSettings(agentDir, JSON.stringify({ ...offlineMnemopi, disabledProviders: nativeDisabledProviders }));
  const socketPath = path.join(root, "run", "host.sock"), sessionFile = path.join(root, "sessions/main/session.jsonl");
  const connections: HostConnection[] = [];
  const { processStartTime } = await import("@oh-my-pi/pi-coding-agent/daemon/children");
  let daemon: { pid: number; start: number } | undefined;
  const signalDaemon = (signal: NodeJS.Signals) => {
    if (daemon && processStartTime(daemon.pid) === daemon.start) process.kill(daemon.pid, signal);
  };
  let succeeded = false;
  const cleanup = fixtureTeardown(root, async () => {
    signalDaemon("SIGCONT");
    try {
      for (const connection of connections) await connection.close();
      await stopHostFixtures(root, path.join(root, "run"));
    } finally {
      signalDaemon("SIGTERM");
      if (daemon) await waitForFixtureProcessExit([daemon.pid]);
    }
  });
  try {
    const child = await startHost({ command, socketPath, sessionFile, cwd,
      extensionPath: path.join(import.meta.dir, "fixtures/native-extension.ts"), logPath: path.join(root, "native.log"),
      env: { ...env, OMP_DAEMON_DIR: daemonDir, OMP_TEST_HOST_FIXTURE_ROOT: root, OMP_SUPERAGENT_ROLE: "lane" },
      managedSuperkitPath: nativeTestSuperkitPackage() ?? fixtureManagedSuperkit,
      model: "socket-host-smoke/local", subagentConcurrency: 1 });
    const first = await HostConnection.connect(socketPath);
    connections.push(first);
    const initial = await first.client.getState();
    expect(initial).toMatchObject({ hostPid: child.pid, sessionFile, isSettled: true, journalCursorVersion: 1 });
    expect(initial.nativeActivationId).toEqual(expect.any(String));
    const approval = observe(first, frame => frame.type === "extension_ui_request" && frame.method === "confirm");
    let dialog: HostFrame;
    try {
      expect(await first.request({ type: "prompt", message: "/fixture-ask original-token" }, "original-request"))
        .toMatchObject({ success: true });
      dialog = await approval.promise;
    } finally { approval.cancel(); }
    expect(await first.request({ type: "shutdown_host" })).toMatchObject({ success: false, code: "session_busy" });
    await first.close();
    const second = await HostConnection.connect(socketPath);
    connections.push(second);
    expect(await second.client.getState()).toMatchObject({ hostPid: child.pid, sessionId: initial.sessionId,
      nativeActivationId: initial.nativeActivationId,
      pendingUiRequests: [expect.objectContaining({ id: dialog.id, message: "original-token" })] });
    const answer = observe(second, frame => notification(frame)?.phase === "answer");
    try {
      second.uiResponse(String(dialog.id), { confirmed: true });
      expect(notification(await answer.promise)).toMatchObject({ token: "original-token", confirmed: true, sessionId: initial.sessionId });
    } finally { answer.cancel(); }
    second.uiResponse(String(dialog.id), { confirmed: false });
    const checkpoint = observe(second, frame => notification(frame)?.token === "after-answer");
    const completion = observe(second, frame => frame.type === "prompt_result" && frame.id === "checkpoint");
    try {
      expect(await second.request({ type: "prompt", message: "/fixture-state after-answer" }, "checkpoint")).toMatchObject({ success: true });
      const observed = notification(await checkpoint.promise);
      expect(observed).toMatchObject({
        agentStarts: 0, networkAttempts: 0, answers: [expect.objectContaining({ token: "original-token", confirmed: true })],
      });
      expect(observed.daemon.directory).toBe(daemonDir);
      expect(Number.isSafeInteger(observed.daemon.pid)).toBe(true);
      expect(observed.daemon.pid).toBeGreaterThan(1);
      const info = await fs.stat(daemonDir);
      const uid = process.getuid?.();
      if (uid === undefined) throw new Error("The native daemon fixture requires a Unix owner identity");
      expect({ uid: info.uid, mode: info.mode & 0o777 }).toEqual({ uid, mode: 0o700 });
      const start = processStartTime(observed.daemon.pid);
      if (start === undefined) throw new Error("The native fixture daemon process is unavailable");
      daemon = { pid: observed.daemon.pid, start };
      expect(await completion.promise).toMatchObject({ status: "completed", agentInvoked: false, sessionSettled: true });
    } finally { checkpoint.cancel(); completion.cancel(); }
    const service = observe(second, frame => frame.type === "tool_execution_end" && frame.toolCallId === "native-inventory-service");
    const serviceReply = observe(second, frame => frame.type === "prompt_result" && frame.id === "service");
    try {
      expect(await second.request({ type: "prompt", message: "[fixture-inventory-service]" }, "service"))
        .toMatchObject({ success: true });
      expect(await service.promise).toMatchObject({ isError: false });
      expect(await second.client.getState()).toMatchObject({ hasOwnedRunningWork: true });
      await fs.writeFile(path.join(cwd, ".native-inventory-release"), "", { mode: 0o600 });
      expect(await serviceReply.promise).toMatchObject({ status: "completed" });
      await waitForNativeCondition(async () => {
        const state = await second.client.getState().catch(error => {
          if (error instanceof Error && error.message ===
            "Native owned work cannot be authoritatively established; residency remains held") return undefined;
          throw error;
        });
        return state?.isSettled === true && state.hasOwnedRunningWork === false;
      }, 10_000, "Native service completion did not settle");
    } finally { service.cancel(); serviceReply.cancel(); }
    signalDaemon("SIGSTOP");
    try {
      const unavailable = await within(second.client.getState().catch(() => undefined), 15_000, "Inventory deadline was not enforced");
      expect(unavailable?.hasOwnedRunningWork).toBeUndefined();
    } finally { signalDaemon("SIGCONT"); }
    expect(await second.client.getState()).toMatchObject({ isSettled: true, hasOwnedRunningWork: false });
    const journal = await second.request({ type: "get_entries" });
    expect(journal).toMatchObject({ command: "get_entries", success: true });
    if (!journal.success || journal.command !== "get_entries") throw new Error("Native journal is unavailable");
    expect(journal.data.entries).toContainEqual(expect.objectContaining({ type: "custom", customType: "session_activation",
      id: initial.nativeActivationId }));
    expect(await second.request({ type: "shutdown_host" })).toMatchObject({ success: true });
    await within(second.exited, 10_000, "native shutdown");
    await waitForFixtureProcessExit([child.pid, initial.adapterOwnerPid]);
    expect(JSON.parse(await fs.readFile(`${socketPath}.exit.json`, "utf8"))).toMatchObject({
      pid: child.pid, sessionId: initial.sessionId, persisted: true, observationsFlushed: true,
    });
    succeeded = true;
  } finally {
    await cleanup(succeeded);
    if (succeeded) await fs.rm(root, { recursive: true, force: true });
    else console.error(`Native approval fixture retained: ${root}`);
  }
}, 60_000);
