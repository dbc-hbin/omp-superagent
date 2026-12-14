import { afterEach, expect, spyOn, test } from "bun:test";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { Approval, DialogResponse, Inbound, Lane, LaneModel, MessageReference, Messenger, OutputRecord, Route } from "../src/contracts";
import { physicalRouteKey } from "../src/contracts";
import { type Config, hostPaths } from "../src/config/config";
import { DeliveryError } from "../src/messaging/delivery";
import { decisionId } from "../src/lane/decisions";
import { Superagent, type RuntimeAdapters } from "../src/runtime/controller";
import { record, type RuntimeHost, type RuntimeState } from "../src/runtime/native-frames";
import { Store } from "../src/storage/store";
import { CronJobs } from "../src/cron/cron-jobs";
import { readOmpUsage } from "../src/omp/omp-usage";
import { renderDashboard } from "../src/runtime/dashboard";
import { remoteLanePaths, type RemotePlacement, type WorkerLaneRef, type WorkerRegistration } from "../src/worker/worker-wire";

const executionModel: LaneModel = { provider: "fixture", id: "capable" };
const otherModel: LaneModel = { provider: "fixture", id: "efficient" };
const selection = { model: executionModel, modelReason: "Use the selected native model for this task." };

interface Prompt { id: string; command: Record<string, unknown> }

// This fake supplies only the native boundaries used below; installed-OMP
// integration tests own native protocol, journal, recovery and model semantics.
class HostTransport implements RuntimeHost {
  readonly listeners = new Set<(frame: Record<string, unknown>) => void>();
  readonly prompts: Prompt[] = [];
  readonly commands: Record<string, unknown>[] = [];
  readonly responses: Array<{ id: string; response: DialogResponse }> = [];
  readonly cancelled: string[] = [];
  readonly completion = Promise.withResolvers<void>();
  readonly exited = this.completion.promise;
  private readonly promptWaiters: Array<{ count: number; resolve(): void }> = [];
  beforePrompt?: () => void;
  beforeEntries?: () => Promise<void> | void;
  afterEntries?: () => Promise<void> | void;
  entries: unknown[] = [];
  children: Array<{ id: string }> = [];
  abortCount = 0;
  state: RuntimeState;

  constructor(sessionFile: string, sessionId: string, model: LaneModel = executionModel) {
    this.state = {
      sessionFile, sessionId, instanceKey: crypto.randomUUID(), journalCursorVersion: 1,
      model, settingsScope: "session", thinkingLevel: "high", configuredThinkingLevel: "high",
      thinkingLevels: ["off", "minimal", "high"],
      modelSettings: { modelRoles: { default: "fixture/capable", smol: "fixture/efficient" }, defaultThinkingLevel: Effort.High },
      contextUsage: { tokens: 321, contextWindow: 200_000, percent: 0.1605 },
      hostPid: process.pid, isSettled: true, isStreaming: false, isCompacting: false,
      queuedMessageCount: 0, hasPendingAsyncWork: false, hasOwnedRunningWork: false,
      pendingUiRequests: [], goal: null,
    };
  }

  client = {
    getState: async (): Promise<RuntimeState> => ({
      ...structuredClone(this.state),
      laneModelAvailable: [executionModel, otherModel].find(model =>
        model.provider === this.state.model?.provider && model.id === this.state.model?.id) ?? null,
    }),
    abortAndRestoreQueue: async () => {
      this.abortCount++;
      Object.assign(this.state, { isStreaming: false, isSettled: true, isCompacting: false, queuedMessageCount: 0 });
      return { steering: [{ text: "withdrawn secret input" }], followUp: [] };
    },
    getSubagents: async () => this.children,
    cancelSubagent: async (id: string) => { this.cancelled.push(id); },
  };

  async request(command: Record<string, unknown>, id?: string): Promise<unknown> {
    this.commands.push(command);
    if (command.type === "get_available_models")
      return { success: true, data: { models: [executionModel, otherModel] } };
    if (command.type === "get_journal_cursor") return { success: true, data: { leafId: null } };
    if (command.type === "get_entries") {
      await this.beforeEntries?.();
      const response = { success: true, data: { entries: structuredClone(this.entries), leafId: null } };
      await this.afterEntries?.();
      return response;
    }
    if (command.type === "set_model" || command.type === "set_lane_model") {
      this.state.model = { provider: String(command.provider), id: String(command.modelId) };
      return { success: true, data: this.state.model };
    }
    if (command.type === "prompt") {
      if (!id) throw new Error("Missing persisted request identity");
      this.prompts.push({ id, command });
      for (const waiter of this.promptWaiters) if (this.prompts.length >= waiter.count) waiter.resolve();
      this.beforePrompt?.();
      Object.assign(this.state, { isSettled: false, isStreaming: true });
      this.emit({ type: "agent_start" });
      return { success: true, data: { agentInvoked: true } };
    }
    if (command.type === "goal") {
      if (this.state.goal?.goal && command.op === "pause")
        this.state.goal = { enabled: false, mode: "active", goal: { ...this.state.goal.goal, status: "paused" } };
      else this.state.goal = null;
      return { success: true, data: {} };
    }
    if (command.type === "shutdown_host") { this.completion.resolve(); return { success: true }; }
    throw new Error("Unexpected native command: " + command.type);
  }

  uiResponse(id: string, response: DialogResponse): void {
    this.responses.push({ id, response });
    this.state.pendingUiRequests = this.state.pendingUiRequests?.filter(frame => frame.id !== id);
    this.emit({ type: "extension_ui_request", method: "cancel", targetId: id });
  }
  onFrame(listener: (frame: Record<string, unknown>) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
  async close(): Promise<void> { this.completion.resolve(); }
  emit(frame: Record<string, unknown>): void { for (const listener of this.listeners) listener(frame); }
  complete(text: string, index = this.prompts.length - 1): void {
    const prompt = this.prompts[index]!;
    Object.assign(this.state, { isStreaming: false, isSettled: true });
    this.emit({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text }] } });
    this.emit({ type: "prompt_result", id: prompt.id, agentInvoked: true, status: "completed", sessionSettled: true });
    this.emit({ type: "session_settled" });
  }
  whenPrompts(count: number): Promise<void> {
    if (this.prompts.length >= count) return Promise.resolve();
    const ready = Promise.withResolvers<void>();
    this.promptWaiters.push({ count, resolve: () => ready.resolve() });
    return ready.promise;
  }
}

