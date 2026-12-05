import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { parseSessionEntries } from "@oh-my-pi/pi-coding-agent";
import { hostPaths, loadConfig, type Config } from "../src/config/config";
import type { Inbound, InboundAttachmentBatch } from "../src/contracts";
import { HostConnection, startHost } from "../src/omp/host";
import { hostOwnerExecutable } from "../src/omp/host-owner-path";
import { activeManagedUlw, MANAGED_ULW_FIXTURE_ROOT_ENV, validateManagedUlwPackage } from "../src/omp/managed-super";
import { Superagent } from "../src/runtime/controller";
import { Store } from "../src/storage/store";
import { DecisionParityMessenger, verifyWorkerDecisionParity } from "./fixtures/native-worker-decision-parity";
import { fixtureAttachmentSpool } from "./fixtures/inbound-attachments";
import { waitForFixtureProcessExit } from "./fixtures/host-fixture-processes";
import { selectWorkerPlacement, workerPlacementReady } from "../src/worker/worker-placement";
import { lookupWorker, remoteLanePaths, workerAllocateEmpty, workerConnect, workerDescribe, workerDescribeDirectory, workerOpen, workerProbe, workerRef, type WorkerLaneRef,
  type WorkerRegistration } from "../src/worker/worker-wire";
import { nativeTestArgv, nativeTestUlwPackage } from "./fixtures/native-command";
import { nativeDisabledProviders } from "./fixtures/native-extension";
import { offlineMnemopi } from "./fixtures/native-memory";
import { nativeJournalDispatches } from "./fixtures/native-tool-transport";
import { verifyNativeWorkerMemory } from "./fixtures/native-worker-memory-proof";
import { memoryFixture } from "./fixtures/native-worker-memory-provider";

function workerTestSuperkit() {
  const selected = nativeTestUlwPackage();
  const root = process.env[MANAGED_ULW_FIXTURE_ROOT_ENV];
  const packagePath = activeManagedUlw(root === undefined ? {} : { root });
  if (selected !== undefined) expect(packagePath).toBe(validateManagedUlwPackage(selected));
  return { root, packagePath };
}

async function within<T>(promise: Promise<T>, label: string): Promise<T> {
  const deadline = Promise.withResolvers<never>();
  const timer = setTimeout(() => deadline.reject(new Error(`Timed out waiting for ${label}`)), 25_000);
  try { return await Promise.race([promise, deadline.promise]); }
  finally { clearTimeout(timer); }
}

function nativeUserText(transcript: string): string[] {
  return parseSessionEntries(transcript).flatMap(entry => {
    if (entry.type !== "message" || entry.message.role !== "user") return [];
    const content = entry.message.content;
    return typeof content === "string" ? [content] : content.flatMap(block => block.type === "text" ? [block.text] : []);
  });
}

async function shutdownFixture(host: HostConnection) {
  try {
    const state = await host.client.getState();
    expect(await host.request({ type: "shutdown_host" })).toMatchObject({ success: true });
    await host.exited;
    // Both OS processes are local to this loopback test. An RPC acknowledgement
    // alone doesn't mean the owner has finished writing its exit receipt.
    await waitForFixtureProcessExit([state.hostPid, state.adapterOwnerPid]);
  } finally { await host.close(); }
}

async function verifyNativeBridge(options: {
  readonly ssh: string; readonly known: string; readonly port: number; readonly worker: WorkerRegistration;
  readonly ref: WorkerLaneRef; readonly pid: number;
}) {
  const { ssh, known, port, worker, ref, pid } = options;
  if (!worker.identityFile) throw new Error("Restricted SSH fixture requires the dedicated worker key");
  const child = Bun.spawn([ssh, "-F", "/dev/null", "-T", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes",
    "-o", `UserKnownHostsFile=${known}`, "-o", "GlobalKnownHostsFile=/dev/null", "-o", "UpdateHostKeys=no",
    "-o", "IdentitiesOnly=yes", "-o", "IdentityAgent=none",
    "-p", `${port}`, "-i", worker.identityFile, `${userInfo().username}@127.0.0.1`, "omp-sa-worker-v1"], {
    stdin: "pipe", stdout: "pipe", stderr: "pipe",
  });
  const diagnostics = new Response(child.stderr).text();
  const lines = createInterface({ input: Readable.fromWeb(child.stdout) });
  const upstream = lines[Symbol.asyncIterator]();
  const frame = async (label: string): Promise<unknown> => {
    const next = await within(upstream.next(), label);
    if (next.done) throw new Error(`SSH detached before ${label}: ${await diagnostics}`);
    return JSON.parse(next.value);
  };
  const rpc = { type: "get_state", id: "pipelined-state" };
  try {
    // One write puts work beyond the request newline before either worker reply.
    const attach = { version: 1, op: "attach", workerId: worker.description.workerId, ref };
    await child.stdin.write(`${JSON.stringify(attach)}\n${JSON.stringify(rpc)}\n`);
    await child.stdin.flush();
    expect(await frame("worker reply")).toMatchObject({ ok: true, value: { pid } });
    expect(await frame("native ready")).toMatchObject({ type: "ready" });
    expect(await frame("pipelined response")).toMatchObject({ type: "response", id: rpc.id, success: true, data: { hostPid: pid } });

    // Read live process evidence while this exact SSH stream is still open.
    const policy = join(worker.description.stateDir, "policy.json");
    const processes = execFileSync("/bin/ps", ["-ww", "-ax", "-o", "pid=", "-o", "ppid=", "-o", "comm=", "-o", "args="],
      { encoding: "utf8" }).split("\n").filter(line => line.includes(policy));
    expect(processes).toHaveLength(1);
    expect(processes[0]).toContain(`${hostOwnerExecutable} --worker-serve `);
    expect(processes[0]).not.toMatch(/\bbun(?:-dev)? \S*--no-env-file/);

    // A duplicate delivery of the first pipelined RPC would arrive before
    // this later request and fail the exact correlation check.
    await child.stdin.write(`${JSON.stringify({ ...rpc, id: "after-handoff" })}\n`);
    await child.stdin.flush();
    expect(await frame("post-handoff response")).toMatchObject({ type: "response", id: "after-handoff", success: true });
    await child.stdin.end();
    expect(await within(child.exited, "native bridge detach")).toBe(0);
  } finally {
    lines.close();
    if (child.exitCode === null) child.kill();
    await child.exited;
  }
}

/** Real head controller + stock OMP; only the external messenger and inference
 * provider are fixtures. Head and worker have different homes and checkouts. */
