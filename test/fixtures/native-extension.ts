import { existsSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { getBundledProviders } from "@oh-my-pi/pi-catalog/models";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { recordHostFixture } from "./host-fixture-processes";
import { observeNativeWorkerMemoryBank, memoryFixture, nativeWorkerMemoryTurn } from "./native-worker-memory-provider";
import { nativeToolExchanges, nativeToolTurn } from "./native-tool-transport";

const RECORD_TYPE = "omp-superagent-native-test";

/** Prevent normal catalog/local-server discovery in these private fixtures. */
export const nativeDisabledProviders = [...new Set([
  ...getBundledProviders(), "ollama", "lm-studio", "llama.cpp", "apple",
])];

export default function nativeFixture(pi: ExtensionAPI): void {
  const fixtureRoot = process.env.OMP_TEST_HOST_FIXTURE_ROOT;
  if (fixtureRoot) recordHostFixture(fixtureRoot);
  const headHome = process.env.OMP_SUPERAGENT_ROLE === "head" ? process.env.HOME : undefined;
  const memoryHead = headHome !== undefined && existsSync(join(headHome, memoryFixture.directory));
  if (headHome && memoryHead) observeNativeWorkerMemoryBank(pi, headHome);
  const mock = createMockModel({ provider: "socket-host-smoke", id: "local",
    ...(memoryHead && { contextWindow: 65_536 }),
    handler: context => {
      const user = context.messages.findLastIndex(message => message.role === "user");
      const message = context.messages[user];
      const text = message?.role === "user" ? typeof message.content === "string" ? message.content
        : message.content.flatMap(part => part.type === "text" ? [part.text] : []).join("\n") : "";
      if (text.includes("[fixture-inventory-service]")) {
        const turn = nativeToolTurn(pi, context, nativeToolExchanges(context.messages.slice(user + 1)));
        if (turn.failed.length) throw new Error(`Native inventory service failed: ${JSON.stringify(turn.failed)}`);
        if (!turn.succeeded("bash")) return turn.invoke("bash", { name: "native-inventory-proof", pty: false,
          command: "while [ ! -f .native-inventory-release ]; do sleep 0.05; done; printf 'inventory released\\n'",
        }, "native-inventory-service");
      }
      return nativeWorkerMemoryTurn(pi, context) ?? { content: ["Socket host smoke response"] };
    },
  });
  pi.registerProvider("socket-host-smoke", {
    baseUrl: "mock://socket-host-smoke", apiKey: "offline-native-fixture", api: "socket-host-smoke",
    models: [{ id: mock.id, name: mock.name, reasoning: mock.reasoning, input: mock.input,
      cost: mock.cost, contextWindow: mock.contextWindow, maxTokens: mock.maxTokens }],
    streamSimple: (model, context, options) => mock.stream(model, context, options),
  });
  let agentStarts = 0;
  let networkAttempts = 0;
  const refuseNetwork = () => {
    networkAttempts++;
    throw new Error("Native host lifecycle fixture forbids network access");
  };
  globalThis.fetch = Object.assign(async () => refuseNetwork(), { preconnect: refuseNetwork });
  pi.on("agent_start", () => { agentStarts++; });

  const record = (ctx: ExtensionContext, phase: string, token: string, confirmed?: boolean) => {
    const data = { phase, token, confirmed, agentStarts, networkAttempts,
      sessionId: ctx.sessionManager.getSessionId(), pid: process.pid };
    pi.appendEntry(RECORD_TYPE, data);
    return data;
  };
  pi.registerCommand("fixture-state", {
    description: "Persist a local checkpoint without invoking a model",
    handler: async (args, ctx) => {
      const checkpoint = record(ctx, "checkpoint", args.trim());
      const answers = ctx.sessionManager.getBranch().filter(entry =>
        entry.type === "custom" && entry.customType === RECORD_TYPE &&
        (entry.data as { phase?: string } | undefined)?.phase === "answer",
      ).map(entry => entry.type === "custom" ? entry.data : undefined);
      const { loadLegacyPiModule } = await import("@oh-my-pi/pi-coding-agent/extensibility/plugins/legacy-pi-compat");
      const modulePath = process.env.OMP_SUPERAGENT_DAEMON_CLIENT_MODULE;
      if (!modulePath) throw new Error("Native daemon SDK module was not prepared");
      const { daemonClient } = await loadLegacyPiModule(
        modulePath, { reload: false },
      ) as typeof import("@oh-my-pi/pi-coding-agent/daemon/client");
      const daemon = (await daemonClient()).welcome.daemon;
      ctx.ui.notify(JSON.stringify({ fixture: RECORD_TYPE, ...checkpoint, answers,
        daemon: { ...daemon, directory: process.env.OMP_DAEMON_DIR } }), "info");
    },
  });
  pi.registerCommand("fixture-ask", {
    description: "Await a native confirmation and persist its winning answer",
    handler: async (args, ctx) => {
      const token = args.trim();
      const confirmed = await ctx.ui.confirm("Native lifecycle approval", token, { timeout: 30_000 });
      const answer = record(ctx, "answer", token, confirmed);
      ctx.ui.notify(JSON.stringify({ fixture: RECORD_TYPE, ...answer }), "info");
    },
  });
  pi.on("session_shutdown", async (_event, ctx) => { record(ctx, "shutdown", "native-graceful-shutdown"); });
}