type Handlers = Parameters<Messenger["start"]>[0];
class MessengerTransport implements Messenger {
  handlers?: Handlers;
  publishDashboard?: Messenger["publishDashboard"];
  readonly sent: OutputRecord[] = [];
  readonly attempted: OutputRecord[] = [];
  readonly shown = new Map<string, Approval>();
  readonly threads: Route[] = [];
  private readonly sendWaiters: Array<{ count: number; resolve(): void }> = [];
  private readonly approvalWaiters: Array<() => void> = [];
  sendError?: Error;
  assertRoute: Messenger["assertRoute"] = (source, purpose) => {
    if (purpose !== "bound-work" || source.accountId !== "2")
      throw new DeliveryError("Fixture adapter cannot attest that route", "rejected");
  };
  openAttachment: Messenger["openAttachment"] = async () => { throw new Error("No attachment is authorized"); };
  async start(handlers: Handlers): Promise<void> { this.handlers = handlers; }
  async send(output: OutputRecord): Promise<string> {
    if (!this.handlers) throw new Error("Messenger has not started");
    this.attempted.push(output);
    if (this.sendError) throw this.sendError;
    this.sent.push(output);
    for (const waiter of this.sendWaiters) if (this.sent.length >= waiter.count) waiter.resolve();
    return "remote-" + output.id;
  }
  async showApproval(approval: Approval): Promise<string> {
    this.shown.set(approval.id, approval);
    for (const resolve of this.approvalWaiters.splice(0)) resolve();
    return approval.remoteId ?? "card-" + approval.id;
  }
  async dismissApproval(_approval: Approval): Promise<void> {}
  async createThread(route: Route): Promise<Route> {
    const created = { ...route, threadId: String(900 + this.threads.length) };
    this.threads.push(created);
    return created;
  }
  fetchAfter: Messenger["fetchAfter"] = async () => [];
  async stop(): Promise<void> { this.handlers = undefined; }
  whenSent(count: number): Promise<void> {
    if (this.sent.length >= count) return Promise.resolve();
    const ready = Promise.withResolvers<void>();
    this.sendWaiters.push({ count, resolve: () => ready.resolve() });
    return ready.promise;
  }
  whenApproval(): Promise<void> {
    if (this.shown.size) return Promise.resolve();
    const ready = Promise.withResolvers<void>();
    this.approvalWaiters.push(() => ready.resolve());
    return ready.promise;
  }
}

const fixtures: Array<{ runtime: Superagent; directory: string }> = [];
afterEach(async () => {
  for (const { runtime, directory } of fixtures.splice(0)) {
    await runtime.stop();
    rmSync(directory, { recursive: true, force: true });
  }
});
const route = (threadId: string | null = "10", patch: Partial<Route> = {}): Route => ({
  platform: "discord", accountId: "2", authorityId: "1", guildId: "3", channelId: "4", threadId, ...patch,
});
const message = (id: string, destination = route(), text = "task " + id): Inbound & MessageReference => ({
  id, route: destination, messageId: id, text, receivedAt: 100, attachments: [],
});
const headMessage = (id: string, destination = route(), task = "task " + id): Inbound & MessageReference =>
  message(id, destination, "/head " + task);

async function admit(runtime: Superagent, input: Inbound): Promise<void> {
  await runtime.receive(input);
  await runtime.routingSettled();
  await runtime.kick();
}
async function waitForOutput(messenger: MessengerTransport, id: string): Promise<void> {
  while (!messenger.sent.some(output => output.id === id)) await messenger.whenSent(messenger.sent.length + 1);
}
async function delegate(runtime: Superagent, input: Inbound): Promise<void> {
  runtime.store.receive(input, "main");
  runtime.store.settle(input.id, "done");
  const lane = runtime.store.laneForRoute(input.route);
  if (!lane) throw new Error("Missing original lane");
  await runtime.messageLane(lane.id, input.text, input.id);
}

function fixture(adapters: Partial<RuntimeAdapters> = {}) {
  const directory = realpathSync(mkdtempSync("/tmp/sa-runtime-"));
  const config: Config = {
    path: join(directory, "config.json"), stateDir: directory, headCwd: directory,
    command: [process.execPath], maxHosts: 3, maxSubagents: 6, idleMs: 60_000,
    discord: { tokenEnv: "TEST_DISCORD_TOKEN", ownerId: "1", allowedGuildIds: ["3"], allowedChannelIds: ["4"] },
  };
  const store = new Store(join(directory, "coordination.sqlite"));
  const messenger = new MessengerTransport();
  const main = new HostTransport(hostPaths(config, "main").sessionFile, "session-main");
  const hosts = new Map<string, HostTransport>([[hostPaths(config, "main").socketPath, main]]);
  const errors: unknown[] = [];
  const runtime = new Superagent(config, store, messenger, join(directory, "extension.ts"), error => errors.push(error), {
    inspectPresets: async () => ({
      settings: structuredClone(main.state.modelSettings!),
      configuredDefault: { available: true, resolvedDefault: { ...executionModel } },
      availableModels: [executionModel, otherModel],
      presets: ["high", "middle", "low"].map(name => ({
        name, status: "valid", globalEntry: true, available: true, resolvedDefault: { ...executionModel },
      })),
      bootstrap: { missing: [], blocked: [] },
    }),
    connect: async path => {
      const host = hosts.get(path);
      if (!host) throw new Error("No native host at endpoint");
      return host;
    },
    startHost: async options => {
      const id = basename(options.socketPath, ".sock");
      const model = [executionModel, otherModel].find(model => model.provider + "/" + model.id === options.model);
      const host = new HostTransport(options.sessionFile, "session-" + id, model);
      hosts.set(options.socketPath, host);
      if (!existsSync(options.sessionFile))
        writeFileSync(options.sessionFile, JSON.stringify({ type: "session", version: 3, id: host.state.sessionId, cwd: options.cwd }) + "\n");
      return { pid: process.pid };
    },
    ...adapters,
  });
  fixtures.push({ runtime, directory });
  return { runtime, config, directory, store, messenger, main, hosts, errors };
}
async function startedFixture() {
  const f = fixture();
  await f.runtime.start();
  return f;
}
function savedLane(store: Store, config: Config, id: string, destination: Route): Lane {
  const paths = hostPaths(config, id);
  const source = message("source-" + id, destination);
  store.receive(source, null);
  const lane = store.createLane({
    id, route: destination, title: id, cwd: config.headCwd, repoRoot: null, brief: "Isolated task", acceptance: [],
    ...selection, modelPreset: null, modelPresetSnapshot: null, workState: "open", runtimeState: "unloaded",
    sessionFile: paths.sessionFile, sessionId: null, socketPath: paths.socketPath,
    generation: 0, pid: null, createdAt: 100, lastActivityAt: 100, result: null,
  }, source.id);
  store.settle(source.id, "done");
  return lane;
}
function laneFixture(id: string, destination: Route) {
  const f = fixture();
  return { ...f, lane: savedLane(f.store, f.config, id, destination) };
}