async function verifyChatLane(config: Config, enrollment: string, path: string, workerCwd: string,
  current: { repoId: string; local: string; remote: string }, managedUlwPath: string) {
  const model = { provider: "socket-host-smoke", id: "local" };
  const provider = resolve(import.meta.dir, "fixtures/native-extension.ts");
  const agent = join(config.stateDir, ".omp/agent");
  await mkdir(agent, { recursive: true, mode: 0o700 });
  await writeFile(join(agent, "config.yml"), JSON.stringify({ ...offlineMnemopi, disabledProviders: nativeDisabledProviders }));
  const main = hostPaths(config, "main");
  const store = new Store(join(config.stateDir, "coordination.sqlite"));
  const messenger = new DecisionParityMessenger();
  const errors: unknown[] = [];
  const runtime = new Superagent(config, store, messenger, resolve(import.meta.dir, "../src/lane-extension.ts"), error => errors.push(error));
  const route = { platform: "discord" as const, accountId: "2", authorityId: "1", guildId: "3", channelId: "4", threadId: "50" };
  const currentRoute = { ...route, threadId: "51" };
  const voice = Buffer.alloc(1024 * 1024 + 7, 0x81);
  voice.write("OggS");
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aD1sAAAAASUVORK5CYII=", "base64");
  const voiceRef = "https://cdn.discordapp.com/attachments/4/81/voice.ogg?signature=private-voice";
  const imageRef = "https://cdn.discordapp.com/attachments/4/82/picture.png?signature=private-image";
  const authorizedAttachments = new Map([[voiceRef, voice], [imageRef, png]]);
  const noteRef = "https://cdn.discordapp.com/attachments/4/83/test-note.txt";
  const note = Buffer.from("Input attached to the initial worker-current request.");
  Object.assign(messenger, {
    openAttachment: (batch: InboundAttachmentBatch, signal: AbortSignal) => fixtureAttachmentSpool(config.stateDir, batch, signal,
      async (source, attachment) => {
        if (attachment.url === noteRef) {
          expect(source).toEqual(currentRoute);
          return new Response(note);
        }
        expect(source).toMatchObject(route);
        const data = authorizedAttachments.get(attachment.url);
        if (!data) throw new Error("Unexpected attachment reference from the original owner");
        return new Response(data);
      }),
  });
  const wait = async (predicate: () => boolean, message: string) => {
    const deadline = Date.now() + 35_000;
    while (!predicate()) {
      if (errors.length) throw new AggregateError(errors, message);
      if (Date.now() >= deadline) throw new Error(message);
      await Bun.sleep(25);
    }
  };
  const submit = async (id: string, text: string, attachments: Inbound["attachments"] = []) => {
    await messenger.deliver({ route, id, messageId: id, receivedAt: Date.now(), text, attachments });
    await wait(() => store.input(id)?.state === "done", `Head did not settle input ${id}`);
  };
  let ownedHead: HostConnection | undefined;
  try {
    await Promise.all([dirname(main.socketPath), dirname(main.logPath), dirname(main.sessionFile)]
      .map(dir => mkdir(dir, { recursive: true, mode: 0o700 })));
    await startHost({ ...main, command: config.command, cwd: config.headCwd, extensionPath: provider,
      env: { HOME: config.stateDir, PATH: path, PI_CODING_AGENT_DIR: agent }, managedUlwPath,
      model: `${model.provider}/${model.id}`, subagentConcurrency: 1 });
    ownedHead = await HostConnection.connect(main.socketPath);
    await runtime.start();
    messenger.setThread({ route, title: "SSH worker QA", archived: false, requiresTag: false, availableTags: [], appliedTags: [] });
    await submit("102", "/head Test on the enrolled worker.");
    const lane = await runtime.startLane({ sourceId: "102", title: "SSH worker QA", cwd: config.headCwd, model,
      modelReason: "Use the offline native fixture.", kickoff: "Starting the remote check." });
    expect(lane.remote?.workerId).toBe(enrollment);
    await wait(() => messenger.sent.some(output => output.sourceId === "report:handoff:102:lane"), "Missing remote result on original thread");
    const first = store.lane(lane.id);
    if (!first?.sessionId || !first.pid || !first.remote) throw new Error("Default lane did not reach its native worker");
    if (process.platform === "linux") {
      expect(await readFile(`/proc/${first.pid}/status`, "utf8")).toMatch(/^Umask:\s+0002$/m);
      expect((await stat(first.sessionFile)).mode & 0o777).toBe(0o664);
    }
    await submit("103", "/head Continue the same remote work.");
    await runtime.messageLane(lane.id, "Follow up in the original checkout.", "103");
    const result = `report:handoff:103:${lane.id}`;
    await wait(() => messenger.sent.some(output => output.sourceId === result), "Missing follow-up result");
    expect(messenger.sent.find(output => output.sourceId === result)).toMatchObject({ route, text: "Socket host smoke response" });
    expect(store.lane(lane.id)).toMatchObject({ sessionId: first.sessionId, generation: first.generation, pid: first.pid });

    const tracked = join(workerCwd, "input.txt");
    const notes = join(workerCwd, "parallel-notes.txt");
    const originalContents = await readFile(tracked);
    await writeFile(tracked, "A collaborator edited this in the worker checkout.\n");
    await writeFile(notes, "Another ordinary work file.\n");

    // End the original native Host cleanly on its verified connection, without
    // asking the head controller to schedule a release or resume/replay a prompt.
    const registration = await lookupWorker(config.stateDir, first.remote);
    const ref = workerRef(first);
    await shutdownFixture(await workerConnect(registration, ref));
    await wait(() => store.lane(lane.id)?.runtimeState === "unloaded", "Head did not verify the disconnected worker exit");
    expect(await workerProbe(registration, ref)).toMatchObject({
      exitGeneration: ref.generation, sessionId: first.sessionId, socket: false, pidAlive: false, ownerAlive: false, uncertain: false,
    });
    expect(store.lane(lane.id)).toMatchObject({ generation: first.generation, sessionId: first.sessionId, pid: null });

    const resume = "104";
    await submit(resume, "/head Continue the existing remote session after it stopped.");
    await runtime.messageLane(lane.id, "New follow-up after the native Host exited.", resume);
    const reopenedResult = `report:handoff:${resume}:${lane.id}`;
    await wait(() => messenger.sent.some(output => output.sourceId === reopenedResult), "Missing follow-up after worker reopen");
    const reopened = store.lane(lane.id);
    expect(reopened).toMatchObject({ sessionId: first.sessionId, generation: first.generation + 1, remote: first.remote });
    expect(reopened?.pid).toBeNumber();
    expect(reopened?.pid).not.toBe(first.pid);
    expect(await readFile(tracked, "utf8")).toBe("A collaborator edited this in the worker checkout.\n");
    expect(await readFile(notes, "utf8")).toBe("Another ordinary work file.\n");
    await writeFile(tracked, originalContents); // The next phase tests a separate clean initial placement.
    await rm(notes);
    for (const id of ["report:handoff:102:lane", result, reopenedResult]) {
      expect(messenger.sent.filter(output => output.sourceId === id)).toHaveLength(1);
    }
    if (process.platform === "linux") expect((await stat(first.sessionFile)).mode & 0o777).toBe(0o664);
    await verifyWorkerDecisionParity({ runtime, store, messenger, lane, stateDir: config.stateDir });

    const direct = "106";
    await submit(direct, "Continue in this worker checkout with the supplied data.", [
      { id: "81", name: "../../voice.ogg", url: voiceRef, size: null, voice: true, durationSeconds: 1.5 },
      { id: "82", name: "actually-an-image.txt", url: imageRef, size: png.length, contentType: "text/plain" },
    ]);
    const directHandoff = `handoff:${direct}:${lane.id}`;
    const answer = await messenger.output(`${directHandoff}:answer`);
    expect(answer).toMatchObject({ route, sourceId: direct, text: "Socket host smoke response" });
    expect(store.input(direct)?.target).toBeNull();
    expect(store.input(directHandoff)).toMatchObject({
      target: lane.id, state: "done", generation: first.generation + 1,
    });
    // Inspect the stock worker's accepted user message and the actual files
    // it can read, not a controller upload request or fixture response.
    const transcript = await readFile(first.sessionFile, "utf8");
    const nativeInput = nativeUserText(transcript).find(text => text.includes(`Request ID: ${directHandoff}\n`));
    assert.ok(nativeInput, "The stock worker did not persist this owner request");
    const paths = [...nativeInput.matchAll(/^Attachment file \d+: (".*")$/gmu)].map(([, path]) => path);
    expect(paths).toHaveLength(2);
    expect(transcript).toContain("voice message; duration 1.5 seconds");
    for (const privateRef of [join(config.stateDir, "attachments"), voiceRef, imageRef])
      expect(transcript).not.toContain(privateRef);
    const workerRoot = join(dirname(first.sessionFile), "attachments");
    for (const [index, contents] of [voice, png].entries()) {
      const path = paths[index];
      if (!path) throw new Error("Missing worker attachment path");
      const file: unknown = JSON.parse(path);
      if (typeof file !== "string") throw new Error("Stock OMP did not receive the worker attachment reference");
      expect(dirname(dirname(file))).toBe(workerRoot);
      expect(await readFile(file)).toEqual(contents);
      expect((await stat(dirname(file))).mode & 0o777).toBe(0o700);
      expect((await stat(file)).mode & 0o777).toBe(0o600);
    }

    const resultName = "worker-result.bin";
    const workerFile = join(workerCwd, resultName);
    const localNamesake = join(config.headCwd, resultName);
    const workerBytes = Buffer.alloc(1024 * 1024 + 9, 0xfe);
    workerBytes.write("fixture result from the worker");
    const headBytes = Buffer.from("This HEAD workspace file must not be attached.");
    await writeFile(workerFile, workerBytes, { flag: "wx" });
    try {
      await writeFile(localNamesake, headBytes, { flag: "wx" });
      try {
        const messageId = "107";
        const sourceId = `discord:${route.accountId}:${messageId}:original`;
        const outputId = `result-attachment:${sourceId}`;
        const cardCount = messenger.cards.length;
        // A confirmed send releases the private snapshot; observe the bytes
        // while the messenger is consuming it, before returning its receipt.
        let uploaded: Buffer | undefined;
        let mode: number | undefined;
        const send = messenger.send.bind(messenger);
        messenger.send = async output => {
          if (output.id === outputId) {
            const receipt = output.resultAttachment?.payload;
            assert.ok(receipt && "snapshotId" in receipt, "Expected a native HEAD snapshot rather than inline bytes");
            const snapshot = join(config.stateDir, "result-attachments", receipt.snapshotId);
            await writeFile(workerFile, "The worker changed the source after staging.");
            uploaded = await readFile(snapshot);
            mode = (await stat(snapshot)).mode & 0o777;
          }
          return send(output);
        };
        await messenger.deliver({ route, id: sourceId, messageId, receivedAt: Date.now(), attachments: [],
          text: `attach: ${resultName}\n[native-worker-result:${sourceId}]` });
        await wait(() => messenger.cards.length > cardCount || store.output(outputId) !== null,
          "Stock worker did not nominate the owner's result path");
        const approval = messenger.cards[cardCount];
        if (approval) {
          assert.ok(messenger.handlers && approval.request.method === "confirm", "Expected the stock tool confirmation");
          await messenger.handlers.answer(approval.id, { confirmed: true }, route);
        }
        const output = await messenger.output(outputId);
        expect(output).toMatchObject({ route, replyTo: { messageId }, resultAttachment: { sourceId,
          sessionId: first.sessionId, generation: first.generation + 1,
          payload: { name: resultName, size: workerBytes.length },
        } });
        expect(uploaded).toEqual(workerBytes);
        expect(mode).toBe(0o400);
        expect(await readFile(localNamesake)).toEqual(headBytes);
        expect(await readFile(first.sessionFile, "utf8")).not.toContain(workerBytes.subarray(0, 24).toString("base64"));
        await wait(() => store.output(outputId)?.state === "sent", "Original result attachment was not recorded as delivered");
        expect(messenger.sent.filter(item => item.id === outputId)).toHaveLength(1);
      } finally { await rm(localNamesake); }
    } finally { await rm(workerFile); }

    // Unlike a follow-up, the opening message belongs to HEAD. The worker
    // must recover file authority from that exact source and confirmed handoff.
    messenger.setThread({ route: currentRoute, title: "Current checkout QA", archived: false, requiresTag: false, availableTags: [], appliedTags: [] });
    const messageId = "108", sourceId = `discord:${route.accountId}:${messageId}:original`;
    const resultId = `result-attachment:${sourceId}`;
    const contents = Buffer.from(crypto.randomUUID());
    await writeFile(join(current.remote, resultName), contents, { flag: "wx" });
    await messenger.deliver({ route: currentRoute, id: sourceId, messageId, receivedAt: Date.now(),
      text: `/head worker-current: ${enrollment} ${current.repoId}\nattach: ${resultName}\nRead my note and send the worker's report.`,
      attachments: [{ id: "83", name: "test-note.txt", url: noteRef, size: note.length }] });
    await wait(() => store.input(sourceId)?.state === "done", "HEAD did not settle the combined owner request");
    expect(store.output(resultId)).toBeNull();
    const cardsBefore = messenger.cards.length;
    const workerModel = { provider: model.provider, id: "worker-only" };
    expect(await runtime.availableModels()).not.toContainEqual(expect.objectContaining(workerModel));
    const currentLane = await runtime.startLane({ sourceId, title: "Current checkout QA", cwd: current.local, model: workerModel,
      kickoff: "Opening the requested worker checkout.",
      brief: `Return the specified report. [native-worker-result:${sourceId}]` });
    expect(currentLane.remote).toMatchObject({ workerId: enrollment, repoId: current.repoId, workerCheckout: expect.any(String) });
    await wait(() => messenger.cards.length > cardsBefore || store.output(resultId) !== null,
      "Initial worker-current handoff did not nominate the result");
    const card = messenger.cards[cardsBefore];
    if (card) {
      assert.ok(messenger.handlers && card.target === currentLane.id && card.request.method === "confirm");
      await messenger.handlers.answer(card.id, { confirmed: true }, currentRoute);
    }
    const sent = await messenger.output(resultId);
    expect(sent).toMatchObject({ route: currentRoute, replyTo: { messageId }, resultAttachment: {
      sourceId, inputId: `handoff:${sourceId}:lane`,
      payload: { name: resultName, size: contents.length, sha256: new Bun.CryptoHasher("sha256").update(contents).digest("hex") },
    } });
    const staged = nativeUserText(await readFile(currentLane.sessionFile, "utf8"))
      .find(text => text.includes(`Request ID: handoff:${sourceId}:lane\n`))
      ?.match(/^Attachment file 1: (".*")$/mu)?.[1];
    assert.ok(staged, "Initial worker-current handoff omitted the owner's input attachment");
    const stagedFile: unknown = JSON.parse(staged);
    assert.ok(typeof stagedFile === "string" && dirname(dirname(stagedFile)) === join(dirname(currentLane.sessionFile), "attachments"));
    expect(await readFile(stagedFile)).toEqual(note);
    await wait(() => store.input(`handoff:${sourceId}:lane`)?.state === "done", "Opening handoff did not settle after result delivery");
  } finally {
    const lanes = store.lanes();
    try {
      await runtime.stop();
      for (const lane of lanes) {
        if (!lane.remote || !lane.pid) continue;
        const registration = await lookupWorker(config.stateDir, lane.remote);
        const ref = workerRef(lane);
        await shutdownFixture(await workerConnect(registration, ref));
        // The next phase reuses this worker's only slot. Let the worker
        // verify the native exit receipt and retire the durable checkout claim.
        expect(await workerProbe(registration, ref)).toMatchObject({
          exitGeneration: ref.generation, socket: false, pidAlive: false, ownerAlive: false, uncertain: false,
        });
      }
    } finally {
      if (ownedHead) await shutdownFixture(ownedHead);
    }
  }
}

