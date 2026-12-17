import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { AgentCapabilities, AvailableCommand, SessionConfigOption } from "@agentclientprotocol/sdk";
import { type Config, hostPaths } from "../src/config/config";
import type { AgentEngine, Inbound, Route } from "../src/contracts";
import { AgyUncertainError, type AgyInput, type AgyOpenOptions, type AgyPermission, type AgyPromptResult } from "../src/engines/agy";
import type { AgyDriver } from "../src/runtime/agy";
import type { AgyMemory } from "../src/omp/agy-memory";
import { Superagent, type RuntimeAdapters } from "../src/runtime/controller";
import { Store } from "../src/storage/store";
import { executionModel, otherModel, HostTransport, MessengerTransport } from "./fixtures/runtime-transports";
import { waitForNativeCondition } from "./fixtures/native-subprocess";

const nativeModels = new Map<string, string>();
class AgyTransport implements AgyDriver {
  readonly sessionId: string;
  pid?: number;
  readonly configOptions: SessionConfigOption[];
  readonly capabilities: AgentCapabilities = { loadSession: true };
  availableCommands: AvailableCommand[] = ["super", "super-plan", "super-run", "super-graph", "super-research", "superstack", "moonshot", "code-mode"]
    .map(name => ({ name, description: "Fixture native skill" }));
  readonly inputs: AgyInput[] = [];
  readonly configWrites: Array<{ id: string; value: string }> = [];
  beforeConfig?: () => void;
  loseConfigAck?: "before" | "after";
  private faulted = false;
  private readonly permissionSignals = new Set<AbortController>();
  private readonly completion = Promise.withResolvers<void>();
  readonly exited = this.completion.promise;
  private turn?: ReturnType<typeof Promise.withResolvers<AgyPromptResult>> & { inputs: AgyInput[] };
  constructor(readonly options: AgyOpenOptions) {
    this.sessionId = options.sessionId ?? crypto.randomUUID();
    this.configOptions = [{ id: "model", name: "Model", category: "model", type: "select",
      currentValue: nativeModels.get(this.sessionId) ?? "fixture-agy",
      options: ["fixture-agy", "fixture-agy-alternate"].map(value => ({ value, name: value })) }];
  }
  get model(): string { return String(this.configOptions[0]!.currentValue); }
  get busy(): boolean { return !!this.turn; }
  prompt(input: AgyInput): Promise<AgyPromptResult> {
    if (this.faulted) throw new Error("Fixture native transport requires exact-session reconnect");
    if (this.turn) throw new Error("Fixture AGY turn is busy");
    this.turn = { ...Promise.withResolvers<AgyPromptResult>(), inputs: [] };
    return this.steer(input);
  }
  steer(input: AgyInput): Promise<AgyPromptResult> {
    if (!this.turn) throw new Error("Fixture AGY turn is absent");
    this.inputs.push(input); this.turn.inputs.push(input);
    return this.turn.promise;
  }
  complete(text: string, stopReason: AgyPromptResult["stopReason"] = "end_turn"): AgyPromptResult {
    const turn = this.turn;
    if (!turn) throw new Error("No admitted AGY request");
    const sourceId = turn.inputs[0]!.sourceId;
    const result = { sessionId: this.sessionId, turnId: sourceId, sourceId,
      acceptedSourceIds: turn.inputs.map(input => input.sourceId), text, stopReason, model: this.model };
    this.turn = undefined; turn.resolve(result); return result;
  }
  loseResponse(): void {
    const turn = this.turn;
    if (!turn) throw new Error("No admitted AGY request");
    this.turn = undefined;
    this.faulted = true;
    turn.reject(new AgyUncertainError(this.sessionId, turn.inputs.map(input => input.sourceId), [], "Fixture transport disconnected"));
  }
  async permission(): Promise<string | null> {
    if (!this.turn || !this.options.onPermission) throw new Error("No active native permission source");
    const controller = new AbortController(); this.permissionSignals.add(controller);
    const sourceId = this.turn.inputs[0]!.sourceId;
    const request: AgyPermission = { sessionId: this.sessionId, sourceId, turnId: sourceId,
      toolCall: { toolCallId: "fixture-tool", title: "Fixture native permission" },
      options: [{ optionId: "allow", name: "Allow once", kind: "allow_once" }], signal: controller.signal };
    try { return await this.options.onPermission(request); }
    finally { this.permissionSignals.delete(controller); }
  }
  async cancel(): Promise<AgyPromptResult | null> {
    for (const controller of this.permissionSignals) controller.abort();
    return this.turn ? this.complete("", "cancelled") : null;
  }
  async setConfigOption(id: string, value: string | boolean): Promise<SessionConfigOption[]> {
    if (this.faulted) throw new Error("Fixture native transport requires exact-session reconnect");
    if (id !== "model" || typeof value !== "string") throw new Error("Invalid native fixture configuration");
    this.beforeConfig?.(); this.configWrites.push({ id, value });
    if (this.loseConfigAck !== "before") nativeModels.set(this.sessionId, value);
    if (this.loseConfigAck) { this.faulted = true; throw new AgyUncertainError(this.sessionId, [], [], "Fixture config acknowledgment lost"); }
    this.configOptions[0]!.currentValue = value;
    this.options.onEvent?.({ type: "config", sessionId: this.sessionId, configOptions: this.configOptions });
    return this.configOptions;
  }
  exit(): void { this.completion.resolve(); }
  async close(): Promise<void> { await this.cancel(); this.completion.resolve(); }
}