test("persistent dashboard refreshes without model turns and reuses quota reads", async () => {
  let unavailable = false;
  let reads = 0;
  let now = Date.now();
  const time = spyOn(Date, "now").mockImplementation(() => now);
  try {
  const boards: string[] = [];
  const f = fixture({ readOmpUsage: async (_config, _environment, options) => {
    expect(options).toEqual({ compact: true, timeoutMs: 3_000 });
    reads++;
    if (unavailable) throw new Error("private provider diagnostic");
    return "Codex: 5시간 80% 남음 / 주간 30% 남음";
  } });
  f.messenger.publishDashboard = async text => { boards.push(text); };
  const waitForBoard = async (count: number) => {
    for (let attempt = 0; boards.length < count && attempt < 200; attempt++) await Bun.sleep(10);
    expect(boards.length).toBe(count);
  };
  savedLane(f.store, f.config, "visible-lane", route("11"));
  savedLane(f.store, f.config, "private-dm-lane", route(null, { guildId: null, channelId: "1" }));
  savedLane(f.store, f.config, "foreign-owner-lane", route("12", { authorityId: "other" }));
  const cron = new CronJobs(f.store, f.config);
  for (const [id, destination, command] of [
    ["one-time", route(), 'add "in 1h" 확인할 예약'],
    ["recurring", route(), 'add "every 2h" 반복 점검'],
    ["other-topic", route("11"), 'add "in 1h" 다른 대화 예약'],
  ] as const) {
    f.store.receive(message(id, destination, "/cron " + command), "main", { [`user-source:${id}`]: "true" });
    f.store.settleCronControl(id, cron.control(f.store.input(id)!, command, Date.now()));
  }
  const saved = f.store.getMeta("cron:jobs");
  await f.runtime.start();
  await waitForBoard(1);
  await admit(f.runtime, headMessage("busy-head"));
  await f.main.whenPrompts(1);
  now += 30_001;
  await waitForBoard(2);
  const text = boards[1]!;
  const card = JSON.parse(text.slice("```card\n".length, -"\n```".length));
  expect(card.elements.dashboard.props.title).toBe("dashboard");
  const values = Object.values(card.elements as Record<string, { type: string; props: { label: string; value: string } }>)
    .flatMap(element => element.type === "Field" ? [element.props] : []);
  expect(values.map(field => field.label)).toEqual(["HEAD", "레인 (2)", "남은 사용량", "예약 작업", "크론잡"]);
  expect(values[0].value).toContain("작업 중");
  expect(values[1].value).toContain("visible-lane");
  expect(values[1].value).toContain("private-dm-lane");
  expect(values[1].value).toContain("미연결");
  expect(values[2].value).toContain("80% 남음");
  expect(values[3].value).toContain("확인할 예약");
  expect(values[3].value).toContain("다른 대화 예약");
  expect(values[4].value).toContain("반복 점검");
  expect(text).not.toMatch(/foreign-owner|Image|thumbnail|\/dashboard/);
  expect(f.store.getMeta("cron:jobs")).toBe(saved);
  expect(f.hosts.size).toBe(1);
  expect(f.main.prompts).toHaveLength(1);
  expect(reads).toBe(1);

  unavailable = true;
  f.store.setMeta("cron:jobs", "invalid");
  now += 300_001;
  await waitForBoard(3);
  const failed = boards[2]!;
  expect(failed).toContain("남은 한도 미확인");
  expect(failed).toContain("예약 정보를 조회할 수 없습니다.");
  expect(failed).not.toContain("private provider diagnostic");
  f.store.setMeta("cron:jobs", saved!);
  expect(reads).toBe(2);
  expect(f.main.prompts).toHaveLength(1);
  const crowded = renderDashboard({ head: { state: "대기", model: "fixture/capable" },
    lanes: [], laneCount: 0, usage: "미확인", jobs: [
      { id: "long", label: "긴 표현식", schedule: { kind: "calendar", expression: "0".repeat(950) + " * * * *", timezone: "Asia/Seoul" },
        nextAt: Date.now(), state: "unresolved", lastRun: "uncertain" },
      { id: "normal", label: "다음 작업", schedule: { kind: "interval", milliseconds: 60_000 }, nextAt: Date.now() + 60_000, state: "scheduled", lastRun: "none" },
    ] });
  expect(crowded).toContain("다음 작업");
  expect(crowded).toContain("자동 갱신");
  expect(crowded).not.toContain("실행 확인 필요 · 실행 확인 필요");
  await f.runtime.stop();
  } finally { time.mockRestore(); }
});

test("dashboard quota summary uses the configured OMP CLI and retains masked, distinct limits", async () => {
  const f = fixture();
  const executable = join(f.directory, "quota-cli");
  const report = {
    generatedAt: 123, reports: [{ provider: "openai-codex", fetchedAt: 123, metadata: { email: "han*" }, limits: [
      { id: "five", label: "All models", scope: { provider: "openai-codex" }, window: { id: "5h", label: "5h" }, amount: { unit: "percent", used: 20 } },
      { id: "week", label: "All models", scope: { provider: "openai-codex" }, window: { id: "7d", label: "7d" }, amount: { unit: "percent", used: 70 } },
      { id: "extra", label: "private@example.com", scope: { provider: "openai-codex" }, amount: { unit: "requests", remaining: 10 } },
    ] }], accountsWithoutUsage: [{ provider: "kiro-native", email: "private@example.com" }],
    disabledCredentials: [{ provider: "anthropic", email: "cl*" }],
  };
  const write = () => writeFileSync(executable, "#!/bin/sh\n[ \"$1 $2 $3\" = 'usage --json --redact' ] || exit 2\nprintf '%s' '"
    + JSON.stringify(report).replaceAll("'", "'\\''") + "'\n", { mode: 0o700 });
  write();
  const config = { ...f.config, command: [executable] };
  const compact = await readOmpUsage(config, {}, { compact: true, timeoutMs: 3_000 });
  expect(compact).toContain("Codex · han…: 5시간 (All models) 80% 남음 / 주간 (All models) 30% 남음 / 외 1개 한도");
  expect(compact).toContain("남은 한도 미확인");
  expect(compact).toContain("계정 비활성화됨");
  expect(compact).not.toContain("private@example.com");
  expect(await readOmpUsage(config, {})).toContain("사용량 항목 3  10 requests 남음");
  report.reports = Array.from({ length: 12 }, () => report.reports[0]!);
  write();
  const bounded = await readOmpUsage(config, {}, { compact: true });
  expect(bounded.length).toBeLessThan(900);
  expect(bounded).toMatch(/외 \d+개 계정/);
  writeFileSync(executable, "#!/bin/sh\nexec /bin/sleep 5\n");
  await expect(readOmpUsage(config, {}, { compact: true, timeoutMs: 50 })).rejects.toThrow("OMP usage exited");
});