async function verifyCurrentWorker(config: Config, reg: WorkerRegistration, local: string, remote: string, expected: string,
  git: (home: string, ...args: string[]) => string) {
  const approved = reg.description.repos.find(repo => repo.cwd === remote && repo.currentWorkspace);
  assert(approved, "Missing explicit approval for the worker-owned checkout");
  const placement = await selectWorkerPlacement(config, local, {
    worker: reg.description.workerId, currentWorkspace: { repoId: approved.id, subdir: "" },
  });
  assert(placement && "repoId" in placement && placement.workerCheckout);
  const ref = workerRef({ id: "lane-current-qa", remote: placement, generation: 1 });
  const launch = { model: "socket-host-smoke/local", subagentConcurrency: 1 };
  expect(await workerPlacementReady(reg, ref)).toBe(true);
  const { pid } = await workerOpen(reg, ref, launch);
  const advance = (message: string) => {
    git(remote, "-c", "user.name=SSH fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false",
      "commit", "-qm", message, "--allow-empty");
    const revision = git(remote, "rev-parse", "HEAD").trim();
    expect(revision).not.toBe(placement.revision);
    return revision;
  };
  const beforeAttach = advance("Base moved before attach");
  const host = await workerConnect(reg, ref);
  let reconnected: HostConnection | undefined;
  try {
    const state = await host.client.getState();
    assert(state.sessionFile);
    expect(state).toMatchObject({
      hostPid: pid,
      workerCheckoutProof: { checkoutIdentity: placement.workerCheckout, revision: placement.revision },
      workerResultVersion: 1,
      laneModelAvailable: { provider: "socket-host-smoke", id: "local" },
      modelSettings: { modelRoles: { default: launch.model, judge: "fixture/profile-judge", search: "fixture/project-search" } },
    });
    expect(await workerPlacementReady(reg, ref)).toBe(false);
    const refused = { success: false, code: "worker_checkout_unverified" };
    expect(await host.request({ type: "prompt", message: "Do not run against [moved-base-before-attach]" })).toMatchObject(refused);
    expect(await host.request({ type: "goal", op: "resume" })).toMatchObject(refused);
    git(remote, "update-ref", "HEAD", placement.revision, beforeAttach);
    expect(await host.request({ type: "prompt", message: "   " })).toMatchObject({ success: true, data: { agentInvoked: false } });
    const afterAttach = advance("Base moved on the already attached peer");
    expect(await host.request({ type: "prompt", message: "Do not run against [moved-base-after-attach]" })).toMatchObject(refused);
    expect(nativeUserText(await readFile(state.sessionFile, "utf8")).filter(text => text.includes("[moved-base-"))).toEqual([]);
    git(remote, "update-ref", "HEAD", placement.revision, afterAttach);
    const id = crypto.randomUUID();
    const completed = Promise.withResolvers<void>();
    host.onFrame(frame => {
      if (frame.type === "prompt_result" && frame.id === id && frame.status === "completed") completed.resolve();
    });
    expect(await host.request({ type: "prompt", message: "Read the worker's input.txt. [native-current-read]" }, id)).toMatchObject({ success: true });
    await within(completed.promise, "current workspace read");
    const journal = await host.request({ type: "get_entries" });
    assert(journal.success && journal.command === "get_entries");
    const read = nativeJournalDispatches(journal.data.entries).find(call => call.name === "read" && call.ok);
    expect(read?.result.content).toEqual(expect.arrayContaining([expect.objectContaining({ type: "text", text: expect.stringContaining(expected) })]));
    advance("Legitimate commit after the admitted work");
    reconnected = await workerConnect(reg, ref);
    expect(await reconnected.client.getState()).toMatchObject({ hostPid: pid, sessionId: state.sessionId });
    const followUpId = crypto.randomUUID();
    const followUp = Promise.withResolvers<void>();
    reconnected.onFrame(frame => {
      if (frame.type === "prompt_result" && frame.id === followUpId && frame.status === "completed") followUp.resolve();
    });
    expect(await reconnected.request({ type: "prompt", message: "Continue after our own commit." },
      followUpId)).toMatchObject({ success: true });
    await within(followUp.promise, "current workspace follow-up after commit");
  } finally {
    try { await shutdownFixture(reconnected ?? host); }
    finally { if (reconnected) await host.close(); }
  }
  expect(await workerProbe(reg, ref)).toMatchObject({ exitGeneration: 1, uncertain: false });
}

