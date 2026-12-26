import { expect } from "bun:test";
import { existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { parseSessionEntries, SessionManager } from "@oh-my-pi/pi-coding-agent";
import { type Config, hostPaths, privateDirectory } from "../../src/config/config";
import { physicalRouteKey, type Inbound, type Route, type ThreadInfo, type ThreadUpdate } from "../../src/contracts";
import { HostConnection, startHost, type HostOptions } from "../../src/omp/host";
import { applySoulUpdate, renderReplyVoice } from "../../src/omp/soul";
import { Superagent } from "../../src/runtime/controller";
import { nativeReply, nativeThinkingLevel } from "../../src/runtime/native-frames";
import { Store } from "../../src/storage/store";
import { nativeDisabledProviders } from "./native-extension";
import { modelFixtureModels } from "./model-selection-extension";
import { nativeTestSuperkitPackage } from "./native-command";
import { requestIds } from "./native-request-envelope";
import { offlineMnemopi } from "./native-memory";
import { fixtureManagedSuperkit, nativeProcessAlive, nativeRuntimeFixture, waitForNativeCondition, within, writeNativeSettings } from "./native-subprocess";
import { cancellableHosts, waitForFixtureProcessExit } from "./host-fixture-processes";
import { RecordingMessenger as NativeMessenger } from "./recording-messenger";

export class RecordingMessenger extends NativeMessenger {
  async openAttachment(): Promise<never> { throw new Error("Native fixture has no authorized attachments"); }
  private readonly threads = new Map<string, ThreadInfo>();
  setThread(thread: ThreadInfo): void { this.threads.set(physicalRouteKey(thread.route), thread); }
  async inspectThread(route: Route): Promise<ThreadInfo> {
    const thread = this.threads.get(physicalRouteKey(route));
    if (!thread) throw new Error("Unexpected work thread");
    return structuredClone(thread);
  }
  async updateThread(route: Route, changes: ThreadUpdate): Promise<ThreadInfo> {
    const thread = { ...await this.inspectThread(route), ...changes };
    this.setThread(thread);
    return structuredClone(thread);
  }
}

export async function nativeRuntime(): Promise<void> {
  const { command: nativeCommand, root, env: baseEnv, agentDir: agent } = await nativeRuntimeFixture("osr-");
  const managedSuperkitPath = nativeTestSuperkitPackage() ?? fixtureManagedSuperkit;
  const provider = path.join(import.meta.dir, "model-selection-extension.ts");
  const headCwd = path.join(root, "head"), laneCwd = path.join(root, "topic");
  for (const directory of [headCwd, laneCwd]) privateDirectory(directory);
  const { head: mainModel, lane: laneModel, changedLane } = modelFixtureModels;
  const answerModel = `omp:${mainModel.provider}/${mainModel.id}`;
  const settings = JSON.stringify({ ...offlineMnemopi, disabledProviders: nativeDisabledProviders,
    modelRoles: { default: `${mainModel.provider}/${mainModel.id}` } });
  await writeNativeSettings(agent, settings, "providers: {}\n");
  await using hosts = cancellableHosts(root, path.join(root, "run"));
  const env = { ...baseEnv, ...hosts?.env, OMP_SUPERAGENT_TEST_MANAGED_SUPERKIT_PATH: managedSuperkitPath };
  const command = [...nativeCommand, "-e", path.join(import.meta.dir, "native-extension.ts")];
  const config: Config = {
    path: path.join(root, "superagent.json"), stateDir: root, headCwd, command,
    maxHosts: 2, maxSubagents: 2, idleMs: 3_600_000, model: `${mainModel.provider}/${mainModel.id}`,
    discord: { tokenEnv: "NATIVE_RUNTIME_DISCORD_TOKEN", ownerId: "1", allowedGuildIds: ["3"], allowedChannelIds: ["4"] },
  };
  await fs.writeFile(config.path, JSON.stringify(config), { mode: 0o600 });
  const mainPaths = hostPaths(config, "main");
  const headOptions: HostOptions = { ...mainPaths, command, cwd: headCwd,
    env: { ...env, OMP_SUPERAGENT_ROLE: "head" }, extensionPath: provider, managedSuperkitPath, model: config.model, subagentConcurrency: 1 };
  let store = new Store(path.join(root, "coordination.sqlite"));
  const release = path.join(baseEnv.HOME, "runtime-release");
  const messenger = new RecordingMessenger();
  const errors: unknown[] = [];
  const makeRuntime = () => new Superagent(config, store, messenger, provider, error => errors.push(error), {
    startHost: options => startHost({ ...options, managedSuperkitPath, env: { ...env,
      ...Object.fromEntries(Object.entries(options.env).filter(([name]) => name.startsWith("OMP_SUPERAGENT_"))) } }),
  });
  let runtime = makeRuntime();
  let head: HostConnection | undefined;
  const owned = new Map<string, { pid: number; socketPath: string; sessionFile: string }>();
  let succeeded = false;
  const until = (check: () => boolean, label: string) => waitForNativeCondition(() => {
    if (errors.length) throw new AggregateError(errors, label);
    return check();
  }, 30_000, label);
  const delivered = (id: string) => store.input(id)?.state === "done" && messenger.sent.some(output => output.sourceId === id);
  const route: Route = { platform: "discord", accountId: "2", authorityId: "1", guildId: "3", channelId: "4", threadId: null };
  const thread = { ...route, threadId: "50" };
  messenger.setThread({ route: thread, title: "Independent topic", archived: false, requiresTag: false, appliedTags: [], availableTags: [] });
  const input = (id: string, destination: Route, task: string): Inbound => ({
    id, messageId: id, route: destination, text: task, receivedAt: Date.now(), attachments: [],
  });
  const ordinary = input("101", route, "Answer the original owner once.");
  const topic = input("102", thread, "Handle this topic in its own workspace.");
  const change = input("104", route, "Change the independent lane to the changed-lane model.");
  const followup = input("105", thread, "Continue the same lane after its explicit model change.");
  try {
    const child = await startHost(headOptions);
    owned.set("main", { ...mainPaths, pid: child.pid });
    head = await HostConnection.connect(mainPaths.socketPath);
    const firstHead = await head.client.getState();
    expect(firstHead).toMatchObject({ hostPid: child.pid, isSettled: true, model: mainModel, settingsScope: "session" });
    await runtime.start();
    const originalVoice = applySoulUpdate(store, "voice-before-reconnect", { concept: "mentoring" });
    await messenger.deliver(ordinary);
    await until(() => delivered(ordinary.id), "original reply");
    await messenger.deliver(ordinary);
    await runtime.kick();
    expect(messenger.sent.map(({ sourceId, route: target, text, answerModel }) => ({ sourceId, route: target, text, answerModel })))
      .toEqual([{ sourceId: ordinary.id, route, text: "Socket host smoke response", answerModel }]);

    await messenger.deliver(topic);
    await until(() => store.input(topic.id)?.state === "done", "topic authorization");
    const lane = await runtime.startLane({ sourceId: topic.id, title: "Native topic", cwd: laneCwd,
      kickoff: "Inspect the authorized topic workspace and report the result.", model: laneModel,
      modelReason: "Use the selected local test model.", acceptance: ["Reply in the original topic"] });
    await until(() => delivered("report:handoff:102:lane"), "lane report");
    const firstLane = store.lane(lane.id);
    if (!firstLane || firstLane.pid === null) throw new Error("Native topic has no live lane host");
    owned.set(lane.id, { socketPath: firstLane.socketPath, sessionFile: firstLane.sessionFile, pid: firstLane.pid });
    expect(firstLane.sessionId).not.toBe(firstHead.sessionId);
    expect(firstLane.cwd).toBe(laneCwd);
    expect(messenger.sent.at(-1)).toMatchObject({ sourceId: "report:handoff:102:lane", route: thread,
      answerModel, laneModel: `omp:${laneModel.provider}/${laneModel.id}` });
    expect(await runtime.inspect(lane.id)).toMatchObject({ state: {
      sessionId: firstLane.sessionId, model: laneModel, isSettled: true, settingsScope: "session",
    } });

    await messenger.deliver(change);
    await until(() => delivered(change.id), "model-change authorization");
    await runtime.changeModel({ id: lane.id, sourceId: change.id, model: changedLane,
      modelReason: "The original owner explicitly selected this model." });
    expect(await runtime.inspect(lane.id)).toMatchObject({ model: changedLane, state: {
      sessionId: firstLane.sessionId, hostPid: firstLane.pid, model: changedLane,
    } });
    expect(await head.client.getState()).toMatchObject({ sessionId: firstHead.sessionId, model: mainModel });
    expect(await fs.readFile(path.join(agent, "config.yml"), "utf8")).toBe(settings);

    await messenger.deliver(followup);
    await until(() => store.input(followup.id)?.state === "done", "follow-up authorization");
    const handoff = await runtime.messageLane(lane.id, "Continue the topic in this same session.", followup.id);
    await until(() => delivered(`report:${handoff.inputId}`), "changed-model reply");
    expect(messenger.sent.at(-1)).toMatchObject({ sourceId: `report:${handoff.inputId}`, route: thread, answerModel,
      laneModel: `omp:${changedLane.provider}/${changedLane.id}` });
    expect(store.output(`${ordinary.id}:answer`)).toMatchObject({ answerModel });
    expect(store.output(`${ordinary.id}:answer`)?.laneModel).toBeUndefined();
    const answers = parseSessionEntries(await fs.readFile(firstLane.sessionFile, "utf8"))
      .flatMap(entry => entry.type === "message" && entry.message.role === "assistant" ? [entry.message] : []);
    expect(answers.map(message => ({ provider: message.provider, id: message.model }))).toEqual([laneModel, changedLane]);

    const detached = input("106", route, "Finish this original request while its controller is disconnected.");
    const detachedOutputStart = messenger.sent.length;
    await messenger.deliver(detached);
    await until(() => existsSync(path.join(baseEnv.HOME, "runtime-held")), "native request entered before detach");
    expect(store.input(detached.id)?.state).toBe("submitted");
    expect(messenger.sent.slice(detachedOutputStart)).toEqual([]);
    await runtime.stop();
    await fs.writeFile(release, "", { mode: 0o600 });
    await head.client.waitForSettled(10_000);
    expect(messenger.sent.slice(detachedOutputStart)).toEqual([]);
    store = new Store(path.join(root, "coordination.sqlite"));
    expect(store.input(detached.id)?.state).toBe("submitted");
    expect(store.output(`${ordinary.id}:answer`)).toMatchObject({ answerModel });
    runtime = makeRuntime();
    await runtime.start();
    await until(() => store.input(detached.id)?.state === "done"
      && messenger.sent.some(output => output.id === "106:answer"), "source-bound native reply recovered after detach");
    expect(messenger.sent.slice(detachedOutputStart).map(({ id, sourceId, route, replyTo, text }) =>
      ({ id, sourceId, route, replyTo, text }))).toEqual([
      { id: "106:interrupted", sourceId: detached.id, route, replyTo: { route, messageId: "106" },
        text: "연결이 중단되어 요청 결과가 불확실합니다. 실행을 반복하지 않았습니다. 원래 세션을 확인해 주세요." },
      { id: "106:answer", sourceId: detached.id, route, replyTo: { route, messageId: "106" },
        text: "Recovered while the controller was detached" },
    ]);
    expect(messenger.sent.find(output => output.id === "106:answer")).toMatchObject({ answerModel });
    const deliveredBefore = messenger.sent.length;
    await messenger.deliver(ordinary);
    await messenger.deliver(followup);
    await messenger.deliver(detached);
    await runtime.kick();
    expect(messenger.sent).toHaveLength(deliveredBefore);
    const resumed = input("107", route, "Answer after manager reconnect without replaying prior work.");
    const changedVoice = applySoulUpdate(store, "voice-after-reconnect", { concept: "editorial" });
    await messenger.deliver(resumed);
    await until(() => delivered(resumed.id), "reply after controller reconnect");
    const resumedState = await head.client.getState();
    expect(resumedState).toMatchObject({ hostPid: child.pid, sessionId: firstHead.sessionId, model: mainModel });
    expect(resumedState.systemPrompt?.join("\n")).not.toContain("<superagent-reply-voice>");
    expect(await runtime.inspect(lane.id)).toMatchObject({ state: { hostPid: firstLane.pid, sessionId: firstLane.sessionId, model: changedLane } });
    const headJournal = await fs.readFile(mainPaths.sessionFile, "utf8");
    expect(headJournal).not.toContain("superagent-reply-voice");
    const headEntries = parseSessionEntries(headJournal);
    const headRequests = requestIds(headEntries);
    expect(headRequests).toEqual(["101", "102", "report:handoff:102:lane", "104", "105", `report:${handoff.inputId}`, "106", "107"]);
    const answer = headEntries.find(entry => entry.type === "message" && entry.message.role === "assistant");
    if (answer?.type !== "message" || answer.message.role !== "assistant") throw new Error("Delivered answer missing from native journal");
    const journal = SessionManager.inMemory(headCwd);
    journal.appendThinkingLevelChange("high", "auto");
    const prefix = journal.getBranch();
    journal.appendMessage(answer.message);
    journal.appendThinkingLevelChange("minimal");
    journal.appendMessage({ ...answer.message, content: [] });
    expect(nativeReply(journal.getBranch().slice(prefix.length), nativeThinkingLevel(prefix)))
      .toEqual({ text: "Socket host smoke response", answerModel: answerModel + "-high" });
    journal.appendThinkingLevelChange();
    journal.appendMessage(answer.message);
    expect(nativeThinkingLevel(journal.getBranch(), "high")).toBeUndefined();
    expect(nativeReply(journal.getBranch(), "high")).toEqual({ text: "Socket host smoke response", answerModel });
    const laneJournal = await fs.readFile(firstLane.sessionFile, "utf8");
    expect(laneJournal).not.toContain("superagent-reply-voice");
    expect(requestIds(parseSessionEntries(laneJournal))).toEqual(["handoff:102:lane", handoff.inputId]);
    await runtime.stop();
    // No coordinator profile is attached to a plain stock prompt on the same root.
    await head.client.promptAndWait("Answer this local request without the owner's profile.", undefined, 10_000);
    await head.client.waitForSettled(10_000);
    // A request can span multiple calls. Check each, not just the final answer.
    const calls = await fs.readFile(path.join(baseEnv.HOME, "model-voices.jsonl"), "utf8");
    const seen = new Set<string | null>();
    for (const line of calls.trimEnd().split("\n")) {
      const call: { requestId: string | null; model: string; voice: string[] } = JSON.parse(line);
      const id = call.requestId;
      seen.add(id);
      if (id === "handoff:102:lane" || id === handoff.inputId) {
        expect(call).toEqual({ requestId: id, model: id === handoff.inputId ? changedLane.id : laneModel.id, voice: [] });
      } else {
        const profile = id === resumed.id ? changedVoice : originalVoice;
        expect(call).toEqual({ requestId: id, model: mainModel.id, voice: id === null ? [] : [renderReplyVoice(profile.style)] });
      }
    }
    expect(seen).toEqual(new Set([...headRequests, "handoff:102:lane", handoff.inputId, null]));
    for (const host of owned.values()) {
      const connection = await HostConnection.connect(host.socketPath);
      try {
        const state = await connection.client.getState();
        expect(state).toMatchObject({ hostPid: host.pid, sessionFile: host.sessionFile, isSettled: true });
        expect(await connection.request({ type: "shutdown_host" })).toMatchObject({ success: true });
        await within(connection.exited, 10_000, "native shutdown");
        await waitForFixtureProcessExit([host.pid, state.adapterOwnerPid]);
        expect(JSON.parse(await fs.readFile(`${host.socketPath}.exit.json`, "utf8")))
          .toMatchObject({ pid: host.pid, persisted: true, observationsFlushed: true });
      } finally { await connection.close(); }
    }
    expect(errors).toEqual([]);
    succeeded = true;
  } catch (cause) {
    const detail = cause instanceof AggregateError ? cause.errors.map(String).join("; ") : String(cause);
    throw new Error(`Native runtime proof failed; retained ${root}: ${detail}`, { cause });
  } finally {
    await fs.writeFile(release, "", { mode: 0o600 });
    await runtime.stop();
    for (const host of owned.values()) {
      if (!nativeProcessAlive(host.pid)) continue;
      const connection = await HostConnection.connect(host.socketPath);
      try {
        const state = await connection.client.getState();
        if (state.hostPid !== host.pid || state.sessionFile !== host.sessionFile) throw new Error("Refusing foreign native cleanup");
        if (!state.isSettled) await connection.client.abortAndRestoreQueue();
        await connection.request({ type: "shutdown_host" });
        await within(connection.exited, 10_000, "native cleanup");
        await waitForFixtureProcessExit([host.pid, state.adapterOwnerPid]);
      } finally { await connection.close(); }
    }
    await head?.close();
    if (succeeded) await fs.rm(root, { recursive: true, force: true });
  }
}