function remoteFixture(options: { syncWorkerMemory?: RuntimeAdapters["syncWorkerMemory"] } = {}) {
  let placement: RemotePlacement | undefined;
  let resident: { ref: WorkerLaneRef; host: HostTransport } | undefined;
  const openedGenerations: number[] = [];
  const worker = {
    syncWorkerMemory: options.syncWorkerMemory,
    selectWorkerPlacement: async ({ stateDir }) => placement = {
      workerId: "lab", stateDir: join(stateDir, "worker-only"),
      repoId: "b".repeat(64), revision: "a".repeat(40), subdir: "",
    },
    lookupWorker: async (stateDir, remote): Promise<WorkerRegistration> => {
      if (remote.workerId !== placement?.workerId || remote.stateDir !== join(stateDir, "worker-only"))
        throw new Error("No enrolled worker owns that placement");
      return { destination: "test@worker.invalid", identityFile: join(stateDir, "unused-test-identity"),
        description: { workerId: remote.workerId, platform: "linux", stateDir: remote.stateDir,
          capacity: 1, active: Number(!!resident), repos: [{ id: "b".repeat(64), cwd: "/worker/repo" }] } };
    },
    workerPlacementReady: async () => true,
    workerProbe: async (_worker, ref) => {
      if (!resident || resident.ref.laneId !== ref.laneId)
        return { socket: false, sessionFile: false, pidAlive: false, ownerAlive: false, uncertain: false, pid: null, sessionId: null };
      if (ref.generation !== resident.ref.generation) throw new Error("Unverified worker generation");
      return { socket: true, sessionFile: true, pidAlive: true, ownerAlive: true, uncertain: false,
        pid: process.pid, sessionId: resident.host.state.sessionId };
    },
    workerOpen: async (worker, ref) => {
      if (resident) throw new Error("Refusing a second worker owner");
      const host = new HostTransport(remoteLanePaths(worker.description, ref.laneId).sessionFile, "worker-native-session");
      host.state = { ...host.state, workerResultVersion: 1 };
      resident = { ref, host };
      openedGenerations.push(ref.generation);
      return { pid: process.pid };
    },
    workerConnect: async (_worker, ref) => {
      if (!resident || ref.laneId !== resident.ref.laneId || ref.generation !== resident.ref.generation)
        throw new Error("Worker Host is not the requested owner");
      return resident.host;
    },
  } satisfies Partial<RuntimeAdapters>;
  const f = fixture(worker);
  return {
    ...f, openedGenerations,
    restartHead: async () => {
      await f.runtime.stop();
      const reopened = new Store(join(f.directory, "coordination.sqlite"));
      const head = new HostTransport(hostPaths(f.config, "main").sessionFile, "session-main");
      const restarted = new Superagent(f.config, reopened, new MessengerTransport(), join(f.directory, "extension.ts"),
        error => f.errors.push(error), { ...worker, connect: async () => head });
      fixtures.find(entry => entry.runtime === f.runtime)!.runtime = restarted;
      await restarted.start();
      return restarted;
    },
    replaceConnection: async () => {
      if (!resident) throw new Error("Expected an attached worker Host");
      const previous = resident.host;
      const replacement = new HostTransport(previous.state.sessionFile ?? "", previous.state.sessionId);
      replacement.state = structuredClone(previous.state);
      resident.host = replacement;
      await previous.close();
      return replacement;
    },
    workerHost: () => {
      if (!resident) throw new Error("Expected a resident worker Host");
      return resident.host;
    },
  };
}
async function startRemoteLane(
  { runtime, directory }: ReturnType<typeof remoteFixture>,
  source: Inbound,
  assignment: Pick<Parameters<Superagent["startLane"]>[0], "title" | "kickoff" | "model">,
) {
  await admit(runtime, source);
  const lane = await runtime.startLane({ ...selection, ...assignment, sourceId: source.id,
    cwd: directory, placement: { target: "remote" } });
  await runtime.kick();
  return lane;
}

test("HEAD answers its original conversation once and rejects foreign authority", async () => {
  const { runtime, main, messenger, store } = await startedFixture();
  const original = headMessage("original-head", route("original-thread"), "Answer this request.");
  const foreign = headMessage("foreign-head", route("other-thread", { authorityId: "7" }), "Use another owner's authority.");
  await expect(runtime.receive(foreign)).rejects.toThrow("Unauthorized");
  expect(store.input(foreign.id)).toBeNull();
  await admit(runtime, original);
  await admit(runtime, original);
  expect(main.prompts).toHaveLength(1);
  main.complete("The original answer.");
  await waitForOutput(messenger, original.id + ":answer");
  await admit(runtime, original);
  main.complete("Duplicate terminal event.");
  await runtime.kick();
  expect(main.prompts).toHaveLength(1);
  expect(messenger.sent).toMatchObject([{ sourceId: original.id, route: original.route, text: "The original answer." }]);
  expect(store.input(original.id)?.state).toBe("done");
});

test("uncertain native admission holds later work until explicit resolution without replay", async () => {
  const { runtime, store, main, messenger } = await startedFixture();
  main.beforePrompt = () => { throw new Error("Lost native admission response"); };
  await admit(runtime, headMessage("lost-request"));
  main.beforePrompt = undefined;
  expect(store.input("lost-request")?.state).toBe("uncertain");
  await admit(runtime, headMessage("later-request"));
  await runtime.kick();
  expect(store.input("later-request")?.state).toBe("pending");
  expect(main.prompts).toHaveLength(1);
  await admit(runtime, message("resolve-lost", route(), "/resolve lost-request"));
  await main.whenPrompts(2);
  expect(store.input("lost-request")?.state).toBe("cancelled");
  expect(main.prompts[1]?.command.message).toContain("Request ID: later-request");
  main.emit({ type: "prompt_result", id: main.prompts[0]!.id, status: "completed", agentInvoked: true });
  expect(store.input("lost-request")?.state).toBe("cancelled");
  main.complete("The new request finished.");
  await waitForOutput(messenger, "later-request:answer");
  expect(main.prompts).toHaveLength(2);
});

test("an uncertain messenger delivery is never resent by an idle wake or duplicate input", async () => {
  const { runtime, store, main, messenger } = await startedFixture();
  const original = headMessage("uncertain-delivery");
  await admit(runtime, original);
  messenger.sendError = new DeliveryError("Lost delivery receipt", "uncertain");
  main.complete("The completed result.");
  await runtime.kick();
  await Bun.sleep(0);
  expect(store.output(original.id + ":answer")).toMatchObject({ state: "uncertain", remoteId: null });
  messenger.sendError = undefined;
  await runtime.kick();
  await admit(runtime, original);
  expect(messenger.attempted.filter(output => output.id === original.id + ":answer")).toHaveLength(1);
  expect(messenger.sent).toEqual([]);
  expect(main.prompts).toHaveLength(1);
});