// Needs a locally executable sshd, not an enabled system SSH service. No real
// authorized_keys, provider account, messenger, or existing ssh-agent is used.
const sshTest = process.env.OMP_SUPERAGENT_WORKER_SSH_TEST === "1" ? test : test.skip;
sshTest("enroll stock OMP over SSH, reconnect, and sync explicit remote project facts into native HEAD", async () => {
  const { root: managedRoot, packagePath: installedSuperkit } = workerTestSuperkit();
  const root = await mkdtemp(join(await realpath("/tmp"), "ow-"));
  const target = join(root, "w"), head = join(root, "h"), bin = join(root, "bin");
  const repo = resolve(import.meta.dir, ".."), workspace = join(head, "project"), checkout = join(target, "project");
  const cli = join(repo, "src/cli.ts"), hostKey = join(root, "hostkey");
  const sshdPath = Bun.which("sshd") ?? "/usr/sbin/sshd", ssh = Bun.which("ssh");
  if (!ssh) throw new Error("OpenSSH client required");
  const omp = nativeTestArgv()[0];
  if (!omp) throw new Error("Stock OMP executable required");
  const path = [dirname(omp), dirname(process.execPath), "/usr/bin", "/bin", "/usr/sbin"].join(":");
  const installEnv = managedRoot === undefined ? {} : { [MANAGED_ULW_FIXTURE_ROOT_ENV]: managedRoot };
  const env = (home: string) => ({
    HOME: home, PATH: path, LC_ALL: "C", GIT_CONFIG_NOSYSTEM: "1",
    ...installEnv,
  });
  const command = (name: string, args: string[], home: string, search = path) => execFileSync(name, args,
    { env: { ...env(home), PATH: search }, cwd: home, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 40_000 });
  const git = (home: string, ...args: string[]) => command("git", ["-c", "core.hooksPath=/dev/null", ...args], home);
  const cliJson = (home: string, ...args: string[]) => JSON.parse(command(process.execPath, ["--no-env-file", cli, ...args], home, `${bin}:${path}`));
  await Promise.all([target,head,bin].map(dir => mkdir(dir, { mode: 0o700 })));
  const configPath = join(head, "config.local.json");
  git(head, "init", "-q", workspace);
  await writeFile(join(workspace, "input.txt"), "pinned contents\n");
  git(workspace, "add", "input.txt");
  git(workspace, "-c", "user.name=SSH fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Fixture input");
  const origin = "https://example.invalid/worker/qa.git";
  git(workspace, "remote", "add", "origin", origin);
  git(target, "clone", "-q", "--local", "--no-hardlinks", workspace, checkout);
  git(checkout, "remote", "set-url", "origin", origin);
  const localCurrent = join(head, "current"), targetCurrent = join(target, "current");
  const currentOrigin = "https://example.invalid/worker/current.git";
  for (const dir of [localCurrent, targetCurrent]) {
    git(head, "init", "-q", dir);
    git(dir, "remote", "add", "origin", currentOrigin);
  }
  git(targetCurrent, "-c", "user.name=SSH fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Worker base", "--allow-empty");
  const workerText = crypto.randomUUID();
  await writeFile(join(localCurrent, "input.txt"), "uncommitted on HEAD");
  await writeFile(join(targetCurrent, "input.txt"), workerText);
  await mkdir(join(targetCurrent, ".omp"), { mode: 0o700 });
  await writeFile(join(targetCurrent, ".omp/config.yml"), "defaultThinkingLevel: low\nmodelRoles:\n  judge: null\n", { mode: 0o600 });
  await writeFile(join(targetCurrent, ".omp/settings.json"), JSON.stringify({
    modelRoles: { default: "fixture/project-default", judge: "fixture/old-project-judge", search: "fixture/project-search" },
  }), { mode: 0o600 });
  await writeFile(join(targetCurrent, ".env"), "PI_CODING_AGENT_DIR=/unusable-if-dotenv-was-loaded\n", { mode: 0o600 });
  await writeFile(configPath, JSON.stringify({ stateDir: head, headCwd: workspace, command: [omp],
    maxHosts: 2, maxSubagents: 2, idleMs: 3_600_000,
    discord: { tokenEnv: "UNUSED_SSH_TEST_TOKEN", ownerId: "1", allowedGuildIds: ["3"], allowedChannelIds: ["4"] } }), { mode: 0o600 });
  const agent = join(target, ".omp", "agent");
  await mkdir(join(agent, "extensions"), { recursive: true, mode: 0o700 });
  await mkdir(join(target, memoryFixture.directory), { mode: 0o700 });
  await writeFile(join(agent, "config.yml"), JSON.stringify({ ...offlineMnemopi, autolearn: { enabled: true },
    models: { offline: true }, modelRoles: { judge: "fixture/profile-judge" }, disabledProviders: nativeDisabledProviders }), { mode: 0o600 });
  await writeFile(join(agent, "worker-extensions.json"), JSON.stringify([join(repo, "test/fixtures/native-extension.ts")]), { mode: 0o600 });
  command("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", hostKey], head);
  const known = join(root, "known_hosts");
  const reservation = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = reservation.port;
  reservation.stop(true);
  const tailnetIP = "fd7a:115c:a1e0::42";
  const destination = `tailscale://${userInfo().username}@[${tailnetIP}]:${port}`;
  const publicHostKey = await readFile(`${hostKey}.pub`, "utf8");
  await writeFile(known, [tailnetIP, "127.0.0.1"].map(host => `[${host}]:${port} ${publicHostKey}`).join(""), { mode: 0o600 });
  const serverConfig = join(root, "sshd_config");
  await writeFile(serverConfig, [
    `Port ${port}`, "ListenAddress 127.0.0.1", `HostKey ${hostKey}`, `PidFile ${root}/pid`,
    `AuthorizedKeysFile ${target}/.ssh/authorized_keys`, "StrictModes no", "UsePAM no",
    "KbdInteractiveAuthentication no", "PasswordAuthentication no", "AuthenticationMethods publickey",
    `AllowUsers ${userInfo().username}`, "DisableForwarding yes", "PermitTTY no",
    `SetEnv "HOME=${target}" "PATH=${path}" "PI_CODING_AGENT_DIR=${agent}"${
      managedRoot === undefined ? "" : ` "${MANAGED_ULW_FIXTURE_ROOT_ENV}=${managedRoot}"`}`,
  ].join("\n") + "\n");
  // Isolate the host-key store. The real client must use the enrolled port.
  await writeFile(join(bin, "ssh"), `#!/bin/sh\nexec "${ssh}" -o UserKnownHostsFile="${known}" -o GlobalKnownHostsFile=/dev/null -o UpdateHostKeys=no "$@"\n`,
    { mode: 0o700 });
  // Substitute only the tailnet byte pipe. OpenSSH still has to authenticate
  // the enrolled hostname and private key and run the actual restricted CLI.
  await writeFile(join(bin, "tailscale"), `#!/bin/sh
[ "$#" = 3 ] && [ "$1" = nc ] && [ "$2" = '${tailnetIP}' ] && [ "$3" = '${port}' ] || exit 1
exec nc 127.0.0.1 "$3"
`, { mode: 0o700 });
  const server = Bun.spawn([sshdPath, "-D", "-e", "-f", serverConfig], {
    env: env(target), stdin: "ignore", stdout: "ignore", stderr: "pipe",
  });
  const logs = createInterface({ input: Readable.fromWeb(server.stderr) });
  const ready = Promise.withResolvers<void>();
  logs.on("line", line => { if (line.includes("Server listening on 127.0.0.1")) ready.resolve(); });
  void server.exited.then(code => ready.reject(new Error(`Fixture sshd exited: ${code}`)));
  const oldPath = process.env.PATH;
  let owned: { socketPath: string; sessionFile: string; pid: number } | undefined, success = false;
  let live: HostConnection | undefined;
  try {
    await within(ready.promise, "loopback sshd");
    const add = ["worker", "add", destination, "--config", configPath];
    const invitation = cliJson(head, ...add);
    expect(invitation.status).toBe("pending");
    expect(cliJson(target, "worker", "init", "--head-key", invitation.publicKey, "--repo", checkout,
      "--trusted-repo", targetCurrent, "--capacity", "2")).toMatchObject({ status: "initialized", capacity: 2 });
    expect(cliJson(head, ...add, "--default", "--local-repo", workspace)).toMatchObject({ status: "verified", default: true });
    process.env.PATH = `${bin}:${path}`;
    const config = await loadConfig(configPath);
    const placement = await selectWorkerPlacement(config, workspace);
    if (!placement || !("repoId" in placement)) throw new Error("Approved default checkout did not select its ready worker");
    expect(cliJson(head, "worker", "list", "--config", configPath).workers)
      .toMatchObject([{ destination, workerId: placement.workerId, default: true }]);
    expect(cliJson(head, "worker", "doctor", destination, "--config", configPath)).toMatchObject({
      status: "ok", worker: { destination, workerId: placement.workerId }, live: { active: 0, available: 2 },
      workspace: { repoId: placement.repoId, revision: placement.revision, subdir: placement.subdir },
    });
    const reg = await lookupWorker(config.stateDir, placement);
    const ref: WorkerLaneRef = { laneId: "lane-ssh-qa", generation: 1, revision: placement.revision, repoId: placement.repoId, subdir: placement.subdir };
    const launch = { model: "socket-host-smoke/local", subagentConcurrency: 1 };
    const late = { ...ref, laneId: "lane-late-open" };
    const fresh = await workerProbe(reg, late);
    expect(fresh).toMatchObject({ memoryLaunchVersion: 1, socket: false, sessionFile: false, uncertain: false });
    expect(fresh.sealedGeneration).toBeUndefined();
    const sealed = await workerProbe(reg, late, true);
    expect(sealed).toMatchObject({ sealedGeneration: late.generation, socket: false });
    expect(sealed.memoryLaunchVersion).toBeUndefined();
    await expect(workerOpen(reg, late, launch)).rejects.toThrow("sealed");
    // A failure in native launch composition must not consume the sole slot
    // or leave a checkout claim when no session/owner has been started yet.
    const bad = { ...ref, laneId: "lane-preflight" };
    const settings = join(agent, "config.yml");
    const before = await readFile(settings);
    await writeFile(settings, JSON.stringify({ memory: { backend: "off" }, disabledProviders: nativeDisabledProviders }));
    await expect(workerOpen(reg, bad, launch)).rejects.toThrow("no Host was launched");
    expect(await workerProbe(reg, bad)).toMatchObject({ socket: false, sessionFile: false, uncertain: false });
    await writeFile(settings, before);
    const { pid } = await workerOpen(reg, ref, launch);
    owned = { ...remoteLanePaths(placement, ref.laneId), pid };
    expect(await workerOpen(reg, ref, launch)).toMatchObject({ pid });
    expect(await workerPlacementReady(reg, ref)).toBe(false); // Free machine slot, occupied physical checkout.
    await verifyCurrentWorker(config, reg, localCurrent, targetCurrent, workerText, git);
    expect(await readFile(join(localCurrent, "input.txt"), "utf8")).toBe("uncommitted on HEAD");
    await verifyNativeBridge({ ssh, known, port, worker: reg, ref, pid });
    live = await workerConnect(reg, ref);
    const first = await live.client.getState();
    expect(first).toMatchObject({ hostPid: pid, sessionFile: owned.sessionFile, loadedSuperkitPath: installedSuperkit,
      model: { provider: "socket-host-smoke", id: "local" } });
    expect(await live.request({ type: "prompt", message: "/help" })).toMatchObject({ success: false });
    expect(await live.request({ type: "get_state", unexpected: true })).toMatchObject({ success: false });
    await live.close();
    live = await workerConnect(reg, ref);
    expect(await live.client.getState()).toMatchObject({ hostPid: pid, sessionId: first.sessionId });
    const token = "round-trip-through-enrolled-worker", id = crypto.randomUUID();
    const recorded = Promise.withResolvers<void>();
    live.onFrame(frame => {
      if (frame.type === "prompt_result" && frame.id === id && frame.status === "completed") recorded.resolve();
    });
    expect(await live.request({ type: "prompt", message: `Record this ordinary remote turn: ${token}. ${memoryFixture.seed}` }, id))
      .toMatchObject({ success: true });
    await within(recorded.promise, "worker prompt result");
    expect(await readFile(owned.sessionFile, "utf8")).toContain(token);
    const seed = await live.request({ type: "get_entries" });
    assert(seed.success && seed.command === "get_entries", "No native journal for the non-opted-in worker");
    expect(nativeJournalDispatches(seed.data.entries).filter(call => call.name === "retain" && call.mode === "execute")
      .map(call => ({ ok: call.ok, args: call.args }))).toEqual([
      { ok: true, args: { items: [{ content: memoryFixture.unshared }] } },
    ]);
    expect(await live.request({ type: "get_worker_memory", after: 0 })).toMatchObject({ success: false });
    const askId = crypto.randomUUID(), answered = Promise.withResolvers<void>(), received = Promise.withResolvers<void>();
    const detach = live.onFrame(frame => {
      if (frame.type === "extension_ui_request" && frame.method === "ask" && typeof frame.id === "string") {
        received.resolve();
        live?.uiResponse(frame.id, { cancelled: true });
      }
      if (frame.type === "prompt_result" && frame.id === askId && frame.status === "completed") answered.resolve();
    });
    try {
      expect(await live.request({ type: "prompt", message: "Ask me to decide. [native-decision-cancel]" }, askId)).toMatchObject({ success: true });
      await within(Promise.all([received.promise, answered.promise]), "worker dialog and final result");
      expect(await readFile(owned.sessionFile, "utf8")).toContain("native-decision-cancel");
    } finally { detach(); }
    await expect(workerConnect(reg, { ...ref, generation: 2 })).rejects.toThrow();
    expect(await live.request({ type: "shutdown_host" })).toMatchObject({ success: true });
    await live.exited;
    const deadline = Date.now() + 10_000;
    for (;;) {
      const state = await workerProbe(reg, ref);
      if (!state.pidAlive && !state.ownerAlive && !state.socket && !state.uncertain) break;
      if (Date.now() > deadline) throw new Error("Native worker exit was not confirmed");
      await Bun.sleep(100);
    }
    // Exercise ordinary lane recovery under a group-sharing Linux umask.
    // Set it before the worker exec so the SDK journal creator inherits it.
    // Restore the generated forced command before the separate memory proof.
    const authorizedKeys = join(target, ".ssh", "authorized_keys");
    const original = process.platform === "linux" ? await readFile(authorizedKeys, "utf8") : undefined;
    try {
      if (original !== undefined) {
        const prefix = 'restrict,command="exec ';
        expect(original.trimEnd().split("\n")).toHaveLength(1);
        expect(original.startsWith(prefix)).toBe(true);
        await writeFile(authorizedKeys, original.replace(prefix, 'restrict,command="umask 0002; exec '));
      }
      const approved = reg.description.repos.find(repo => repo.cwd === targetCurrent && repo.currentWorkspace);
      assert.ok(approved);
      await verifyChatLane(config, placement.workerId, path, checkout,
        { repoId: approved.id, local: localCurrent, remote: targetCurrent }, installedSuperkit);
    } finally {
      if (original !== undefined) await writeFile(authorizedKeys, original);
    }

    // Use the same isolated sshd/worker enrollment and its ordinary umask, but
    // a clean HEAD home for the live in-process native memory binding.
    const memoryHome = join(head, "m");
    const memoryConfigPath = join(memoryHome, "config.json");
    await mkdir(join(memoryHome, "workers"), { recursive: true, mode: 0o700 });
    await copyFile(reg.identityFile!, join(memoryHome, "workers", basename(reg.identityFile!)));
    await writeFile(memoryConfigPath, JSON.stringify({
      ...config, stateDir: memoryHome, headCwd: workspace, remoteMemorySync: true, idleMs: 12_000,
      model: launch.model,
    }), { mode: 0o600 });
    expect(cliJson(memoryHome, "worker", "add", destination, "--config", memoryConfigPath, "--default", "--local-repo", workspace))
      .toMatchObject({ status: "verified", default: true });
    await verifyNativeWorkerMemory(await loadConfig(memoryConfigPath), {
      workerHome: target, workerCwd: checkout, workerId: placement.workerId, path: `${bin}:${path}`,
      managedUlwPath: installedSuperkit,
    });
    success = true;
  } finally {
    await live?.close();
    try {
      if (!success && owned && await Bun.file(owned.sessionFile).exists()) {
        const local = await HostConnection.connect(owned.socketPath).catch(() => undefined);
        if (local) try {
          const state = await local.client.getState();
          if (state.hostPid === owned.pid && state.sessionFile === owned.sessionFile) await local.request({ type: "shutdown_host" });
        } finally { await local.close(); }
      }
    } finally {
      if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath;
      server.kill(); await server.exited;
      if (success) await rm(root, { recursive: true });
      else console.error(`Private remote-worker fixture retained: ${root}`);
    }
  }
}, 180_000);