const fixtures: Array<{ runtime: Superagent; directory: string }> = [];
afterEach(async () => {
  const owned = fixtures.splice(0);
  for (const { runtime } of owned) await runtime.stop();
  for (const directory of new Set(owned.map(fixture => fixture.directory))) rmSync(directory, { recursive: true, force: true });
  nativeModels.clear();
});
const route = (threadId = "10"): Route => ({ platform: "discord", accountId: "2", authorityId: "1",
  guildId: "3", channelId: "4", threadId });
const input = (id: string, text: string, destination = route()): Inbound => ({
  id, messageId: id, route: destination, text, receivedAt: Date.now(), attachments: [],
});
const until = (predicate: () => boolean, label: string) => waitForNativeCondition(predicate, 2_000, label);

async function fixture(engine: AgentEngine, reuse?: string, prepareDriver?: (driver: AgyTransport) => void | Promise<void>, agyMemory?: AgyMemory,
  extraAdapters?: Partial<RuntimeAdapters>) {
  const directory = reuse ?? realpathSync(mkdtempSync("/tmp/sa-hybrid-"));
  const config: Config = { path: join(directory, "config.json"), stateDir: directory, headCwd: directory,
    command: [process.execPath], maxHosts: 4, maxSubagents: 6, idleMs: 60_000,
    discord: { tokenEnv: "TEST_DISCORD_TOKEN", ownerId: "1", allowedGuildIds: ["3"], allowedChannelIds: ["4"] } };
  const store = new Store(join(directory, "coordination.sqlite"));
  if (!reuse) store.setMeta("head:engine", engine);
  const messenger = new MessengerTransport();
  messenger.assertRoute = source => {
    if (source.accountId !== "2" || source.authorityId !== "1") throw new Error("Foreign fixture route");
  };
  const mainPaths = hostPaths(config, "main");
  const hosts = new Map([[mainPaths.socketPath, new HostTransport(mainPaths.sessionFile, "omp-head-session")]]);
  const drivers: AgyTransport[] = [];
  const errors: unknown[] = [];
  const switches: AgentEngine[] = [];
  const runtime = new Superagent(config, store, messenger, join(directory, "extension.ts"), error => errors.push(error), {
    agyMemory,
    ompModels: async () => [executionModel, otherModel],
    connect: async endpoint => {
      const host = hosts.get(endpoint);
      if (!host) throw new Error("No fixture OMP Host");
      return host;
    },
    startHost: async options => {
      const host = new HostTransport(options.sessionFile, "omp-" + basename(options.socketPath));
      hosts.set(options.socketPath, host);
      if (!existsSync(options.sessionFile)) writeFileSync(options.sessionFile,
        JSON.stringify({ type: "session", version: 3, id: host.state.sessionId, cwd: options.cwd }) + "\n");
      return { pid: process.pid };
    },
    agyOptions: async id => ({ env: { FIXTURE_AGY_ID: id } }),
    openAgy: async options => { const driver = new AgyTransport(options); await prepareDriver?.(driver); drivers.push(driver); return driver; },
    switchHeadEngine: async selected => {
      switches.push(selected);
      if (selected === "omp") hosts.set(mainPaths.socketPath, new HostTransport(mainPaths.sessionFile, "omp-head-session"));
      return { engine: selected, ...(selected === "omp" ? { sessionId: "omp-head-session" } : {}) };
    },
    ...extraAdapters,
  });
  fixtures.push({ runtime, directory });
  await runtime.start();
  const head = () => runtime.headEngine() === "omp" ? hosts.get(mainPaths.socketPath)!
    : drivers.findLast(driver => driver.sessionId === runtime.getHeadBinding()?.sessionId)!;
  return { runtime, store, messenger, hosts, drivers, errors, switches, directory, head };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

async function receive(f: Fixture, source: Inbound): Promise<void> {
  await f.runtime.receive(source); await f.runtime.routingSettled(); await f.runtime.kick();
}
async function source(f: Fixture, id: string, text: string, destination = route()): Promise<Inbound> {
  const owner = input(id, text, destination);
  await receive(f, owner);
  await until(() => f.head() instanceof AgyTransport ? (f.head() as AgyTransport).inputs.some(item => item.sourceId === id)
    : (f.head() as HostTransport).prompts.some(item => item.command.message?.toString().includes(id)), "HEAD source admission");
  f.head().complete("HEAD accepted the original request");
  await until(() => f.store.input(id)?.state === "done", "HEAD source settlement");
  return owner;
}
async function startLane(f: Fixture, id: string, engine: AgentEngine, destination = route(),
  request = engine === "agy" ? "engine: agy\n작업해 주세요." : "독립 레인으로 작업해 주세요.") {
  const owner = await source(f, id, request, destination);
  const lane = await f.runtime.startLane({ sourceId: owner.id, title: id, cwd: f.directory,
    kickoff: "원래 주제에서 작업을 시작합니다.", ...(engine === "agy" ? { engine } : { model: executionModel }) });
  await until(() => f.store.inputs(lane.id, "submitted").length === 1, "Lane source admission");
  const transport = () => engine === "agy" ? f.drivers.find(driver => driver.sessionId === f.store.lane(lane.id)?.sessionId)!
    : f.hosts.get(lane.socketPath)!;
  await until(() => transport() instanceof AgyTransport ? (transport() as AgyTransport).busy
    : (transport() as HostTransport).prompts.length === 1, "Lane native prompt");
  return { lane: f.store.lane(lane.id)!, transport: transport() };
}

test("AGY activity memory survives restart without repeating confirmed or uncertain writes", async () => {
  const records: Array<{ id: string; text: string; metadata: Parameters<AgyMemory["remember"]>[1] }> = [];
  const readIds: string[] = [];
  const memory: AgyMemory = {
    status: async () => ({ backend: "mnemopi", active: true, writable: true, searchable: true }),
    search: async query => {
      const found = records.filter(record => record.text.includes(query));
      return { backend: "mnemopi", query, count: found.length,
        items: found.map(record => ({ id: record.id, content: record.text, score: 1 })) };
    },
    read: async id => { readIds.push(id); return null; },
    remember: async (text, metadata) => {
      const id = "native-memory-" + records.length;
      records.push({ id, text, metadata });
      if (metadata.inputId === "memory-write-lost") throw new Error("Native memory write acknowledgment lost");
      return id;
    },
    close: async () => {},
  };
  const first = await fixture("agy", undefined, undefined, memory);
  await source(first, "memory-head", "orchid parser 작업 기록을 정리해 주세요.");
  await until(() => records.some(record => record.metadata.inputId === "memory-head"), "HEAD activity imported");
  const initialBinding = first.runtime.getAgyMemoryBinding("main")!;
  expect(await first.runtime.agyMemoryTool(initialBinding, "search", { query: "orchid parser" }))
    .toMatchObject({ backend: "mnemopi", count: 1 });
  const headRecord = records.find(record => record.metadata.inputId === "memory-head")!;
  expect(headRecord.metadata).toMatchObject({ target: "main", state: "done",
    sessionId: initialBinding.sessionId, nativeAcknowledged: true, cwd: first.directory });
  expect(await first.runtime.agyMemoryTool(initialBinding, "read", { id: headRecord.id })).toBeNull();
  expect(readIds).toEqual([headRecord.id]);
  await expect(first.runtime.agyMemoryTool({ ...initialBinding, generation: initialBinding.generation + 1 },
    "search", { query: "orchid" })).rejects.toThrow("earlier native session");

  const { lane, transport } = await startLane(first, "memory-lane", "agy");
  transport.complete("The evergreen lane result was checked.");
  const laneInput = "handoff:memory-lane:lane";
  await until(() => records.some(record => record.metadata.inputId === laneInput), "Lane activity imported");
  expect(records.find(record => record.metadata.inputId === laneInput)).toMatchObject({
    metadata: { target: lane.id, sourceId: "memory-lane", sessionId: lane.sessionId, state: "done", cwd: first.directory },
  });
  expect(records.find(record => record.metadata.inputId === laneInput)!.text).toContain("evergreen lane result");
  await until(() => first.store.input("report:" + laneInput)?.state === "submitted", "HEAD receives memory lane result");
  first.head().complete("HEAD reviewed evergreen work.");
  await until(() => first.store.input("report:" + laneInput)?.state === "done", "HEAD settles report");
  await source(first, "memory-write-lost", "기억 저장 응답 손실을 확인해 주세요.");
  await until(() => first.store.agyMemoryReceipts().uncertain === 1, "Lost memory acknowledgment is held");
  await receive(first, input("memory-native-held", "이 작업은 원래 세션 확인이 필요합니다."));
  (first.head() as AgyTransport).loseResponse();
  await until(() => records.some(record => record.metadata.inputId === "memory-native-held"
    && record.metadata.state === "uncertain"), "Native uncertainty recorded");
  expect(records.find(record => record.metadata.inputId === "memory-native-held")!.metadata.nativeAcknowledged).toBe(false);
  await first.runtime.stop();
  const count = records.length;

  const resumed = await fixture("agy", first.directory, undefined, memory);
  await resumed.runtime.kick();
  expect(records).toHaveLength(count);
  expect(resumed.store.agyMemoryReceipts().uncertain).toBe(1);
  expect((resumed.head() as AgyTransport).inputs).toEqual([]);
  const binding = resumed.runtime.getAgyMemoryBinding("main")!;
  expect(await resumed.runtime.agyMemoryTool(binding, "status", {})).toMatchObject({
    backend: "mnemopi", active: true, activitySync: { uncertain: 1 },
  });
  await receive(resumed, input("memory-resolve", "/resolve memory-native-held"));
  await until(() => records.some(record => record.metadata.inputId === "memory-native-held"
    && record.metadata.state === "cancelled"), "Resolution is a separate observation");
  expect(records.filter(record => record.metadata.inputId === "memory-native-held")
    .map(record => record.metadata.state)).toEqual(["uncertain", "cancelled"]);
  expect(records.filter(record => record.metadata.inputId === "memory-write-lost")).toHaveLength(1);
  expect(records.filter(record => record.metadata.inputId === "memory-head")).toHaveLength(1);
  expect(resumed.errors).toEqual([]);
}, 15_000);

test("four HEAD/lane engine combinations keep owner intake and lane results with HEAD", async () => {
  for (const headEngine of ["omp", "agy"] as const) for (const laneEngine of ["omp", "agy"] as const) {
    const f = await fixture(headEngine);
    const { lane, transport } = await startLane(f, `${headEngine}-${laneEngine}`, laneEngine);
    expect(lane.engine).toBe(laneEngine);
    expect(f.runtime.headEngine()).toBe(headEngine);
    if (laneEngine === "agy") expect(f.hosts.has(lane.socketPath)).toBe(false);
    else expect(lane.sessionId).toBe("omp-" + basename(lane.socketPath));
    transport.complete("Raw lane result");
    const handoff = `handoff:${headEngine}-${laneEngine}:lane`;
    await until(() => f.store.input(handoff)?.state === "done", "Lane settlement");
    expect(f.messenger.sent.some(output => output.text === "Raw lane result")).toBe(false);
    await f.runtime.kick();
    await until(() => f.store.inputs("main", "submitted").some(item => item.id.startsWith("report:")), "HEAD receives lane result");
    f.head().complete("HEAD reviewed the lane result");
    await until(() => f.messenger.sent.some(output => output.text === "HEAD reviewed the lane result"), "HEAD delivers result");
    const workerPrompts = transport instanceof AgyTransport ? transport.inputs.length : transport.prompts.length;
    await receive(f, input("followup-" + headEngine + laneEngine, "지금 어디까지 진행됐나요?", lane.route));
    await until(() => f.store.input("followup-" + headEngine + laneEngine)?.state === "submitted", "Thread follow-up reaches HEAD");
    expect(transport instanceof AgyTransport ? transport.inputs.length : transport.prompts.length).toBe(workerPrompts);
    f.head().complete("HEAD reports current progress");
    await until(() => f.store.input("followup-" + headEngine + laneEngine)?.state === "done", "Follow-up settlement");
    expect(f.store.output("followup-" + headEngine + laneEngine + ":answer")?.answerModel).toBe(headEngine === "agy"
      ? "agy:fixture-agy" : `omp:${executionModel.provider}/${executionModel.id}-high`);
    expect(f.store.output("followup-" + headEngine + laneEngine + ":answer")?.laneModel).toBe(laneEngine === "agy"
      ? "agy:fixture-agy" : `omp:${executionModel.provider}/${executionModel.id}-high`);
    expect(f.errors).toEqual([]);
  }
}, 15_000);

test("AGY requires original explicit selection and HEAD switching preserves lanes and native sessions", async () => {
  const f = await fixture("omp");
  for (const [index, text] of ["AGY 레인은 사용하지 말고 OMP로 해 주세요.", "> AGY lane으로 작업해 주세요.\n이 인용문만 요약해 주세요.",
    "```text\nAGY 레인으로 작업해 주세요.\n```\n이 코드를 설명해 주세요."].entries()) {
    const owner = await source(f, "denied-" + index, text, route(String(20 + index)));
    await expect(f.runtime.startLane({ sourceId: owner.id, engine: "agy", title: "Denied lane", cwd: f.directory,
      kickoff: "Unauthorized engine selection" })).rejects.toThrow(/explicit|original/i);
  }
  f.store.receive(input("derived-agy", "engine: agy\n작업해 주세요."), "main");
  f.store.settle("derived-agy", "done");
  await expect(f.runtime.startLane({ sourceId: "derived-agy", engine: "agy", title: "Derived observation",
    cwd: f.directory, kickoff: "Unauthorized derived request" })).rejects.toThrow(/original owner/);
  expect(f.drivers).toHaveLength(0);
  const omp = await startLane(f, "kept-omp", "omp", route("30"));
  const agy = await startLane(f, "kept-agy", "agy", route("31"), "engine: agy\n작업해 주세요.");
  const originalLanes = f.store.lanes().map(lane => [lane.id, lane.engine, lane.sessionId, lane.generation]);
  let previousContext = "기억할 작업 이름은 continuity-before-switch입니다.";
  await source(f, "continuity-seed", previousContext);
  await until(() => f.store.output("continuity-seed:answer")?.state === "sent", "Original conversation delivery");
  for (const [index, engine] of (["agy", "omp", "agy"] as const).entries()) {
    await receive(f, input("switch-" + index, "/head " + engine));
    try { await until(() => f.store.input("switch-" + index)?.state === "done", "HEAD engine switch"); }
    catch (cause) {
      throw new Error(JSON.stringify({ index, engine, control: f.store.input("switch-" + index)?.state,
        binding: f.runtime.getHeadBinding(), switches: f.switches, errors: f.errors.map(String) }), { cause });
    }
    expect(f.runtime.headEngine()).toBe(engine);
    expect(f.store.lanes().map(lane => [lane.id, lane.engine, lane.sessionId, lane.generation])).toEqual(originalLanes);
    expect(omp.transport instanceof HostTransport && omp.transport.abortCount).toBe(0);
    expect(agy.transport instanceof AgyTransport && agy.transport.busy).toBe(true);
    const id = "continuity-" + index;
    const text = "새 엔진에서도 기억할 작업 이름은 continuity-" + index + "입니다.";
    await receive(f, input(id, text));
    const head = f.head();
    await until(() => head instanceof AgyTransport ? head.inputs.some(item => item.sourceId === id)
      : head.prompts.some(item => String(item.command.message).includes(id)), "New engine context admission");
    const prompt = head instanceof AgyTransport ? JSON.stringify(head.inputs.at(-1)) : String(head.prompts.at(-1)?.command.message);
    expect(prompt).toContain("Recent same-conversation exchanges");
    expect(prompt).toContain(previousContext);
    head.complete("HEAD kept the conversation across the switch");
    await until(() => f.store.output(id + ":answer")?.state === "sent", "New engine context delivery");
    previousContext = text;
  }
  await source(f, "steady-engine", "계속 진행해 주세요.");
  expect(JSON.stringify((f.head() as AgyTransport).inputs.at(-1))).not.toContain("Recent same-conversation exchanges");
  const heads = f.drivers.filter(driver => driver.options.env?.FIXTURE_AGY_ID === "main");
  expect(heads).toHaveLength(2);
  expect(heads[1]!.options.sessionId).toBe(heads[0]!.sessionId);
  expect(f.store.getMeta("head:omp:sessionId")).toBe("omp-head-session");
  expect(f.switches).toEqual(["agy", "omp", "agy"]);
  const head = f.head() as AgyTransport;
  for (const name of head.availableCommands.map(command => command.name)) {
    const id = "native-skill-" + name;
    const text = `/${name}   first argument\nsecond  argument`;
    await source(f, id, text);
    const admitted = head.inputs.find(item => item.sourceId === id)!;
    expect("content" in admitted && admitted.content[0]).toEqual({ type: "text", text });
    expect("content" in admitted && admitted.content[1]).toMatchObject({ type: "text" });
    expect("content" in admitted && JSON.stringify(admitted.content[1])).toContain("Original source ID: " + id);
  }
  for (const [index, text] of ["/not-a-plugin-command argument", "> /moonshot quoted command\nSummarize this quote.",
    "```text\n/super-plan quoted command\n```\nExplain the example."].entries()) {
    const id = "inert-native-skill-" + index;
    await source(f, id, text);
    const admitted = head.inputs.find(item => item.sourceId === id)!;
    expect("content" in admitted && admitted.content[0]?.type === "text" && admitted.content[0].text.startsWith("Request ID:")).toBe(true);
  }
  const before = head.inputs.length;
  head.availableCommands = head.availableCommands.filter(command => command.name !== "super-plan");
  await receive(f, input("unavailable-native-skill", "/super-plan task"));
  await until(() => f.store.input("unavailable-native-skill")?.state === "cancelled", "Unavailable native skill rejected");
  f.store.receive(input("derived-native-skill", "/super-run task"), "main", { "handoff-source:derived-native-skill": "steady-engine" }, {
    name: "super-run", reason: "Derived fixture cannot grant original authority", sourceId: "steady-engine", provenance: "head",
  });
  await f.runtime.kick();
  await until(() => f.store.input("derived-native-skill")?.state === "cancelled", "Derived native skill rejected");
  expect(head.inputs).toHaveLength(before);
  expect(f.errors).toEqual([]);
}, 15_000);

test("a lost AGY response stays uncertain across coordinator restart without prompt replay", async () => {
  const first = await fixture("agy");
  const owner = input("lost-agy", "원래 작업을 진행해 주세요.");
  await receive(first, owner);
  const driver = first.head() as AgyTransport;
  await until(() => driver.busy, "AGY original prompt");
  driver.loseResponse();
  await until(() => first.store.input(owner.id)?.state === "uncertain", "Uncertain AGY receipt");
  await receive(first, owner); await first.runtime.kick();
  expect(driver.inputs).toHaveLength(1);
  const sessionId = driver.sessionId;
  first.store.putApproval({ id: "orphan-agy-permission", target: "main", generation: first.runtime.getHeadBinding()!.epoch,
    requestId: "orphan-tool", route: owner.route, state: "pending", remoteId: "stale-card",
    request: { engine: "agy", sessionId, method: "select", options: ["Allow once"] } });
  await first.runtime.stop();
  const resumed = await fixture("agy", first.directory);
  expect(resumed.runtime.getHeadBinding()?.sessionId).toBe(sessionId);
  expect((resumed.head() as AgyTransport).options.sessionId).toBe(sessionId);
  expect(resumed.store.approval("orphan-agy-permission")?.state).toBe("cancelled");
  expect(resumed.store.getMeta("native-approval-held:orphan-agy-permission")).toBe("true");
  await expect(resumed.messenger.handlers!.answer("orphan-agy-permission", { value: "Allow once" }, owner.route)).rejects.toThrow();
  await receive(resumed, owner);
  await receive(resumed, input("held-after-loss", "계속 진행해 주세요."));
  expect(resumed.store.input(owner.id)?.state).toBe("uncertain");
  expect(resumed.store.input("held-after-loss")?.state).toBe("pending");
  expect((resumed.head() as AgyTransport).inputs).toEqual([]);
  expect(first.errors).toHaveLength(1);
  expect(resumed.errors).toEqual([]);
});

test("AGY native model holds, permissions and lifecycle survive uncertain acknowledgments", async () => {
  let observedInitialHold = false;
  const lanes = await fixture("omp", undefined, driver => {
    driver.beforeConfig = () => {
      observedInitialHold = !!lanes.store.getMeta("agy:config-hold:" + driver.options.env?.FIXTURE_AGY_ID);
      expect(driver.inputs).toEqual([]);
    };
  });
  const owner = await source(lanes, "selected-model", "engine: agy\n작업해 주세요.");
  const lane = await lanes.runtime.startLane({ sourceId: owner.id, title: "Selected native model", cwd: lanes.directory,
    kickoff: "선택한 AGY 모델로 시작합니다.", engine: "agy", model: { provider: "agy", id: "fixture-agy-alternate" } });
  await until(() => lanes.drivers[0]?.busy === true, "Initial native model before prompt");
  const worker = lanes.drivers[0]!;
  expect(observedInitialHold).toBe(true);
  expect(worker.configWrites).toEqual([{ id: "model", value: "fixture-agy-alternate" }]);
  expect(lanes.store.lane(lane.id)?.model).toEqual({ provider: "agy", id: "fixture-agy-alternate" });
  expect(lanes.store.lane(lane.id)?.runtimeState).toBe("running");
  worker.options.onEvent?.({ type: "config", sessionId: worker.sessionId, configOptions: worker.configOptions });
  expect(lanes.store.lane(lane.id)?.runtimeState).toBe("running");
  worker.complete("Selected native model completed");
  await until(() => lanes.store.input("handoff:selected-model:lane")?.state === "done", "Selected model completion");
  worker.exit();
  await until(() => lanes.store.lane(lane.id)?.runtimeState === "unloaded", "Exited idle AGY lane is unloaded");

  const failed = await fixture("omp", undefined, driver => { if (!driver.options.sessionId) driver.loseConfigAck = "before"; });
  const failedOwner = await source(failed, "initial-config-failed", "engine: agy\n작업해 주세요.");
  const failedLane = await failed.runtime.startLane({ sourceId: failedOwner.id, title: "Held initial model", cwd: failed.directory,
    kickoff: "지정한 모델을 확인한 뒤 작업을 시작합니다.", engine: "agy", model: { provider: "agy", id: "fixture-agy-alternate" } });
  await until(() => failed.errors.length === 1 && failed.store.lane(failedLane.id)?.runtimeState === "interrupted", "Initial AGY model held");
  const initial = failed.drivers[0]!;
  expect(initial.inputs).toEqual([]);
  expect(failed.store.input("handoff:initial-config-failed:lane")?.state).toBe("pending");
  expect(failed.store.getMeta("agy:config-hold:" + failedLane.id)).toBeTruthy();
  await receive(failed, input("repair-initial-model", "/model --lane agy/fixture-agy-alternate", failedLane.route));
  await until(() => failed.store.input("repair-initial-model")?.state === "done", "Explicit initial model repair");
  const repaired = failed.drivers.at(-1)!;
  expect(repaired).not.toBe(initial);
  expect(repaired.sessionId).toBe(initial.sessionId);
  expect(repaired.configWrites).toEqual([{ id: "model", value: "fixture-agy-alternate" }]);
  await until(() => repaired.busy, "Previously blocked lane dispatches after explicit configuration");
  expect(repaired.inputs).toHaveLength(1);
  repaired.complete("Held initial model recovered");
  await until(() => failed.store.input("handoff:initial-config-failed:lane")?.state === "done", "Repaired lane completion");
  await until(() => failed.store.input("report:handoff:initial-config-failed:lane")?.state === "submitted", "HEAD reviews repaired lane");
  failed.head().complete("HEAD reviewed the repaired lane");
  await until(() => failed.store.input("report:handoff:initial-config-failed:lane")?.state === "done", "Repaired lane report completed");
  repaired.loseConfigAck = "before";
  await receive(failed, input("idle-config-hold", "/model --lane agy/fixture-agy", failedLane.route));
  await until(() => failed.store.input("idle-config-hold")?.state === "uncertain", "Idle lane config hold");
  expect(failed.store.inputs(failedLane.id)).toEqual([]);
  const heldConfig = failed.store.getMeta("agy:config-hold:" + failedLane.id);
  let released = false;
  void repaired.exited.then(() => { released = true; });
  failed.store.updateLane(failedLane.id, failedLane.generation, { lastActivityAt: Date.now() - 61_000 });
  await until(() => released, "Idle AGY process release");
  expect(failed.store.lane(failedLane.id)?.runtimeState).toBe("interrupted");
  expect(failed.store.getMeta("agy:config-hold:" + failedLane.id)).toBe(heldConfig);

  const f = await fixture("agy");
  const first = f.head() as AgyTransport;
  await receive(f, input("agy-native-status", "/status"));
  await until(() => f.messenger.sent.some(output => output.sourceId === "agy-native-status"), "AGY native status delivery");
  const status = f.messenger.sent.filter(output => output.sourceId === "agy-native-status").map(output => output.text).join("\n");
  expect(status).toContain("Native HEAD: AGY");
  expect(status).toContain(first.sessionId);
  expect(status).not.toMatch(/unavailable|unverified/i);
  expect(first.inputs).toEqual([]);
  first.loseConfigAck = "after";
  await receive(f, input("config-lost-after", "/model agy/fixture-agy-alternate"));
  await until(() => f.store.input("config-lost-after")?.state === "uncertain", "Lost config acknowledgment");
  expect(first.configWrites).toHaveLength(1);
  expect(f.store.getMeta("agy:config-hold:main")).toBeTruthy();
  await receive(f, input("config-resolve-after", "/resolve config-lost-after"));
  await until(() => f.store.input("config-resolve-after")?.state === "done", "Exact config readback");
  const second = f.head() as AgyTransport;
  expect(second).not.toBe(first);
  expect(second.sessionId).toBe(first.sessionId);
  expect(second.model).toBe("fixture-agy-alternate");
  expect(second.configWrites).toEqual([]);
  expect(f.store.getMeta("agy:config-hold:main")).toBe("");
  second.loseConfigAck = "before";
  await receive(f, input("config-lost-before", "/model agy/fixture-agy"));
  await until(() => f.store.input("config-lost-before")?.state === "uncertain", "Unapplied config acknowledgment");
  await receive(f, input("config-resolve-before", "/resolve config-lost-before"));
  await until(() => f.store.input("config-resolve-before")?.state === "done", "Unapplied config readback");
  expect(f.store.getMeta("agy:config-hold:main")).toBeTruthy();
  await receive(f, input("config-new-choice", "/model agy/fixture-agy"));
  await until(() => f.store.input("config-new-choice")?.state === "done", "New explicit native selection");
  const restored = f.head() as AgyTransport;
  expect(restored.sessionId).toBe(first.sessionId);
  expect(restored.configWrites).toEqual([{ id: "model", value: "fixture-agy" }]);
  expect(f.store.input("config-lost-before")?.state).toBe("cancelled");
  await receive(f, input("model-tool-owner", "답변을 마치고 모델을 바꿔 주세요."));
  await until(() => restored.busy, "HEAD model tool source");
  await receive(f, input("model-tool-followup", "다음 요청에는 다른 AGY 모델을 써 주세요."));
  await until(() => restored.inputs.some(item => item.sourceId === "model-tool-followup"), "Admitted model follow-up");
  expect(f.runtime.requestHeadModel({ sourceId: "model-tool-followup", model: { provider: "agy", id: "fixture-agy-alternate" } }))
    .toMatchObject({ status: "scheduled" });
  expect(restored.model).toBe("fixture-agy");
  restored.complete("The admitted request completed before the model change");
  await until(() => f.store.input("head-model:model-tool-followup")?.state === "done", "Deferred AGY model control");
  expect(restored.model).toBe("fixture-agy-alternate");
  expect(restored.configWrites).toHaveLength(2);
  await receive(f, input("permission-source", "승인이 필요한 작업을 진행해 주세요."));
  await until(() => restored.busy, "Native permission source");
  expect(await restored.permission()).toBe("allow");
  expect(f.store.approvals("main")).toHaveLength(0);
  expect(f.messenger.shown.size).toBe(0);
  await receive(f, input("permission-stop", "/stop head"));
  await until(() => f.store.input("permission-source")?.state === "cancelled", "Permission source cancelled");

  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64");
  const imagePath = join(f.directory, "native-image.png");
  writeFileSync(imagePath, png, { mode: 0o600 });
  f.messenger.openAttachment = async batch => ({ receipt: batch.inputId, files: [{ path: imagePath,
    size: png.length, mimeType: "image/png", sha256: new Bun.CryptoHasher("sha256").update(png).digest("hex") }] });
  const beforeImage = restored.inputs.length;
  await receive(f, { ...input("unsupported-agy-image", "이 이미지를 확인해 주세요."), attachments: [{
    id: "fixture-image", name: "fixture.png", url: "attachment:fixture-image", size: png.length, contentType: "image/png",
  }] });
  await until(() => f.store.input("unsupported-agy-image")?.state === "cancelled", "Unsupported image rejected before native admission");
  expect(restored.inputs).toHaveLength(beforeImage);
  expect(f.store.getMeta("agy:request:unsupported-agy-image")).toBeNull();
  await source(f, "after-unsupported-image", "텍스트로 계속 진행해 주세요.");
  expect(restored.inputs.at(-1)?.sourceId).toBe("after-unsupported-image");

  const releaseStart = Promise.withResolvers<void>();
  let started = false, childExited = false;
  const closing = await fixture("omp", undefined, async driver => {
    void driver.exited.then(() => { childExited = true; });
    started = true; await releaseStart.promise;
  });
  const closeOwner = await source(closing, "close-opening-lane", "engine: agy\n작업해 주세요.");
  const start = closing.runtime.startLane({ sourceId: closeOwner.id, title: "Close opening lane", cwd: closing.directory,
    kickoff: "Start after native admission", engine: "agy" });
  try {
    await until(() => started, "Native lane startup held before binding");
    const openingLane = closing.store.lanes()[0]!;
    await expect(closing.runtime.closeLane(openingLane.id, "completed", "Not actually completed")).rejects.toThrow();
    let closed = false;
    const close = closing.runtime.closeLane(openingLane.id, "cancelled", "Owner cancelled before admission").then(() => { closed = true; });
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(closed).toBe(false);
    releaseStart.resolve();
    await Promise.all([start, close]);
    expect(childExited).toBe(true);
    expect(closing.store.lane(openingLane.id)).toMatchObject({ workState: "cancelled", runtimeState: "unloaded" });
    expect(closing.store.input("handoff:close-opening-lane:lane")?.state).toBe("cancelled");
    expect(closing.drivers.flatMap(driver => driver.inputs)).toEqual([]);
  } finally { releaseStart.resolve(); }

  const releaseResume = Promise.withResolvers<void>();
  let delayResume = false, resumeEntered = false;
  const paused = await fixture("omp", undefined, async () => {
    if (delayResume) { resumeEntered = true; await releaseResume.promise; }
  });
  const pausedLane = await startLane(paused, "pause-opening-lane", "agy");
  (pausedLane.transport as AgyTransport).complete("Initial work completed");
  await until(() => paused.store.input("handoff:pause-opening-lane:lane")?.state === "done", "Resume guard initial settlement");
  (pausedLane.transport as AgyTransport).exit();
  await until(() => paused.store.lane(pausedLane.lane.id)?.runtimeState === "unloaded", "Resume guard child exited");
  await paused.runtime.pause(pausedLane.lane.id);
  delayResume = true;
  const resume = paused.runtime.resume(pausedLane.lane.id).then(() => "resumed", () => "superseded");
  try {
    await until(() => resumeEntered, "Native lane reopen held before binding");
    await paused.runtime.pause(pausedLane.lane.id);
    releaseResume.resolve();
    expect(await resume).toBe("superseded");
    expect(paused.store.lane(pausedLane.lane.id)?.workState).toBe("paused");
    expect(paused.drivers.at(-1)?.inputs).toEqual([]);
  } finally { releaseResume.resolve(); }
}, 15_000);

test("AGY HEAD supports Discord /restart when idle and enforces safety holds", async () => {
  const requests: Array<{ requestId: string; inputId: string; ackOutputId: string }> = [];
  const oldPid = 999_991;
  const newPid = 999_992;
  const oldGatewayPid = 999_990;
  let currentPid = oldPid;
  const f = await fixture("agy", undefined, driver => { driver.pid = currentPid; }, undefined, {
    requestRestart: async req => {
      requests.push(req);
      const record = {
        requestId: req.requestId, inputId: req.inputId, ackOutputId: req.ackOutputId,
        engine: "agy" as const, gatewayPid: process.ppid, headPid: oldPid,
        sessionId: f.store.getMeta("head:agy:sessionId")!, sessionFile: "",
        state: "accepted" as const,
      };
      f.store.setMeta(`gateway:restart:${req.requestId}`, JSON.stringify(record));
      f.store.setMeta("gateway:restart-active", req.requestId);
      return record;
    },
  });
  const first = f.head() as AgyTransport;

  // Busy AGY HEAD refuses /restart without touching the running turn or calling requestRestart.
  await receive(f, input("busy-turn", "작업 진행해 주세요."));
  await until(() => first.busy, "AGY HEAD running before /restart");
  await receive(f, { ...input("discord:2:interaction:100001", "/restart"), messageId: null, interactionId: "100001" });
  await until(() => f.store.input("discord:2:interaction:100001")?.state === "cancelled", "Busy /restart refused");
  expect(requests).toHaveLength(0);
  expect(first.busy).toBe(true);
  first.complete("Completed busy work");
  await until(() => f.store.input("busy-turn")?.state === "done", "Busy turn finished");

  // Idle AGY HEAD accepts Discord app command /restart, checkpoints agySelection, and validates shutdown.
  await receive(f, { ...input("discord:2:interaction:100002", "/restart"), messageId: null, interactionId: "100002" });
  await until(() => requests.length === 1, "AGY /restart handed off to Gateway");
  const fence = JSON.parse(f.store.getMeta("head:restart-fence")!);
  expect(fence).toMatchObject({
    engine: "agy", sessionId: first.sessionId, sessionFile: "", ownerPid: oldPid, state: "accepted",
    checkpoint: { agySelection: JSON.stringify(["fixture-agy", null]) },
  });
  expect(fence.releaseUpdate).toBeUndefined();
  expect(() => f.runtime.assertAgyUpdateShutdown({
    engine: "agy", coordinatorPid: process.pid, requestId: fence.requestId,
    sessionId: first.sessionId, pid: oldPid, agySelection: fence.checkpoint.agySelection,
  })).not.toThrow();

  // Simulate replacement Gateway + coordinator booting with dead predecessor PIDs and matching AGY identity.
  await f.runtime.stop();
  const replacementReceipt = {
    requestId: fence.requestId, inputId: fence.inputId, ackOutputId: fence.ackOutputId,
    engine: "agy" as const, gatewayPid: oldGatewayPid, successorPid: process.ppid,
    headPid: oldPid, replacementPid: newPid, sessionId: first.sessionId, sessionFile: "",
    state: "started" as const,
  };
  const handoffStore = new Store(join(f.directory, "coordination.sqlite"));
  handoffStore.setMeta(`gateway:restart:${fence.requestId}`, JSON.stringify(replacementReceipt));
  handoffStore.setMeta("gateway:restart-active", "");
  handoffStore.setMeta("gateway:socket", JSON.stringify({ pid: process.ppid }));
  handoffStore.close();

  // Verify replacement with matching AGY session and model clears the fence and posts completion.
  currentPid = newPid;
  const resumed = await fixture("agy", f.directory, driver => { driver.pid = currentPid; });
  await until(() => resumed.store.getMeta("head:restart-fence") === "", "AGY /restart fence cleared on verified replacement");
  await until(() => resumed.messenger.sent.some(output => output.text.includes("restored the original AGY session and model settings")), "AGY /restart completion delivered");
  await resumed.runtime.stop();

  // Verify a mismatched AGY model selection holds the restart as failed instead of clearing the fence.
  const mismatch = await fixture("agy", undefined, driver => { driver.pid = oldPid; }, undefined, {
    requestRestart: async req => {
      const record = {
        requestId: req.requestId, inputId: req.inputId, ackOutputId: req.ackOutputId,
        engine: "agy" as const, gatewayPid: process.ppid, headPid: oldPid,
        sessionId: mismatch.store.getMeta("head:agy:sessionId")!, sessionFile: "",
        state: "accepted" as const,
      };
      mismatch.store.setMeta(`gateway:restart:${req.requestId}`, JSON.stringify(record));
      mismatch.store.setMeta("gateway:restart-active", req.requestId);
      return record;
    },
  });
  const mismatchHead = mismatch.head() as AgyTransport;
  await receive(mismatch, { ...input("discord:2:interaction:100004", "/restart"), messageId: null, interactionId: "100004" });
  await until(() => JSON.parse(mismatch.store.getMeta("head:restart-fence") ?? "null")?.state === "accepted", "Mismatch /restart accepted");
  const mismatchFence = JSON.parse(mismatch.store.getMeta("head:restart-fence")!);
  await mismatch.runtime.stop();
  const mismatchStore = new Store(join(mismatch.directory, "coordination.sqlite"));
  mismatchStore.setMeta(`gateway:restart:${mismatchFence.requestId}`, JSON.stringify({
    requestId: mismatchFence.requestId, inputId: mismatchFence.inputId, ackOutputId: mismatchFence.ackOutputId,
    engine: "agy", gatewayPid: oldGatewayPid, successorPid: process.ppid,
    headPid: oldPid, replacementPid: newPid, sessionId: mismatchHead.sessionId, sessionFile: "", state: "started",
  }));
  mismatchStore.setMeta("gateway:restart-active", "");
  mismatchStore.setMeta("gateway:socket", JSON.stringify({ pid: process.ppid }));
  mismatchStore.close();
  nativeModels.set(mismatchHead.sessionId, "fixture-agy-alternate");
  const held = await fixture("agy", mismatch.directory, driver => { driver.pid = newPid; });
  await until(() => JSON.parse(held.store.getMeta("head:restart-fence")!).state === "failed", "Selection mismatch held as failed");
}, 15_000);

test("AGY HEAD refuses /restart when ACP process identity is unavailable", async () => {
  const requests: unknown[] = [];
  const f = await fixture("agy", undefined, undefined, undefined, {
    requestRestart: async req => { requests.push(req); throw new Error("should not call"); },
  });
  await receive(f, { ...input("discord:2:interaction:100003", "/restart"), messageId: null, interactionId: "100003" });
  await until(() => f.store.input("discord:2:interaction:100003")?.state === "cancelled", "Missing PID /restart refused");
  expect(requests).toHaveLength(0);
  expect(f.messenger.sent.some(output => output.text.includes("AGY ACP process, session resume support, or model selection is unavailable"))).toBe(true);
}, 10_000);