test("ordered Gateway history resumes only unfinished pinned routes and admits each message once", async () => {
  const { runtime, store, messenger, main, errors } = fixture();
  const first = route("10");
  const second = route("20");
  const boundary = (source: Route) => `discord:catchup-boundary:${physicalRouteKey(source)}`;
  store.setMeta("messenger:routes", JSON.stringify([first, second]));
  store.setMeta(`cursor:${physicalRouteKey(first)}`, "10");
  store.setMeta(`cursor:${physicalRouteKey(second)}`, "20");
  store.setMeta("gateway:history-sequence", "77");
  const reads: Array<[string | null, string, number | undefined]> = [];
  let unavailable = true;
  messenger.fetchAfter = async (destination, cursor, sequence) => {
    reads.push([destination.threadId, cursor, sequence]);
    if (destination.threadId === first.threadId)
      return ["12", "10", "11"].map(id => message(id, first, "/status"));
    if (unavailable) throw new DeliveryError("History temporarily unavailable", "rejected", 25);
    return [message("21", second, "/status")];
  };
  const admissions = spyOn(runtime, "receive");
  await runtime.start();
  expect(reads).toEqual([]);
  messenger.handlers!.reserveStartupHistory!();
  await expect(messenger.handlers!.reconnect!(77, "discord")).rejects.toMatchObject({
    certainty: "uncertain", retryAfterMs: 25,
  });
  expect(reads).toEqual([["10", "10", 77], ["20", "20", 77]]);
  expect(admissions.mock.calls.map(([input]) => input.id)).toEqual(["11", "12"]);
  expect(store.getMeta(boundary(first))).toBe("");
  expect(store.getMeta(boundary(second))).toBe("20");
  expect(JSON.parse(store.getMeta("messenger:ordered-history")!)).toEqual({
    sequence: 77, remaining: [{ route: second, cursor: "20" }],
  });
  expect(errors).toHaveLength(1);
  unavailable = false;
  await messenger.handlers!.reconnect!(77, "discord");
  await messenger.handlers!.reconnect!(77, "discord");
  await messenger.handlers!.reconnect!(false);
  expect(reads).toEqual([["10", "10", 77], ["20", "20", 77], ["20", "20", 77]]);
  expect(admissions.mock.calls.map(([input]) => input.id)).toEqual(["11", "12", "21"]);
  expect(store.getMeta(boundary(second))).toBe("");
  expect(JSON.parse(store.getMeta("messenger:ordered-history")!)).toEqual({ sequence: 77, remaining: [] });
  for (const id of ["11", "12", "21"]) await waitForOutput(messenger, `${id}:head-control`);
  expect(messenger.sent.map(output => ({ id: output.id, route: output.route }))).toEqual([
    { id: "11:head-control", route: first }, { id: "12:head-control", route: first },
    { id: "21:head-control", route: second },
  ]);
  expect(main.prompts).toHaveLength(0);
});

async function ownerDecision() {
  const f = fixture();
  await f.runtime.start();
  await admit(f.runtime, headMessage("decision-source"));
  const id = decisionId(f.main.state.sessionId, "decision-call");
  const frame = { type: "extension_ui_request", method: "ask", id: "decision-native",
    questions: [{ id: `${id}:0`, question: "Which database?", options: [{ label: "SQLite" }, { label: "Redis" }], recommended: 0 }] };
  f.main.state.pendingUiRequests = [frame];
  f.main.emit(frame);
  await f.messenger.whenApproval();
  await f.messenger.handlers!.reconnect!(false);
  const approval = [...f.messenger.shown.values()][0]!;
  return { ...f, id, frame, approval, response: { answers: [{ id: `${id}:0`, selectedOptions: ["Redis"] }] } };
}

const workerMemoryNote = { type: "custom", id: "native-memory-note", parentId: null,
  customType: "superagent_worker_memory_notes_v1", timestamp: new Date(0).toISOString(),
  data: { tool: "retain", toolCallId: "retain-1", facts: ["This project uses the native SDK."] } };

test("ordinary requests and bound-thread followups go through HEAD before lane dispatch", async () => {
  const { runtime, store, main, messenger, directory, hosts } = fixture();
  const task = "Inspect the first topic in its selected workspace";
  const original = message("100", route(), `cwd: ${directory}\n${task}`);
  await runtime.start();
  await admit(runtime, original);
  expect(store.input(original.id)).toMatchObject({ target: "main", state: "submitted", route: original.route, text: original.text });
  expect(store.lanes()).toEqual([]);
  expect(main.prompts[0]?.command.message).toContain(task);
  expect(main.prompts[0]?.command.message).toContain(directory);
  await expect(runtime.startLane({ sourceId: original.id, title: "Wrong workspace", cwd: "/tmp",
    ...selection, kickoff: "Must not dispatch." })).rejects.toThrow("workspace changed");
  const first = await runtime.startLane({ sourceId: original.id, title: "First topic", cwd: directory,
    ...selection, kickoff: "작업을 시작합니다." });
  await runtime.kick();
  const worker = hosts.get(first.socketPath);
  if (!worker) throw new Error("Expected the first topic's own Host");
  expect(first.cwd).toBe(directory);
  expect(store.input(`handoff:${original.id}:lane`)).toMatchObject({ target: first.id, state: "submitted" });
  const prompt = worker.prompts[0]?.command.message;
  expect(prompt).toContain(task);
  expect(prompt).toContain(`Original source ID: ${original.id}`);
  expect(prompt).not.toContain(`cwd: ${directory}\n${task}`);
  main.complete("첫 레인의 작업을 조율하겠습니다.");
  await waitForOutput(messenger, `${original.id}:answer`);

  const followup = { ...message("discord:2:100:edit:200", original.route, `cwd: ${directory}\nCheck the latest status too`),
    messageId: original.messageId };
  await admit(runtime, followup);
  const followupId = `handoff:${followup.id}:${first.id}`;
  expect(store.input(followup.id)).toMatchObject({ target: "main", state: "submitted" });
  expect(store.input(followupId)).toBeNull();
  expect(worker.prompts).toHaveLength(1);
  expect(main.prompts[1]?.command.message).toContain(first.id);
  expect(main.prompts[1]?.command.message).toContain("Check the latest status too");
  expect(store.getMeta(`topic-cwd:${followup.id}`)).toBe(directory);
  await runtime.messageLane(first.id, "Check and report the latest status", followup.id);
  expect(store.input(followupId)).toMatchObject({ target: first.id, state: "submitted" });
  expect(worker.prompts[1]?.command).toMatchObject({ streamingBehavior: "steer", message: expect.stringContaining(`Original source ID: ${followup.id}`) });
  main.complete("레인에 최신 상태 확인을 요청했습니다.");
  await waitForOutput(messenger, `${followup.id}:answer`);

  const other = message("100-other-topic", route("11"), `cwd: ${directory}\nInspect the second topic separately`);
  await admit(runtime, other);
  await main.whenPrompts(3);
  expect(store.input(other.id)).toMatchObject({ target: "main", state: "submitted" });
  expect(store.lanes()).toHaveLength(1);
  await expect(runtime.messageLane(first.id, "Wrong thread", other.id)).rejects.toThrow("original thread");
  const second = await runtime.startLane({ sourceId: other.id, title: "Second topic", cwd: directory,
    ...selection, kickoff: "별도 작업을 시작합니다." });
  await runtime.kick();
  expect(second.id).not.toBe(first.id);
  expect(store.input(`handoff:${other.id}:lane`)).toMatchObject({ target: second.id, state: "submitted" });
  expect(hosts.get(second.socketPath)?.prompts.map(entry => entry.command.streamingBehavior)).toEqual([undefined]);

  await admit(runtime, original);
  await admit(runtime, followup);
  expect(store.lanes()).toHaveLength(2);
  expect(worker.prompts).toHaveLength(2);
  expect(main.prompts).toHaveLength(3);
  expect(messenger.threads).toEqual([]);
  expect(messenger.sent.filter(output => output.id.endsWith(":kickoff"))).toHaveLength(2);
  main.complete("");
  await runtime.kick();
  const split = message("100-split", original.route, "/new Inspect this separately");
  await admit(runtime, split);
  await main.whenPrompts(4);
  expect(main.prompts[3]?.command.message).toContain("explicitly requested a separate topic");
  const sibling = await runtime.startLane({ sourceId: split.id, title: "Separate topic", cwd: directory,
    destination: route(null), ...selection, kickoff: "새 스레드에서 진행합니다." });
  expect(sibling.route.threadId).not.toBe(first.route.threadId);
  expect(store.lane(first.id)?.route).toEqual(original.route);
  expect(messenger.threads).toHaveLength(1);
});