/** A direct worker reached through an ordinary SSH login and a client config alias:
 * no forced command or dedicated key. `prepare` sets up the worker account and returns
 * the checkouts that `worker init --direct` enrolls there; `verify` runs with the
 * registered worker and the head's PATH. */
async function withDirectWorker(options: {
  readonly initPaths?: true;
  readonly pathPlacement?: true;
  readonly nativeProfile?: true;
  readonly capacity?: number;
  readonly config?: (paths: { readonly head: string; readonly target: string }) => Record<string, unknown>;
  readonly prepare: (paths: { readonly head: string; readonly target: string; readonly agent: string; readonly repo: string;
    readonly git: (cwd: string, ...args: string[]) => void }) => Promise<string[]>;
  readonly verify: (worker: {
    readonly config: Config; readonly workerId: string; readonly path: string; readonly managedUlwPath: string;
  }) => Promise<void>;
}) {
  const { root: managedRoot, packagePath: managedUlwPath } = workerTestSuperkit();
  const root = await mkdtemp(join(await realpath("/tmp"), "owd-"));
  const target = join(root, "w"), head = join(root, "h"), bin = join(root, "bin");
  const repo = resolve(import.meta.dir, ".."), cli = join(repo, "src/cli.ts"), hostKey = join(root, "hostkey");
  const sshdPath = Bun.which("sshd") ?? "/usr/sbin/sshd", ssh = Bun.which("ssh");
  if (!ssh) throw new Error("OpenSSH client required");
  const omp = nativeTestArgv()[0];
  if (!omp) throw new Error("Stock OMP executable required");
  const path = [dirname(omp), dirname(process.execPath), "/usr/bin", "/bin", "/usr/sbin"].join(":");
  const env = (home: string) => ({ HOME: home, PATH: path, LC_ALL: "C", GIT_CONFIG_NOSYSTEM: "1",
    ...(managedRoot === undefined ? {} : { [MANAGED_ULW_FIXTURE_ROOT_ENV]: managedRoot }) });
  const run = (args: string[], home: string, search = path) => execFileSync(args[0]!, args.slice(1),
    { env: { ...env(home), PATH: search }, cwd: home, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 40_000 });
  const git = (cwd: string, ...args: string[]) => { run(["git", "-C", cwd, "-c", "core.hooksPath=/dev/null", ...args], root); };
  await Promise.all([target, head, bin].map(dir => mkdir(dir, { mode: 0o700 })));
  const agent = join(target, ".omp", "agent");
  await mkdir(agent, { recursive: true, mode: 0o700 });
  const repositories = await options.prepare({ head, target, agent, repo, git });

  const clientKey = join(root, "client");
  run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", hostKey], head);
  run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", clientKey], head);
  await mkdir(join(target, ".ssh"), { mode: 0o700 });
  // An ordinary login key: no restrict option and no forced command.
  const login = await readFile(`${clientKey}.pub`, "utf8");
  await writeFile(join(target, ".ssh", "authorized_keys"), login, { mode: 0o600 });
  const reservation = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = reservation.port;
  reservation.stop(true);
  const known = join(root, "known_hosts");
  await writeFile(known, `[127.0.0.1]:${port} ${login}`, { mode: 0o600 });
  const serverConfig = join(root, "sshd_config");
  await writeFile(serverConfig, [
    `Port ${port}`, "ListenAddress 127.0.0.1", `HostKey ${hostKey}`, `PidFile ${root}/pid`,
    `AuthorizedKeysFile ${target}/.ssh/authorized_keys`, "StrictModes no", "UsePAM no",
    "KbdInteractiveAuthentication no", "PasswordAuthentication no", "AuthenticationMethods publickey",
    `AllowUsers ${userInfo().username}`, "DisableForwarding yes", "PermitTTY no",
    `SetEnv "HOME=${target}" "PATH=${path}"${
      managedRoot === undefined ? "" : ` "${MANAGED_ULW_FIXTURE_ROOT_ENV}=${managedRoot}"`}`,
  ].join("\n") + "\n");
  // The operator's own client configuration names the worker by an alias.
  const clientConfig = join(root, "ssh_config");
  await writeFile(clientConfig, [
    "Host direct-fixture", "  HostName 127.0.0.1", `  Port ${port}`, `  User ${userInfo().username}`,
    `  IdentityFile ${clientKey}`, "  IdentitiesOnly yes", "  IdentityAgent none",
    "  NoHostAuthenticationForLocalhost yes",
    `  UserKnownHostsFile ${known}`, "  GlobalKnownHostsFile /dev/null", "  UpdateHostKeys no",
  ].join("\n") + "\n", { mode: 0o600 });
  await writeFile(join(bin, "ssh"), `#!/bin/sh\nexec "${ssh}" -F "${clientConfig}" "$@"\n`, { mode: 0o700 });
  const server = Bun.spawn([sshdPath, "-D", "-e", "-f", serverConfig], { env: { HOME: target, PATH: path }, stdin: "ignore", stdout: "ignore", stderr: "pipe" });
  const logs = createInterface({ input: Readable.fromWeb(server.stderr) });
  const ready = Promise.withResolvers<void>();
  logs.on("line", line => { if (line.includes("Server listening on 127.0.0.1")) ready.resolve(); });
  void server.exited.then(code => ready.reject(new Error(`Fixture sshd exited: ${code}`)));

  const configPath = join(head, "config.local.json");
  await writeFile(configPath, JSON.stringify({ stateDir: head, headCwd: head, command: [omp], maxHosts: 2, maxSubagents: 2,
    idleMs: 3_600_000, discord: { tokenEnv: "UNUSED_SSH_TEST_TOKEN", ownerId: "1", allowedGuildIds: ["3"], allowedChannelIds: ["4"] },
    ...options.config?.({ head, target }) }), { mode: 0o600 });
  const oldPath = process.env.PATH;
  let success = false;
  try {
    await within(ready.promise, "loopback sshd");
    if (repositories.length || options.pathPlacement) {
      const init = JSON.parse(run([process.execPath, "--no-env-file", cli, "worker", "init", "--direct",
        ...(options.pathPlacement ? ["--allow-paths", "--capacity", String(options.capacity ?? 2)] : []),
        ...(options.nativeProfile ? ["--native-profile"] : []),
        ...repositories.flatMap(repository => ["--repo", repository])], target));
      expect(init).toMatchObject({ status: "initialized", transport: "direct" });
      expect(init.nativeProfile).toBe(options.nativeProfile);
    }
    const command = `${process.execPath} --no-env-file ${cli}`;
    const add = (initPaths: boolean = options.initPaths === true, remote = options.initPaths ? `exec ${command}` : command,
      capacity = options.initPaths ? options.capacity : undefined) => JSON.parse(run([process.execPath, "--no-env-file", cli, "worker", "add", "direct-fixture",
      "--direct", ...(initPaths ? ["--init-paths", ...(capacity === undefined ? [] : ["--capacity", String(capacity)])] : []),
      "--remote-command", remote,
      "--config", configPath], head, `${bin}:${path}`));
    expect(add).toThrow(options.initPaths ? "Direct worker initialization was not verified" : "Direct worker could not be verified");
    const policy = join(target, ".omp-sa-worker", "direct", "policy.json");
    if (options.initPaths) await expect(stat(policy)).rejects.toMatchObject({ code: "ENOENT" });
    await writeFile(known, `[127.0.0.1]:${port} ${await readFile(`${hostKey}.pub`, "utf8")}`);
    if (options.initPaths) {
      expect(() => add(false)).toThrow("Direct worker could not be verified");
      await expect(stat(policy)).rejects.toMatchObject({ code: "ENOENT" });
    } else if ((!options.pathPlacement && repositories.length)
      || (options.nativeProfile && options.capacity === 1 && !repositories.length)) {
      const before = await readFile(policy);
      expect(() => add(true, `cd "${target}"; ${command}`)).toThrow("initialization was not verified");
      expect(await readFile(policy)).toEqual(before);
      await expect(stat(join(head, "workers", "verified.json"))).rejects.toMatchObject({ code: "ENOENT" });
    }
    const verified = add();
    expect(verified).toMatchObject({ status: "verified", description: { transport: "direct", stateDir: join(target, ".omp-sa-worker", "direct") } });
    if (options.initPaths) {
      expect(verified.description).toMatchObject({ pathPlacement: true, repos: [], capacity: options.capacity ?? 1 });
      const before = await stat(policy, { bigint: true });
      expect(add()).toEqual(verified);
      expect(() => add(true, `exec ${command}`, (options.capacity ?? 1) + 1)).toThrow("capacity differs");
      expect(await stat(policy, { bigint: true })).toMatchObject({ ino: before.ino, mtimeNs: before.mtimeNs });
    } else if (options.pathPlacement) {
      expect(verified.description.capacity).toBe(options.capacity ?? 2);
    } else if (!options.pathPlacement && repositories.length) {
      const before = await readFile(policy);
      expect(() => add(true)).toThrow("initialization would not replace it");
      expect(await readFile(policy)).toEqual(before);
    }
    expect(await readFile(join(target, ".ssh", "authorized_keys"), "utf8")).toBe(login);
    process.env.PATH = `${bin}:${path}`;
    await options.verify({ config: await loadConfig(configPath), workerId: verified.description.workerId, path, managedUlwPath });
    success = true;
  } finally {
    if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath;
    server.kill(); await server.exited;
    if (success) await rm(root, { recursive: true });
    else console.error(`Private direct-worker fixture retained: ${root}`);
  }
}

/** Real head controller + stock OMP: an explicitly placed direct lane delivers its
 * result, exits cleanly, and reopens the same native session on the next request. */
