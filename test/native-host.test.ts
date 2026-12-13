import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { startHost, HostConnection, type HostFrame } from "../src/omp/host";
import { nativeDisabledProviders } from "./fixtures/native-extension";
import { stopHostFixtures, waitForFixtureProcessExit } from "./fixtures/host-fixture-processes";
import { nativeTestUlwPackage } from "./fixtures/native-command";
import { offlineMnemopi } from "./fixtures/native-memory";
import { fixtureManagedUlw, nativeRuntimeFixture, within, writeNativeSettings } from "./fixtures/native-subprocess";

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

nativeTest("native approval survives transport reconnect and accepts its original answer exactly once", async () => {
  const { command, root, env, agentDir } = await nativeRuntimeFixture("osn-");
  const cwd = path.join(root, "workspace");
  await fs.mkdir(cwd, { mode: 0o700 });
  await writeNativeSettings(agentDir, JSON.stringify({ ...offlineMnemopi, disabledProviders: nativeDisabledProviders }));
  const socketPath = path.join(root, "run", "host.sock"), sessionFile = path.join(root, "sessions/main/session.jsonl");
  const connections: HostConnection[] = [];
  let succeeded = false;
  try {
    const child = await startHost({ command, socketPath, sessionFile, cwd,
      extensionPath: path.join(import.meta.dir, "fixtures/native-extension.ts"), logPath: path.join(root, "native.log"),
      env: { ...env, OMP_TEST_HOST_FIXTURE_ROOT: root, OMP_SUPERAGENT_ROLE: "lane" },
      managedUlwPath: nativeTestUlwPackage() ?? fixtureManagedUlw,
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
      expect(notification(await checkpoint.promise)).toMatchObject({
        agentStarts: 0, networkAttempts: 0, answers: [expect.objectContaining({ token: "original-token", confirmed: true })],
      });
      expect(await completion.promise).toMatchObject({ status: "completed", agentInvoked: false, sessionSettled: true });
    } finally { checkpoint.cancel(); completion.cancel(); }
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
    for (const connection of connections) await connection.close();
    await stopHostFixtures(root, path.join(root, "run"));
    if (succeeded) await fs.rm(root, { recursive: true, force: true });
    else console.error(`Native approval fixture retained: ${root}`);
  }
}, 60_000);