test("only head synthesis delivers lane reports on their immutable original conversations", async () => {
  const { runtime, store, config, hosts, main, messenger } = fixture();
  const one = savedLane(store, config, "one", route("11"));
  const two = savedLane(store, config, "two", route("12"));
  await runtime.start();
  await delegate(runtime, message("101", one.route));
  await delegate(runtime, message("102", two.route));
  const first = hosts.get(one.socketPath)!;
  const second = hosts.get(two.socketPath)!;
  first.emit({ type: "message_end", message: { role: "assistant", stopReason: "toolUse", id: "checkpoint-1",
    content: [{ type: "text", text: "First lane reached a useful checkpoint." }] } });
  await main.whenPrompts(1);
  expect(main.prompts[0]!.command.message).toContain("useful checkpoint");
  expect(messenger.sent).toEqual([]);
  main.complete("HEAD progress for first");
  await messenger.whenSent(1);
  expect(messenger.sent[0]).toMatchObject({ route: one.route, text: "HEAD progress for first" });
  first.complete("answer for first");
  second.complete("answer for second");
  await runtime.kick();
  expect(messenger.sent).toHaveLength(1);
  expect(store.lane("one")?.workState).toBe("open");
  expect(store.input("report:handoff:101:one")?.target).toBe("main");
  // Native finish persists reports asynchronously, then wakes the head pump;
  // kick can drain an earlier snapshot before that wake is scheduled.
  await main.whenPrompts(2);
  expect(main.prompts[1]!.command.message).toContain("answer for first");
  expect(main.prompts[1]!.command.message).not.toContain("answer for second");
  main.complete("Head-verified first result");
  await messenger.whenSent(2);
  await runtime.kick();
  await main.whenPrompts(3);
  expect(main.prompts[2]!.command.message).toContain("answer for second");
  main.complete("Head-verified second result");
  await messenger.whenSent(3);
  expect(messenger.sent.slice(1).map(output => [output.sourceId, output.route.threadId, output.text])).toEqual([
    ["report:handoff:101:one", "11", "Head-verified first result"],
    ["report:handoff:102:two", "12", "Head-verified second result"],
  ]);
  expect(messenger.sent).toHaveLength(3);
});

test("head stop cancels only its durable ordinary boundary and drains native work without revival", async () => {
  const { runtime, main, store, messenger } = await startedFixture();
  await admit(runtime, headMessage("stop-current"));
  await runtime.receive(headMessage("stop-queued"));
  store.receive(message("historical-uncertain"), "main");
  store.submit("historical-uncertain", "historical-request", 0);
  store.settle("historical-uncertain", "uncertain");
  main.state.goal = { enabled: true, mode: "active" };
  main.state.queuedMessageCount = 2;
  main.children = [{ id: "original-child" }];
  store.putApproval({ id: "original-approval", target: "main", generation: 0, requestId: "original-ui", route: route(), request: { method: "confirm" }, state: "pending", remoteId: "card" });
  const stop = message("stop-boundary", route(), "/stop head");
  await runtime.receive(stop);
  await runtime.receive(headMessage("stop-later"));
  await runtime.kick();
  expect(store.input("stop-current")?.state).toBe("cancelled");
  expect(store.input("stop-queued")?.state).toBe("cancelled");
  expect(store.input("historical-uncertain")?.state).toBe("uncertain");
  expect(store.input("stop-later")?.state).toBe("pending"); // Historical ambiguity is not erased by stop.
  expect(store.input(stop.id)?.state).toBe("cancelled");
  expect(main.abortCount).toBe(1);
  expect(main.cancelled).toEqual(["original-child"]);
  expect(main.responses).toContainEqual({ id: "original-ui", response: { cancelled: true } });
  expect(main.state.queuedMessageCount).toBe(0);
  expect(main.state.goal).toBeNull();
  main.complete("late answer must not revive stopped input");
  await admit(runtime, stop);
  expect(main.abortCount).toBe(1);
  expect(messenger.sent.map(output => output.text).join("\n")).not.toContain("late answer");
  expect(messenger.sent.map(output => output.text).join("\n")).not.toContain("withdrawn secret");
});

test("bare stop in a bound thread cancels its HEAD request without stopping unrelated work", async () => {
  const { runtime, store, main, messenger, lane } = laneFixture("bound", route("11"));
  await runtime.start();
  await admit(runtime, message("other-head", route("12")));
  await admit(runtime, message("queued-head", lane.route));
  expect(store.input("queued-head")?.state).toBe("pending");
  const queuedStop = message("queued-stop", lane.route, "/stop");
  await admit(runtime, queuedStop);
  await waitForOutput(messenger, `${queuedStop.id}:control`);
  expect(store.input("queued-head")?.state).toBe("cancelled");
  expect(store.input("other-head")?.state).toBe("submitted");
  expect(main.abortCount).toBe(0);
  expect(store.lane(lane.id)?.workState).toBe("open");
  main.complete("");
  await runtime.kick();
  await admit(runtime, message("bound-head", lane.route));
  await main.whenPrompts(2);
  const activeStop = message("active-stop", lane.route, "/stop");
  await admit(runtime, activeStop);
  await waitForOutput(messenger, `${activeStop.id}:head-control`);
  expect(store.input("bound-head")?.state).toBe("cancelled");
  expect(main.abortCount).toBe(1);
  expect(store.lane(lane.id)?.workState).toBe("open");
  expect(store.getMeta("head:stop-boundary")).toBeNull();
  await admit(runtime, activeStop);
  expect(main.abortCount).toBe(1);
});

test("resume controls are settled without being sent as native prompts", async () => {
  const { runtime, store, config, hosts, messenger, lane } = laneFixture("one", route("11"));
  store.updateLane(lane.id, 0, { workState: "paused" });
  await runtime.start();
  await admit(runtime, message("135", lane.route, "/resume"));
  await messenger.whenSent(1);
  expect(store.lane(lane.id)?.workState).toBe("open");
  expect(store.input("135")?.state).toBe("done");
  expect(hosts.get(lane.socketPath)?.prompts ?? []).toEqual([]);
  expect(messenger.sent).toHaveLength(1);
});