async function verifyDirectLane(config: Config, workerId: string, path: string, options: {
  readonly placement?: NonNullable<Parameters<Superagent["startLane"]>[0]["placement"]>; readonly workerCwd: string;
  readonly managedUlwPath: string;
  readonly cwd?: string;
  readonly requestedDirectory?: string;
}) {
  const model = { provider: "socket-host-smoke", id: "local" };
  const provider = resolve(import.meta.dir, "fixtures/native-extension.ts");
  const agent = join(config.stateDir, ".omp/agent");
  await mkdir(agent, { recursive: true, mode: 0o700 });
  await writeFile(join(agent, "config.yml"), JSON.stringify({ ...offlineMnemopi, disabledProviders: nativeDisabledProviders }));
  const main = hostPaths(config, "main");
  const store = new Store(join(config.stateDir, "coordination.sqlite"));
  const messenger = new DecisionParityMessenger();
  const errors: unknown[] = [];
  const runtime = new Superagent(config, store, messenger, resolve(import.meta.dir, "../src/lane-extension.ts"), error => errors.push(error));
  const route = { platform: "discord" as const, accountId: "2", authorityId: "1", guildId: "3", channelId: "4", threadId: "60" };
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aD1sAAAAASUVORK5CYII=", "base64");
  const attachment = { id: "91", name: "picture.png", size: png.length,
    url: "https://cdn.discordapp.com/attachments/4/91/picture.png?signature=private-direct-image" };
  Object.assign(messenger, {
    openAttachment: (batch: InboundAttachmentBatch, signal: AbortSignal) => fixtureAttachmentSpool(config.stateDir, batch, signal,
      async (source, requested) => {
        expect(source).toMatchObject(route);
        expect(requested.url).toBe(attachment.url);
        return new Response(png);
      }),
  });
  const wait = async (predicate: () => boolean, message: string) => {
    const deadline = Date.now() + 35_000;
    while (!predicate()) {
      if (errors.length) throw new AggregateError(errors, message);
      if (Date.now() >= deadline) throw new Error(message);
      await Bun.sleep(25);
    }
  };
  const submit = async (id: string, text: string, attachments: Inbound["attachments"] = []) => {
    const sourceId = `discord:${route.accountId}:${id}:original`;
    await messenger.deliver({ route, id: sourceId, messageId: id, receivedAt: Date.now(), text, attachments });
    await wait(() => store.input(sourceId)?.state === "done", `Head did not settle input ${id}`);
    return sourceId;
  };
  let ownedHead: HostConnection | undefined;
  try {
    await Promise.all([dirname(main.socketPath), dirname(main.logPath), dirname(main.sessionFile)]
      .map(dir => mkdir(dir, { recursive: true, mode: 0o700 })));
    await startHost({ ...main, command: config.command, cwd: config.headCwd, extensionPath: provider,
      env: { HOME: config.stateDir, PATH: path, PI_CODING_AGENT_DIR: agent }, managedUlwPath: options.managedUlwPath,
      model: `${model.provider}/${model.id}`, subagentConcurrency: 1 });
    ownedHead = await HostConnection.connect(main.socketPath);
    await runtime.start();
    messenger.setThread({ route, title: "Direct worker QA", archived: false, requiresTag: false, availableTags: [], appliedTags: [] });
    const sourceId = await submit("201", options.requestedDirectory
      ? `/head worker-path: ${workerId} ${options.requestedDirectory}\nWork on this directory.` : "/head Work on the direct worker.");
    const lane = await runtime.startLane({ sourceId, title: "Direct worker QA", cwd: options.cwd ?? config.headCwd, model,
      modelReason: "Use the offline native fixture.", kickoff: "Opening the lane on the direct worker.", placement: options.placement });
    expect(lane.remote?.workerId).toBe(workerId);
    await wait(() => messenger.sent.some(output => output.sourceId === `report:handoff:${sourceId}:lane`), "Missing direct worker result");
    const first = store.lane(lane.id);
    if (!first?.sessionId || !first.pid || !first.remote) throw new Error("Direct lane did not reach its native worker");
    expect(await readFile(first.sessionFile, "utf8")).toContain(`"cwd":${JSON.stringify(options.workerCwd)}`);

    const registration = await lookupWorker(config.stateDir, first.remote);
    const ref = workerRef(first);
    if (!registration.description.pathPlacement)
      await expect(workerAllocateEmpty(registration, lane.id)).rejects.toThrow("did not authorize direct path placement");
    if ("directory" in ref && options.requestedDirectory === "--empty") {
      expect(await readdir(options.workerCwd)).toEqual([]);
      await writeFile(join(options.workerCwd, "keep.txt"), "Retain this workspace across attempts.\n");
      expect((await workerAllocateEmpty(registration, lane.id)).directory).toEqual(ref.directory);
      await expect(workerDescribeDirectory(registration, options.workerCwd)).rejects.toThrow("ordinary worker path");
      await expect(workerOpen(registration, { ...ref, laneId: "lane-wrong-owner" }, { subagentConcurrency: 1 }))
        .rejects.toThrow("belongs to another lane");
      const [second, third] = await Promise.all([
        workerAllocateEmpty(registration, "lane-independent-second"),
        workerAllocateEmpty(registration, "lane-independent-third"),
      ]);
      expect(new Set([ref.directory.cwd, second.directory.cwd, third.directory.cwd]).size).toBe(3);
      expect(await readdir(second.directory.cwd)).toEqual([]);
      expect(await readdir(third.directory.cwd)).toEqual([]);
      const unreceipted = join(dirname(options.workerCwd), "lane-unreceipted");
      await mkdir(unreceipted, { mode: 0o700 });
      await expect(workerAllocateEmpty(registration, "lane-unreceipted")).rejects.toThrow("no verified allocation");
      expect(await readdir(unreceipted)).toEqual([]);
    } else if ("directory" in ref) {
      const nested = join(options.workerCwd, "nested");
      await mkdir(nested, { mode: 0o700 });
      expect(await workerDescribeDirectory(registration, nested)).toMatchObject({
        checkoutBusy: true, active: 1, capacity: registration.description.capacity,
      });
    }
    await shutdownFixture(await workerConnect(registration, ref));
    await wait(() => store.lane(lane.id)?.runtimeState === "unloaded", "Head did not verify the direct worker exit");
    expect(await workerProbe(registration, ref)).toMatchObject({ exitGeneration: ref.generation, sessionId: first.sessionId, uncertain: false });

    if (options.requestedDirectory) {
      assert.ok("directory" in ref);
      const parkedDirectory = `${options.workerCwd}-original`;
      await rename(options.workerCwd, parkedDirectory);
      try {
        await mkdir(options.workerCwd, { mode: 0o700 });
        await expect(workerPlacementReady(registration, ref)).resolves.toBe(false);
        await expect(workerOpen(registration, { ...ref, generation: ref.generation + 1 }, { subagentConcurrency: 1 }))
          .rejects.toThrow("physical binding");
        if (options.requestedDirectory === "--empty")
          await expect(workerAllocateEmpty(registration, lane.id)).rejects.toThrow("physical binding");
      } finally {
        await rm(options.workerCwd, { recursive: true, force: true });
        await rename(parkedDirectory, options.workerCwd);
      }
    }
    if (options.requestedDirectory === "--empty") {
      execFileSync("/usr/bin/git", ["-C", options.workerCwd, "init", "-q"]);
      expect(await workerProbe(registration, ref)).toMatchObject({
        exitGeneration: ref.generation, sessionId: first.sessionId, reopenActive: 0, uncertain: false,
      });
    }
    const nextSourceId = await submit("202", "/head Continue there with this image.", [attachment]);
    const handoff = `handoff:${nextSourceId}:${lane.id}`;
    await runtime.messageLane(lane.id, "Continue on the same direct worker.", nextSourceId);
    await wait(() => messenger.sent.some(output => output.sourceId === `report:${handoff}`), "Missing direct follow-up after reopen");
    expect(store.lane(lane.id)).toMatchObject({ sessionId: first.sessionId, generation: first.generation + 1, remote: first.remote });
    if (options.requestedDirectory === "--empty") {
      expect(await readFile(join(options.workerCwd, "keep.txt"), "utf8")).toBe("Retain this workspace across attempts.\n");
      const reopened = store.lane(lane.id);
      assert.ok(reopened);
      const current = await workerConnect(registration, workerRef(reopened));
      try {
        const metadata = await stat(join(options.workerCwd, ".git"), { bigint: true });
        expect((await current.client.getState()).workerCheckoutProof)
          .toMatchObject({ git: { gitMetadataIdentity: `${metadata.dev}:${metadata.ino}` } });
      } finally { await current.close(); }
    }
    const transcript = await readFile(first.sessionFile, "utf8");
    const input = parseSessionEntries(transcript).flatMap(entry =>
      entry.type === "message" && entry.message.role === "user" && Array.isArray(entry.message.content)
        && entry.message.content.some(block => block.type === "text" && block.text.includes(`Request ID: ${handoff}\n`))
        ? [entry.message.content] : []);
    expect(input).toHaveLength(1);
    const images = input[0]?.filter(block => block.type === "image");
    // Stock OMP may normalize the inline image; the staged file retains the original bytes.
    expect(images).toEqual([expect.objectContaining({
      mimeType: expect.stringMatching(/^image\/(?:png|webp)$/u), data: expect.any(String),
    })]);
    assert.ok(images?.[0]?.data.length, "Stock OMP did not persist any inline image data");
    const staged = nativeUserText(transcript).find(text => text.includes(`Request ID: ${handoff}\n`))
      ?.match(/^Attachment file 1: (".*")$/mu)?.[1];
    assert.ok(staged, "No verified worker attachment path in the admitted native input");
    const file: unknown = JSON.parse(staged);
    assert.ok(typeof file === "string" && dirname(dirname(file)) === join(dirname(first.sessionFile), "attachments"));
    expect(await readFile(file)).toEqual(png);
    expect(transcript).not.toContain(attachment.url);
  } finally {
    const lanes = store.lanes();
    try {
      await runtime.stop();
      for (const lane of lanes) {
        if (!lane.remote || !lane.pid) continue;
        await shutdownFixture(await workerConnect(await lookupWorker(config.stateDir, lane.remote), workerRef(lane)));
      }
    } finally {
      if (ownedHead) await shutdownFixture(ownedHead);
      store.close();
    }
  }
}

sshTest("a direct worker serves an enrolled checkout over an ordinary SSH alias without a forced command", async () => {
  const origin = "https://example.invalid/worker/direct.git";
  let workspace = "", checkout = "";
  await withDirectWorker({
    async prepare({ head, target, agent, repo, git }) {
      workspace = join(head, "project");
      checkout = join(target, "project");
      await mkdir(workspace);
      git(workspace, "init", "-q");
      await writeFile(join(workspace, "input.txt"), "pinned contents\n");
      git(workspace, "add", "input.txt");
      git(workspace, "-c", "user.name=Direct fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Fixture input");
      git(workspace, "remote", "add", "origin", origin);
      git(target, "clone", "-q", "--local", "--no-hardlinks", workspace, checkout);
      git(checkout, "remote", "set-url", "origin", origin);
      // The worker keeps the enrolled checkouts' isolated profile: only listed extension modules load.
      await writeFile(join(agent, "config.yml"), JSON.stringify({ ...offlineMnemopi, models: { offline: true },
        disabledProviders: nativeDisabledProviders }), { mode: 0o600 });
      await writeFile(join(agent, "worker-extensions.json"), JSON.stringify([join(repo, "test/fixtures/native-extension.ts")]), { mode: 0o600 });
      return [checkout];
    },
    config: () => ({ headCwd: workspace }),
    verify: ({ config, workerId, path, managedUlwPath }) => verifyDirectLane(config, workerId, path,
      { placement: { worker: workerId }, workerCwd: checkout, managedUlwPath }),
  });
}, 180_000);

