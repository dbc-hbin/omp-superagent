import { existsSync, watch } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Context } from "@oh-my-pi/pi-ai";
import type { MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { nativeRequestEnvelope } from "./native-request-envelope";
import { nativeToolExchanges, nativeToolTurn } from "./native-tool-transport";

export const memoryFixture = {
  model: { provider: "socket-host-smoke", id: "local" },
  directory: ".sa-memory-proof",
  entered: "entered",
  release: "release",
  seed: "[worker-memory-seed]",
  start: "[worker-memory-start]",
  extend: "[worker-memory-extend]",
  startId: "201",
  extendId: "202",
  unshared: "Rookflint fixture control swatches use copper pigment.",
  retained: "Rookflint packet headers use a four-byte manifest tag.",
  learned: "Rookflint decoder errors identify the failing section by ordinal.",
  later: "Rookflint test samples include an empty trailer envelope.",
  firstReport: "Finished the explicit project retain and learn.",
  laterReport: "Finished the follow-up project learn.",
  embeddingModel: "BAAI/bge-base-en-v1.5",
  embeddingMarker: "enable-test-embeddings",
  embeddingReady: "embedding-ready.json",
} as const;

/** Observe the actual stock store-worker bank without substituting its backend. */
export function observeNativeWorkerMemoryBank(pi: ExtensionAPI, home: string): void {
  const f = memoryFixture;
  const marker = join(home, f.directory);
  if (!existsSync(join(marker, f.embeddingMarker))) return;
  pi.on("session_start", async (_event, ctx) => {
    if (ctx.agent.kind !== "main") return;
    const root = pi.pi.AgentRegistry.global().get(pi.pi.MAIN_AGENT_ID);
    const session = root?.session;
    const agentDir = join(home, "..", "agent");
    if (root?.id !== ctx.agent.id || !(session instanceof pi.pi.AgentSession)
      || session.sessionId !== ctx.sessionManager.getSessionId()
      || session.sessionFile !== ctx.sessionManager.getSessionFile()
      || session.settings.getAgentDir() !== agentDir || session.sessionManager.getCwd() !== ctx.cwd) {
      throw new Error("The isolated memory fixture did not bind its exact stock HEAD session");
    }
    const state = session.getMnemopiSessionState();
    const memoryRoot = join(agentDir, "memory");
    if (!state || state.aliasOf || state.session !== session || state.sessionId !== session.sessionId
      || state.config.dbPath !== join(memoryRoot, "mnemopi.db") || state.config.scoping !== "per-project") {
      throw new Error("Expected the exact native HEAD project memory state");
    }
    const { memory, bank } = state.getScopedRetainTarget();
    const recall = state.getScopedRecallTargets();
    if (memory !== state.memory || bank !== state.config.retainBank || bank === state.config.globalBank
      || recall.length !== 1 || recall[0]?.bank !== bank || recall[0].memory !== memory
      || memory.dbPath !== join(memoryRoot, "banks", bank, "mnemopi.db")) {
      throw new Error("Expected one live native HEAD project write and recall bank");
    }
    const configured = state.config.providerOptions;
    const embeddings = configured.embeddings;
    if (configured.noEmbeddings !== false || configured.embeddingModel !== f.embeddingModel
      || configured.embeddingApiUrl !== undefined || !embeddings || embeddings.provider !== undefined
      || embeddings.allowLocal?.() !== false || embeddings.allowLocalLoad?.() !== false
      || embeddings.allowRemote?.("https://example.invalid") !== false) {
      throw new Error("Expected the private stock offline store-worker embedding policy");
    }
    await memory.opened();
    await writeFile(join(marker, f.embeddingReady), JSON.stringify({
      pid: process.pid, sessionId: session.sessionId, model: f.embeddingModel, capability: "store-worker",
    }), { flag: "wx", mode: 0o600 });
  });
}

/** Script only inference. Persistence goes through the advertised native tools. */
export function nativeWorkerMemoryTurn(pi: ExtensionAPI, context: Context): Promise<MockResponse> | undefined {
  const user = context.messages.findLastIndex(message => message.role === "user");
  const message = context.messages[user];
  if (message?.role !== "user") return;
  const { content } = message;
  const text = typeof content === "string" ? content
    : content.flatMap(part => part.type === "text" ? [part.text] : []).join("\n");
  const f = memoryFixture;
  const role = process.env.OMP_SUPERAGENT_ROLE;
  const request = nativeRequestEnvelope(text);
  const originalStart = `discord:2:${f.startId}:original`;
  const action = role === "head"
    ? (request?.requestId === f.startId || request?.requestId === originalStart) && text.includes(f.start) ? "start"
      : request?.requestId === f.extendId && text.includes(f.extend) ? "forward"
      : request?.requestId === `report:handoff:${originalStart}:lane` && text.includes(f.firstReport) ? "first-report"
      : request?.requestId.startsWith(`report:handoff:${f.extendId}:`) && text.includes(f.laterReport) ? "report" : undefined
    : role === "lane"
      ? (request?.sourceId === f.startId || request?.sourceId === originalStart) && text.includes(f.start) ? "write"
        : request?.sourceId === f.extendId && text.includes(f.extend) ? "extend"
        : !request && text.includes(f.seed) ? "seed" : undefined
      : undefined;
  if (!action) return;

  return (async () => {
    const home = process.env.HOME;
    const path = home && join(home, f.directory);
    if (!path || !existsSync(path)) throw new Error("Native worker memory fixture requires its isolated profile marker");
    if (action === "write" || action === "extend") {
      const session = pi.pi.AgentRegistry.global().get(pi.pi.MAIN_AGENT_ID)?.session;
      if (!(session instanceof pi.pi.AgentSession)) throw new Error("Expected the stock worker session");
      const state = session.getMnemopiSessionState();
      if (!state) throw new Error("The native worker did not open memory");
      const { memory, bank } = state.getScopedRetainTarget();
      await memory.opened();
      await writeFile(join(path, `bank-${process.pid}.json`), JSON.stringify({
        sessionId: session.sessionId, dbPath: memory.dbPath, bank,
      }), { mode: 0o600 });
    }
    const turn = nativeToolTurn(pi, context, nativeToolExchanges(context.messages.slice(user + 1)));
    if (turn.failed.length) throw new Error(`Native worker memory tool failed: ${JSON.stringify(turn.failed)}`);
    const invoke = (name: string, args: Record<string, unknown>) =>
      turn.invoke(name, args, `ssh-memory:${action}:${name}:${context.messages.length}`);
    if (action === "start") {
      if (!turn.succeeded("lane_start")) return invoke("lane_start", {
        sourceId: request?.requestId, title: "SSH worker project memory", cwd: process.cwd(),
        kickoff: "I will retain and learn the fixture's project facts on the enrolled worker.",
        brief: "Explicit project memory writes only.", model: f.model,
        modelReason: "The deterministic offline provider is the only fixture model.",
        placement: { target: "remote" },
      });
      return { content: ["The enrolled lane has been assigned to retain and learn the project facts."] };
    }
    if (action === "forward") {
      const bound = JSON.parse(request!.envelope.match(/Bound lane reference \(coordination state, not a transcript\): (\{[^\r\n]+\})/)?.[1] ?? "null");
      if (typeof bound?.id !== "string") throw new Error("The native HEAD did not receive its bound lane reference");
      if (!turn.succeeded("lane_message")) return invoke("lane_message", { id: bound.id, sourceId: f.extendId,
        text: `Learn the final project fact in this same lane. ${f.extend}` });
      return { content: ["The follow-up was delegated to the existing worker lane."] };
    }
    if (action === "first-report") return { content: [f.firstReport] };
    if (action === "report") return { content: [f.laterReport] };
    if (action === "seed") {
      if (!turn.succeeded("retain")) return invoke("retain", { items: [{ content: f.unshared }] });
      return { content: ["Stored the control fact in the ordinary worker profile."] };
    }
    if (action === "extend") {
      // Real models often write memory from an Eval cell through the stock tool bridge.
      if (!turn.succeeded("eval")) return invoke("eval", { language: "js",
        code: `print(await tool.learn(${JSON.stringify({ memory: f.later })}));` });
      return { content: [f.laterReport] };
    }
    if (!turn.succeeded("retain")) return invoke("retain", { items: [{ content: f.retained }] });
    if (!turn.succeeded("learn")) return invoke("learn", { memory: f.learned });

    // Both writes have completed, but the model turn remains real native work.
    const release = join(path, f.release);
    const resumed = Promise.withResolvers<void>();
    const watcher = watch(path, () => { if (existsSync(release)) resumed.resolve(); });
    try {
      await writeFile(join(path, f.entered), String(process.pid), { mode: 0o600, flag: "wx" });
      if (!existsSync(release)) await resumed.promise;
    } finally { watcher.close(); }
    return { content: [f.firstReport] };
  })();
}