test("an explicit owner request switches HEAD after settlement and before the next queued turn", async () => {
  const { runtime, main, messenger } = fixture();
  const source = headMessage("head-natural-model", route("original"), "Please switch your own model to fixture/efficient.");
  const next = headMessage("head-next-model", route("other-source"), "Continue on the new model.");
  await runtime.start();
  await admit(runtime, source);
  await admit(runtime, next);
  expect(runtime.requestHeadModel({ sourceId: source.id, model: otherModel })).toMatchObject({ status: "scheduled" });
  runtime.requestHeadModel({ sourceId: source.id, model: otherModel });
  await runtime.kick();
  expect(main.state.model).toEqual(executionModel);
  expect(main.prompts).toHaveLength(1);

  let modelForNextPrompt: RuntimeState["model"];
  main.beforePrompt = () => { modelForNextPrompt = main.state.model; };
  main.complete("I scheduled the model change.");
  await main.whenPrompts(2);
  await messenger.whenSent(2);
  expect(modelForNextPrompt).toEqual(otherModel);
  expect(messenger.sent[1]).toMatchObject({ route: source.route, replyTo: { messageId: source.messageId } });
  expect(messenger.sent[1]?.text).toContain("fixture/efficient");
  await admit(runtime, source);
  expect(main.commands.filter(command => command.type === "set_model")).toHaveLength(1);
  main.complete("Finished on the selected model.");
  await waitForOutput(messenger, `${next.id}:answer`);
  const request = main.request.bind(main);
  main.request = async (command, id) => command.type === "get_available_models"
    ? { success: true, data: { models: [executionModel, otherModel,
      { provider: "fixture/team", id: "model" }, { provider: "fixture", id: "team/model" }] } }
    : request(command, id);
  const ambiguous = message("ambiguous-head-model", route(), "/model \tfixture/team/model  ");
  await admit(runtime, ambiguous);
  expect(main.commands.filter(command => command.type === "set_model")).toHaveLength(1);
  expect(main.state.model).toEqual(otherModel);
  expect(runtime.store.input(ambiguous.id)?.state).toBe("cancelled");
});

test("owner decisions use the existing authenticated card and preserve answers without duplicate delivery", async () => {
  const { runtime, messenger, main, id, frame, approval, response, store } = await ownerDecision();
  expect(runtime.listDecisions()).toMatchObject([{ id, state: "pending", sourceId: "decision-source", target: "main",
    requestId: frame.id, route: route(), remoteId: `card-${approval.id}`,
    questions: [{ question: "Which database?", recommended: 0 }] }]);
  await expect(messenger.handlers!.answer(approval.id, response, route("foreign"))).rejects.toMatchObject({ certainty: "rejected" });
  expect(runtime.inspectDecision(id).state).toBe("pending");
  expect(main.responses).toEqual([]);
  await messenger.handlers!.answer(approval.id, response, route());
  expect(runtime.listDecisions()).toEqual([]);
  expect(runtime.listDecisions("all", "main")).toMatchObject([{ id, state: "answered", response }]);
  expect(main.responses).toEqual([{ id: frame.id, response }]);
  await expect(messenger.handlers!.answer(approval.id, response, route())).rejects.toMatchObject({ certainty: "rejected" });
  main.emit(frame);
  await messenger.handlers!.reconnect!(false);
  expect(main.responses).toHaveLength(1);
  expect(messenger.shown.size).toBe(1);
  expect(store.outputs()).toEqual([]);
});

test("an absent memory adapter remains explicit without blocking native lane replies", async () => {
  const f = remoteFixture();
  Object.assign(f.config, { remoteMemorySync: true });
  await f.runtime.start();
  const source = headMessage("memory-sdk-current", route("memory-sdk-current"));
  const lane = await startRemoteLane(f, source, { title: "Native memory", kickoff: "Continue normal work.", model: executionModel });
  f.store.setMeta(`worker-memory:status:${lane.id}`, JSON.stringify({ status: "checked", imported: 3 }));
  expect(await f.runtime.inspect(lane.id)).toMatchObject({ memorySync: {
    status: "unavailable", reason: "The native memory synchronization adapter is not active.",
  } });
  const host = f.workerHost();
  host.complete("Native lane work completed.");
  f.main.complete("");
  await f.runtime.kick();
  expect(f.store.input(`handoff:${source.id}:lane`)?.state).toBe("done");
  await f.main.whenPrompts(2);
  f.main.complete("Native lane work completed.");
  await f.messenger.whenSent(2);
  expect(f.messenger.sent.some(output => output.text === "Native lane work completed.")).toBe(true);
  expect(host.commands.some(command => command.type === "get_worker_memory")).toBe(false);
});

test("worker memory notes do not delay a second remote reply or controller stop", async () => {
  const entered = Promise.withResolvers<void>();
  const acknowledge = Promise.withResolvers<void>();
  const checked = Promise.withResolvers<void>();
  let transfers = 0;
  let currentAfterStop: boolean | undefined;
  const f = remoteFixture({ syncWorkerMemory: async (lane, entries, current) => {
    if (!entries.some(entry => record(entry).id === workerMemoryNote.id))
      return { status: "synced", imported: 0, skipped: 0, uncertain: 0 };
    expect(lane.remote?.workerId).toBe("lab");
    expect(current()).toBe(true);
    expect(entries).toContainEqual(workerMemoryNote);
    transfers++;
    entered.resolve();
    await acknowledge.promise;
    currentAfterStop = current();
    checked.resolve();
    return { status: "synced", imported: 1, skipped: 0, uncertain: 0 };
  } });
  Object.assign(f.config, { remoteMemorySync: true });
  await f.runtime.start();
  const source = headMessage("memory-minimal", route("memory-minimal"));
  const lane = await startRemoteLane(f, source, { title: "Native notes", kickoff: "Complete the task.", model: executionModel });
  const host = f.workerHost();
  host.entries = [workerMemoryNote];
  f.main.complete("");
  host.complete("Native lane work completed.");
  try {
    await Promise.race([(async () => {
      await entered.promise;
      expect(f.store.input(`handoff:${source.id}:lane`)?.state).toBe("done");
      await f.main.whenPrompts(2);
      f.main.complete("Reply delivered while memory persistence is pending.");
      await f.messenger.whenSent(2);
      expect(f.messenger.sent.some(output => output.text === "Reply delivered while memory persistence is pending.")).toBe(true);
      const followup = message("memory-followup", lane.route, "Continue with the next task.");
      await admit(f.runtime, followup);
      await f.main.whenPrompts(3);
      await f.runtime.messageLane(lane.id, followup.text, followup.id);
      f.main.complete("");
      await host.whenPrompts(2);
      host.complete("Second worker reply delivered while memory persistence is pending.");
      await f.main.whenPrompts(4);
      f.main.complete("Second worker reply delivered while memory persistence is pending.");
      const answerId = `report:handoff:${followup.id}:${lane.id}:answer`;
      await waitForOutput(f.messenger, answerId);
      expect(f.store.output(answerId)).toMatchObject({ state: "sent", route: lane.route,
        text: "Second worker reply delivered while memory persistence is pending." });
      expect(f.store.input(`handoff:${followup.id}:${lane.id}`)?.state).toBe("done");
      expect(transfers).toBe(1);
      await f.runtime.stop();
      expect(host.listeners.size).toBe(0);
    })(), Bun.sleep(2000).then(() => { throw new Error("Pending worker memory delayed a reply or controller stop"); })]);
  } finally { acknowledge.resolve(); }
  await checked.promise;
  expect(currentAfterStop).toBe(false);
  expect(f.errors).toEqual([]);
});