sshTest("HEAD initializes and verifies a new direct worker and runs an owner-selected non-Git folder", async () => {
  const requestedDirectory = "~/worker notes";
  let workerCwd = "";
  await withDirectWorker({
    initPaths: true,
    async prepare({ target, agent, repo }) {
      workerCwd = join(target, "worker notes");
      await mkdir(workerCwd, { mode: 0o700 });
      await writeFile(join(workerCwd, "notes.txt"), "Already on this worker.\n");
      await writeFile(join(agent, "config.yml"), JSON.stringify({ ...offlineMnemopi, models: { offline: true },
        disabledProviders: nativeDisabledProviders }), { mode: 0o600 });
      await writeFile(join(agent, "worker-extensions.json"), JSON.stringify([join(repo, "test/fixtures/native-extension.ts")]), { mode: 0o600 });
      return [];
    },
    async verify({ config, workerId, path, managedUlwPath }) {
      await verifyDirectLane(config, workerId, path, { workerCwd, requestedDirectory, managedUlwPath });
      expect(await readFile(join(workerCwd, "notes.txt"), "utf8")).toBe("Already on this worker.\n");
    },
  });
}, 60_000);

sshTest("an owner can open and reopen a fresh remote empty workspace for the exact lane", async () => {
  const openingInput = "handoff:discord:2:201:original:lane";
  const laneId = `lane-${createHash("sha256").update(openingInput).digest("hex").slice(0, 24)}`;
  let workerCwd = "";
  await withDirectWorker({
    initPaths: true,
    async prepare({ target, agent, repo }) {
      workerCwd = join(target, ".omp-sa-workspaces", laneId);
      await writeFile(join(agent, "config.yml"), JSON.stringify({ ...offlineMnemopi, models: { offline: true },
        disabledProviders: nativeDisabledProviders }), { mode: 0o600 });
      await writeFile(join(agent, "worker-extensions.json"), JSON.stringify([join(repo, "test/fixtures/native-extension.ts")]), { mode: 0o600 });
      return [];
    },
    async verify({ config, workerId, path, managedUlwPath }) {
      await expect(stat(workerCwd)).rejects.toMatchObject({ code: "ENOENT" });
      await verifyDirectLane(config, workerId, path, { workerCwd, requestedDirectory: "--empty", managedUlwPath });
    },
  });
}, 60_000);