test("worker memory notes on an idle reattached lane synchronize without replaying its work", async () => {
  const imported = Promise.withResolvers<void>();
  let transfers = 0;
  const f = remoteFixture({ syncWorkerMemory: async (lane, entries, current) => {
    expect(lane.remote?.workerId).toBe("lab");
    expect(current()).toBe(true);
    expect(entries).toContainEqual(workerMemoryNote);
    transfers++;
    imported.resolve();
    return { status: "synced", imported: 1, skipped: 0, uncertain: 0 };
  } });
  await f.runtime.start();
  const source = headMessage("memory-reattach", route("memory-reattach"));
  const lane = await startRemoteLane(f, source, { title: "Native notes", kickoff: "Complete the task.", model: executionModel });
  const host = f.workerHost();
  host.entries = [workerMemoryNote];
  f.main.complete("");
  host.complete("Work finished before memory synchronization.");
  await f.main.whenPrompts(2);
  f.main.complete("Work finished before memory synchronization.");
  await f.messenger.whenSent(2);
  expect(f.store.input(`handoff:${source.id}:lane`)?.state).toBe("done");
  expect(transfers).toBe(0);
  const replacement = await f.replaceConnection();
  replacement.entries = structuredClone(host.entries);
  Object.assign(f.config, { remoteMemorySync: true });
  const restarted = await f.restartHead();
  await imported.promise;
  await Bun.sleep(0);
  expect(await restarted.inspect(lane.id)).toMatchObject({ memorySync: { status: "synced", imported: 1 } });
  await restarted.kick();
  expect(transfers).toBe(1);
  expect(replacement.prompts).toEqual([]);
  expect(f.openedGenerations).toEqual([1]);
});

test("worker memory notes retry a failed idle snapshot read without replaying settled work", async () => {
  const failed = Promise.withResolvers<void>();
  const imported = Promise.withResolvers<void>();
  const failure = new Error("Temporary worker journal read failure");
  let transfers = 0;
  const f = remoteFixture({ syncWorkerMemory: async (_lane, entries) => {
    expect(entries).toContainEqual(workerMemoryNote);
    transfers++;
    imported.resolve();
    return { status: "synced", imported: 1, skipped: 0, uncertain: 0 };
  } });
  await f.runtime.start();
  const source = headMessage("memory-read-retry", route("memory-read-retry"));
  const lane = await startRemoteLane(f, source, { title: "Native notes", kickoff: "Complete the task.", model: executionModel });
  const host = f.workerHost();
  host.entries = [workerMemoryNote];
  f.main.complete("");
  host.complete("The original work is complete.");
  await f.main.whenPrompts(2);
  f.main.complete("The original work is complete.");
  await f.messenger.whenSent(2);
  const delivered = structuredClone(f.messenger.sent);
  const now = Date.now();
  const clock = spyOn(Date, "now").mockReturnValue(now);
  try {
    host.beforeEntries = () => { host.beforeEntries = undefined; failed.resolve(); throw failure; };
    Object.assign(f.config, { remoteMemorySync: true });
    await f.runtime.kick();
    await failed.promise;
    await Bun.sleep(0);
    expect(await f.runtime.inspect(lane.id)).toMatchObject({ memorySync: { status: "unavailable" } });
    expect(transfers).toBe(0);
    clock.mockReturnValue(now + 2000);
    await f.runtime.kick();
    await imported.promise;
    await Bun.sleep(0);
    expect(await f.runtime.inspect(lane.id)).toMatchObject({ memorySync: { status: "synced", imported: 1 } });
    await f.runtime.kick();
    expect(transfers).toBe(1);
    expect(host.prompts).toHaveLength(1);
    expect(f.store.input(`handoff:${source.id}:lane`)?.state).toBe("done");
    expect(f.messenger.sent).toEqual(delivered);
    expect(f.errors).toContain(failure);
  } finally { clock.mockRestore(); }
});

test("worker memory notes discard a snapshot when the native epoch changes during its read", async () => {
  const captured = Promise.withResolvers<void>();
  const releaseRead = Promise.withResolvers<void>();
  const imported = Promise.withResolvers<void>();
  const currentNote = { ...workerMemoryNote, id: "current-native-memory-note" };
  const snapshots: unknown[][] = [];
  const f = remoteFixture({ syncWorkerMemory: async (_lane, entries) => {
    snapshots.push([...entries]);
    imported.resolve();
    return { status: "synced", imported: 1, skipped: 0, uncertain: 0 };
  } });
  await f.runtime.start();
  const source = headMessage("memory-epoch", route("memory-epoch"));
  const lane = await startRemoteLane(f, source, { title: "Native notes", kickoff: "Complete the task.", model: executionModel });
  const host = f.workerHost();
  host.entries = [workerMemoryNote];
  f.main.complete("");
  host.complete("First work completed.");
  await f.main.whenPrompts(2);
  f.main.complete("");
  await f.runtime.kick();
  const now = Date.now();
  const clock = spyOn(Date, "now").mockReturnValue(now);
  try {
    host.afterEntries = async () => { host.afterEntries = undefined; captured.resolve(); await releaseRead.promise; };
    Object.assign(f.config, { remoteMemorySync: true });
    await f.runtime.kick();
    await captured.promise;
    const followup = message("memory-epoch-followup", lane.route, "Continue the native session.");
    await admit(f.runtime, followup);
    await f.main.whenPrompts(3);
    await f.runtime.messageLane(lane.id, followup.text, followup.id);
    f.main.complete("");
    await host.whenPrompts(2);
    host.entries = [currentNote];
    releaseRead.resolve();
    await Bun.sleep(0);
    expect(snapshots).toEqual([]);
    host.complete("Current native work completed.");
    await f.main.whenPrompts(4);
    f.main.complete("Current native work completed.");
    await waitForOutput(f.messenger, `report:handoff:${followup.id}:${lane.id}:answer`);
    clock.mockReturnValue(now + 2000);
    await f.runtime.kick();
    await imported.promise;
    expect(snapshots).toEqual([[currentNote]]);
    expect(host.prompts).toHaveLength(2);
  } finally { releaseRead.resolve(); clock.mockRestore(); }
});