sshTest("opt-in direct SSH opens a non-Git directory, refuses its replacement, and reopens its original session", async () => {
  const requested = "~/worker notes";
  let cwd = "", primary = "", linked = "", revision = "";
  await withDirectWorker({
    pathPlacement: true,
    async prepare({ target, agent, repo, git }) {
      cwd = join(target, "worker notes");
      await mkdir(cwd, { mode: 0o700 });
      primary = join(target, "git projects", "local git");
      linked = join(target, "linked git");
      await mkdir(primary, { mode: 0o700, recursive: true });
      git(primary, "init", "-q");
      git(primary, "remote", "add", "origin", "https://example.invalid/worker/path-metadata.git");
      git(primary, "-c", "user.name=Direct fixture", "-c", "user.email=fixture@example.invalid",
        "commit", "--allow-empty", "-qm", "Initial");
      git(primary, "worktree", "add", "--detach", linked, "HEAD");
      const scratch = join(target, "originless git");
      await mkdir(scratch, { mode: 0o700 });
      git(scratch, "init", "-q");
      git(scratch, "-c", "user.name=Direct fixture", "-c", "user.email=fixture@example.invalid",
        "commit", "--allow-empty", "-qm", "Initial");
      git(scratch, "worktree", "add", "--detach", join(target, "originless linked"), "HEAD");
      await writeFile(join(target, "originless linked", "untracked.txt"), "Keep this untracked file.\n");
      revision = execFileSync("/usr/bin/git", ["-C", primary, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
      await writeFile(join(linked, "untracked.txt"), "An unregistered worker checkout has local changes.\n");
      await writeFile(join(agent, "config.yml"), JSON.stringify({ ...offlineMnemopi, models: { offline: true },
        disabledProviders: nativeDisabledProviders }), { mode: 0o600 });
      await writeFile(join(agent, "worker-extensions.json"), JSON.stringify([join(repo, "test/fixtures/native-extension.ts")]), { mode: 0o600 });
      return [primary];
    },
    async verify({ config, workerId, path, managedUlwPath }) {
      const remote = await selectWorkerPlacement(config, config.headCwd, { worker: workerId, workerDirectory: requested });
      assert.ok(remote && "directory" in remote);
      const reg = await lookupWorker(config.stateDir, remote);
      await verifyDirectLane(config, workerId, path, {
        placement: { worker: workerId }, workerCwd: cwd, requestedDirectory: requested, managedUlwPath,
      });
      expect((await workerDescribeDirectory(reg, "~/originless linked")).directory.cwd)
        .toBe(join(dirname(cwd), "originless linked"));

      const layout = await workerDescribeDirectory(reg, "~/linked git");
      expect(layout.directory.cwd).toBe(linked);
      const ref = { laneId: "lane-linked-directory", generation: 1, directory: layout.directory };
      const approved = reg.description.repos.find(project => project.cwd === primary);
      assert.ok(approved);
      const exact = { repoId: approved.id, revision, subdir: "" };
      await workerOpen(reg, ref, { model: "socket-host-smoke/local", subagentConcurrency: 1 });
      const host = await workerConnect(reg, ref);
      const marker = join(linked, ".git");
      const original = await readFile(marker);
      try {
        const metadata = /^gitdir: (.+)\n$/u.exec(original.toString("utf8"))?.[1];
        assert.ok(metadata, "Expected the fixture's own linked Git metadata");
        const { dev, ino } = await stat(resolve(linked, metadata), { bigint: true });
        const state = await host.client.getState();
        expect(state.workerCheckoutProof).toMatchObject({ directoryIdentity: ref.directory.identity,
          git: { gitMetadataIdentity: `${dev}:${ino}` } });
        expect(await workerDescribe(reg, exact)).toMatchObject({ checkoutBusy: true, active: 1 });
        const configFile = join(primary, ".git", "config");
        const originalConfig = await readFile(configFile);
        const refused = { success: false, code: "worker_checkout_unverified" };
        try {
          execFileSync("/usr/bin/git", ["config", "--file", configFile, "core.worktree", cwd]);
          await expect(workerConnect(reg, ref)).rejects.toThrow();
          expect(await host.request({ type: "prompt", message: "Do not use the redirected worktree." })).toMatchObject(refused);
        } finally {
          await writeFile(configFile, originalConfig);
        }
        await writeFile(marker, `gitdir: ${join(primary, ".git")}\n`);
        await expect(workerConnect(reg, ref)).rejects.toThrow();
        expect(await host.request({ type: "prompt", message: "Do not use the replacement metadata." })).toMatchObject(refused);
        expect(await host.request({ type: "goal", op: "resume" })).toMatchObject(refused);
      } finally {
        await writeFile(marker, original);
        await shutdownFixture(host);
      }
      // Only the exact checkout's readiness inspection reaps this exited path lane.
      const after = await workerDescribe(reg, exact);
      expect(after.active).toBe(0);
      expect(after.checkoutBusy).toBeUndefined();

      const group = (await workerDescribeDirectory(reg, "~/git projects")).directory;
      const parentRef = { laneId: "lane-enrolled-parent", generation: 1, directory: group };
      const launch = { model: "socket-host-smoke/local", subagentConcurrency: 1 };
      const runAndExit = async (ref: WorkerLaneRef) => {
        await workerOpen(reg, ref, launch);
        await shutdownFixture(await workerConnect(reg, ref));
      };
      await runAndExit(parentRef);
      expect(await workerDescribe(reg, exact)).toMatchObject({ active: 0 });
      const parentExit = await workerProbe(reg, parentRef);
      expect(parentExit).toMatchObject({ exitGeneration: 1, reopenActive: 0, uncertain: false });
      // A different lane on the same directory exits while neither controller is
      // observing it. The old pinned lane's probe can retire the competing lease.
      await runAndExit({ ...parentRef, laneId: "lane-enrolled-parent-other" });
      expect(await workerProbe(reg, parentRef)).toMatchObject({
        sessionId: parentExit.sessionId, exitGeneration: 1, reopenActive: 0, uncertain: false,
      });
    },
  });
}, 180_000);

sshTest("direct path-only SSH bootstrap runs two disjoint lanes and recovers their capacity", async () => {
  let selected = "";
  await withDirectWorker({
    initPaths: true,
    capacity: 2,
    async prepare({ target, agent, repo }) {
      selected = join(target, "notes");
      await mkdir(selected, { mode: 0o700 });
      await mkdir(join(target, "other"), { mode: 0o700 });
      await writeFile(join(agent, "config.yml"), JSON.stringify({ ...offlineMnemopi, models: { offline: true },
        disabledProviders: nativeDisabledProviders }), { mode: 0o600 });
      await writeFile(join(agent, "worker-extensions.json"), JSON.stringify([join(repo, "test/fixtures/native-extension.ts")]), { mode: 0o600 });
      return [];
    },
    async verify({ config, workerId }) {
      const remote = await selectWorkerPlacement(config, config.headCwd, { worker: workerId, workerDirectory: "~/notes" });
      assert.ok(remote && "directory" in remote);
      const reg = await lookupWorker(config.stateDir, remote);
      const notes = await workerDescribeDirectory(reg, "~/notes");
      expect(notes.directory.cwd).toBe(selected);
      expect(reg.description.repos).toEqual([]);
      const first = { laneId: "lane-path-capacity-notes", generation: 1, directory: notes.directory };
      const launch = { model: "socket-host-smoke/local", subagentConcurrency: 1 };
      await workerOpen(reg, first, launch);
      const initial = await workerConnect(reg, first);
      try {
        const available = await workerDescribeDirectory(reg, "~/other");
        expect(available).toMatchObject({ capacity: 2, active: 1 });
        const disjoint = { laneId: "lane-path-capacity-other", generation: 1, directory: available.directory };
        await workerOpen(reg, disjoint, launch);
        const second = await workerConnect(reg, disjoint);
        try {
          expect(await workerDescribeDirectory(reg, "~/other")).toMatchObject({ capacity: 2, active: 2, checkoutBusy: true });
        } finally { await shutdownFixture(second); }
      } finally {
        await shutdownFixture(initial);
      }
      const ready = await workerDescribeDirectory(reg, "~/other");
      expect(ready).toMatchObject({ capacity: 2, active: 0 });
      expect(await workerProbe(reg, first)).toMatchObject({ exitGeneration: 1, reopenActive: 0, uncertain: false });
    },
  });
}, 60_000);

sshTest("direct path bootstrap refuses an existing native profile even with a compound SSH command", async () => {
  await withDirectWorker({
    pathPlacement: true, nativeProfile: true, capacity: 1,
    async prepare({ target }) {
      await mkdir(join(target, "notes"));
      return [];
    },
    async verify({ config, workerId }) {
      const remote = await selectWorkerPlacement(config, config.headCwd, { worker: workerId, workerDirectory: "~/notes" });
      expect(remote?.workerId).toBe(workerId);
    },
  });
}, 30_000);

sshTest("explicit direct path SSH loads stock project dotenv and extensions on the original native session", async () => {
  let cwd = "", exactCwd = "", revision = "";
  await withDirectWorker({
    pathPlacement: true,
    nativeProfile: true,
    async prepare({ target, agent, repo, git }) {
      cwd = join(target, "notes");
      exactCwd = join(target, "exact");
      await mkdir(join(cwd, ".omp", "extensions"), { recursive: true, mode: 0o700 });
      await mkdir(exactCwd, { mode: 0o700 });
      git(exactCwd, "init", "-q");
      git(exactCwd, "remote", "add", "origin", "https://example.invalid/worker/exact-profile.git");
      await writeFile(join(exactCwd, ".gitignore"), ".env\n");
      git(exactCwd, "add", ".gitignore");
      git(exactCwd, "-c", "user.name=Direct fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Fixture");
      revision = execFileSync("/usr/bin/git", ["-C", exactCwd, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
      await writeFile(join(exactCwd, ".env"), "OMP_SA_NATIVE_PROJECT_FIXTURE=not-enabled\n");
      await writeFile(join(agent, "config.yml"), JSON.stringify({ ...offlineMnemopi, models: { offline: true },
        disabledProviders: nativeDisabledProviders, extensions: [join(repo, "test/fixtures/native-extension.ts")],
        modelRoles: { judge: "fixture/account-judge" } }), { mode: 0o600 });
      await writeFile(join(cwd, ".omp", "config.yml"), JSON.stringify({
        modelRoles: { search: "fixture/project-search" },
      }), { mode: 0o600 });
      await writeFile(join(cwd, ".omp", "extensions", "project.ts"), `
        import { appendFileSync } from "node:fs";
        export default pi => pi.on("session_start", (_event, ctx) => {
          if (ctx.agent.kind === "main") appendFileSync(${JSON.stringify(join(cwd, "native-observations"))},
            JSON.stringify({ pid: process.pid, id: ctx.sessionManager.getSessionId(), dotenv: process.env.OMP_SA_NATIVE_PROJECT_FIXTURE,
              hasProjectKey: process.env.OPENAI_API_KEY === "synthetic-project-credential" }) + "\\n");
        });
      `, { mode: 0o600 });
      await writeFile(join(cwd, ".env"), "OMP_SA_NATIVE_PROJECT_FIXTURE=first\n");
      return [exactCwd];
    },
    async verify({ config, workerId }) {
      const remote = await selectWorkerPlacement(config, config.headCwd, { worker: workerId, workerDirectory: "~/notes" });
      assert.ok(remote && "directory" in remote);
      const reg = await lookupWorker(config.stateDir, remote);
      const launch = { model: "socket-host-smoke/local", subagentConcurrency: 1 };
      const enrolled = reg.description.repos.find(project => project.cwd === exactCwd);
      assert.ok(enrolled);
      await expect(workerOpen(reg, {
        laneId: "lane-native-profile-exact", generation: 1, repoId: enrolled.id, revision, subdir: "",
      }, launch)).rejects.toThrow("project configuration (.env)");
      const dotenv = join(cwd, ".env");
      await writeFile(dotenv, "PI_CONFIG_FILES=alternate.yml\n");
      await writeFile(join(cwd, "alternate.yml"), "memory:\n  backend: off\n");
      await expect(workerOpen(reg, {
        laneId: "lane-native-profile-redirect", generation: 1, directory: remote.directory,
      }, launch)).rejects.toThrow("dotenv cannot change managed bootstrap inputs");
      await writeFile(dotenv, "OMP_SA_NATIVE_PROJECT_FIXTURE=first\nOPENAI_API_KEY=synthetic-project-credential\n");
      const first = { laneId: "lane-native-profile-notes", generation: 1, directory: remote.directory };
      await workerOpen(reg, first, launch);
      const host = await workerConnect(reg, first);
      let initial;
      try {
        initial = await host.client.getState();
        expect(initial).toMatchObject({ laneModelAvailable: { provider: "socket-host-smoke", id: "local" },
          modelSettings: { modelRoles: { judge: "fixture/account-judge", search: "fixture/project-search" } } });
        const id = crypto.randomUUID();
        const completed = Promise.withResolvers<void>();
        host.onFrame(frame => {
          if (frame.type === "prompt_result" && frame.id === id && frame.status === "completed") completed.resolve();
        });
        expect(await host.request({ type: "prompt", message: "Run the opted-in native session." }, id))
          .toMatchObject({ success: true });
        await within(completed.promise, "native profile first prompt");
      } finally { await shutdownFixture(host); }
      expect(await workerProbe(reg, first)).toMatchObject({ exitGeneration: 1, sessionId: initial.sessionId });
      await writeFile(dotenv, "OMP_SA_NATIVE_PROJECT_FIXTURE=second\n");
      const next = { ...first, generation: 2 };
      await workerOpen(reg, next, launch);
      const reopened = await workerConnect(reg, next);
      try {
        const state = await reopened.client.getState();
        expect(state.sessionId).toBe(initial.sessionId);
        expect((await readFile(join(cwd, "native-observations"), "utf8")).trim().split("\n").map(line => JSON.parse(line)))
          .toEqual([{ pid: initial.hostPid, id: initial.sessionId, dotenv: "first", hasProjectKey: true },
            { pid: state.hostPid, id: initial.sessionId, dotenv: "second", hasProjectKey: false }]);
      } finally { await shutdownFixture(reopened); }
      const projectConfig = join(cwd, ".omp", "config.yml");
      const projectSettings = JSON.parse(await readFile(projectConfig, "utf8"));
      await writeFile(projectConfig, JSON.stringify({ ...projectSettings, memory: { backend: "off" } }));
      const disabled = { ...first, laneId: "lane-native-profile-memory-off" };
      await expect(workerOpen(reg, disabled, launch)).rejects.toThrow();
      await expect(workerProbe(reg, disabled)).rejects.toThrow("the original journal remains unverified and cannot reopen");
      await expect(workerConnect(reg, disabled)).rejects.toThrow();
    },
  });
}, 120_000);

sshTest("direct directory SSH syncs explicit project facts across different Git revisions and native reopen", async () => {
  let workerHome = "", workerCwd = "", headCwd = "", advanceWorker = () => {};
  let changeOrigin: (changed: boolean) => void;
  const networkOrigin = "https://example.invalid/worker/project-facts.git";
  const initProject = async (cwd: string, git: (cwd: string, ...args: string[]) => void, tag: string) => {
    await mkdir(join(cwd, "docs"), { mode: 0o700, recursive: true });
    git(cwd, "init", "-q");
    git(cwd, "remote", "add", "origin", networkOrigin);
    await writeFile(join(cwd, "docs", "notes.txt"), `${tag}\n`);
    git(cwd, "add", "docs/notes.txt");
    git(cwd, "-c", "user.name=Memory fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", tag);
  };
  await withDirectWorker({
    pathPlacement: true,
    nativeProfile: true,
    config: () => ({ headCwd, remoteMemorySync: true, idleMs: 12_000 }),
    async prepare({ target, head, agent, repo, git }) {
      workerHome = target;
      const workerRoot = join(target, "project"), headRoot = join(head, "project");
      await initProject(workerRoot, git, "Worker revision");
      await initProject(headRoot, git, "HEAD revision");
      workerCwd = join(workerRoot, "docs");
      headCwd = join(headRoot, "docs");
      const models = { default: `${memoryFixture.model.provider}/${memoryFixture.model.id}` };
      await mkdir(join(target, memoryFixture.directory), { mode: 0o700 });
      await mkdir(join(head, ".omp", "agent"), { mode: 0o700, recursive: true });
      await writeFile(join(agent, "config.yml"), JSON.stringify({ ...offlineMnemopi,
        mnemopi: { ...offlineMnemopi.mnemopi, scoping: "per-project" }, extensions: [join(repo, "test/fixtures/native-extension.ts")],
        autolearn: { enabled: true, autoContinue: false }, models: { offline: true },
        disabledProviders: nativeDisabledProviders, modelRoles: models }), { mode: 0o600 });
      advanceWorker = () => git(workerRoot, "-c", "user.name=Memory fixture", "-c", "user.email=fixture@example.invalid",
        "commit", "--allow-empty", "-qm", "Another revision before reopen");
      changeOrigin = changed => git(workerRoot, "remote", "set-url", "origin",
        changed ? "https://example.invalid/worker/different-project.git" : networkOrigin);
      return [];
    },
    async verify({ config, workerId, managedUlwPath }) {
      const wanted = "~/project/docs";
      const placement = await selectWorkerPlacement(config, config.headCwd, { worker: workerId, workerDirectory: wanted });
      assert.ok(placement && "directory" in placement);
      const reg = await lookupWorker(config.stateDir, placement);
      const headRevision = execFileSync("/usr/bin/git", ["-C", headCwd, "rev-parse", "HEAD"], { encoding: "utf8" });
      const workerRevision = execFileSync("/usr/bin/git", ["-C", workerCwd, "rev-parse", "HEAD"], { encoding: "utf8" });
      expect(headRevision).not.toBe(workerRevision);
      const ref = { laneId: "lane-native-memory-negative", generation: 1, directory: placement.directory };
      const probe = await workerProbe(reg, ref);
      assert.ok(probe.memoryProject);
      expect(probe.memoryProject.subdir).toBe("docs");
      const launch = { subagentConcurrency: 1, memorySync: true as const };
      await expect(workerOpen(reg, ref, { ...launch, memoryProject: { ...probe.memoryProject, repoId: "f".repeat(64) } }))
        .rejects.toThrow("does not match the nominated memory project");
      await expect(workerOpen(reg, { ...ref, laneId: "lane-native-memory-wrong-subdir" },
        { ...launch, memoryProject: { ...probe.memoryProject, subdir: "" } }))
        .rejects.toThrow("does not match the nominated memory project");
      expect((await workerProbe(reg, ref)).sessionFile).toBe(false);
      await verifyNativeWorkerMemory(config, { workerHome, workerCwd, workerId, path: process.env.PATH!,
        managedUlwPath, directory: wanted, betweenGenerations: advanceWorker, changeOrigin });
    },
  });
}, 150_000);
