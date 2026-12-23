import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { errorMessage } from "@oh-my-pi/pi-utils/type-guards";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { loadConfigSnapshot } from "./config/config";
import { coordinatorHeadClient } from "./gateway/coordinator-tools";
import { headToolDefinitions, type headToolResult } from "./head-tools";
import { registerDecisionAsk } from "./lane/decision-tool";
import { registerResultAttach, RESULT_ATTACH_TOOL } from "./messaging/result-attachment";
import { registerHeadServices } from "./omp/head-services";
import { MANAGED_SUPERKIT_ENV } from "./omp/managed-super";
import { managedSuperkitSkillPaths } from "./omp/superkit-skills";
import { HEAD_ROTATION_GUARD, HEAD_ROTATION_PROBE, HEAD_SLEEP_PROBE_READY, type HeadSleepProbeReadyEvent,
  type RotationAttestation, type RotationGuardEvent, type RotationProbeEvent } from "./runtime/head-rotation";

const headInstructions = readFileSync(new URL("../skills/head/SKILL.md", import.meta.url), "utf8");
const headReferenceDirectory = fileURLToPath(new URL("../skills/head/references", import.meta.url));

/** Native hooks and tools only. Gateway owns the coordinator and all durable application state. */
export default function superagentExtension(pi: ExtensionAPI): void {
  if (process.env.OMP_SUPERAGENT_ROLE !== "head") return;
  const superkitPath = process.env[MANAGED_SUPERKIT_ENV];
  registerDecisionAsk(pi);
  const stopServices = registerHeadServices(pi);
  let rootContext: ExtensionContext | undefined;
  let client: Promise<ReturnType<typeof coordinatorHeadClient>> | undefined;
  let closed = false;
  const requireClient = async (ctx: ExtensionContext) => {
    if (closed || ctx.agent.kind !== "main" || ctx.agent.id !== pi.pi.MAIN_AGENT_ID
      || ctx.sessionManager.getSessionId() !== rootContext?.sessionManager.getSessionId())
      throw new Error("Lane management is restricted to the current main superagent HEAD");
    if (!client) throw new Error("The native HEAD is not connected to its coordinator");
    return client;
  };
  const managerTools = new Set(headToolDefinitions.map(tool => tool.name));
  managerTools.add(RESULT_ATTACH_TOOL);
  for (const tool of headToolDefinitions) pi.registerTool({
    ...tool,
    async execute(_id, params, _signal, _update, ctx) {
      return (await requireClient(ctx)).call<ReturnType<typeof headToolResult>>("tool", params, tool.name);
    },
  });
  registerResultAttach(pi, async intent => {
    if (!rootContext) throw new Error("The native HEAD is not ready");
    return (await requireClient(rootContext)).call<string>("result_attach", intent);
  });
  pi.registerCommand("superagent", {
    description: "Inspect the running messenger head and its lanes.",
    async handler(_args, ctx) {
      ctx.ui.notify(JSON.stringify(await (await requireClient(ctx)).call("inspect"), null, 2), "info");
    },
  });
  pi.on("before_agent_start", async (event, ctx) => {
    if (ctx.agent.kind !== "main") return;
    return { systemPrompt: [...event.systemPrompt, headInstructions,
      `Packaged HEAD reference directory: ${JSON.stringify(headReferenceDirectory)}`,
      ...(superkitPath ? [managedSuperkitSkillPaths(pi, superkitPath)] : [])] };
  });
  pi.on("session_start", async (_event, ctx) => {
    if (ctx.agent.kind !== "main") {
      const active = pi.getActiveTools();
      const scoped = active.filter(name => !managerTools.has(name));
      if (scoped.length !== active.length) await pi.setActiveTools(scoped);
      return;
    }
    if (client || closed) return;
    const configPath = process.env.OMP_SUPERAGENT_CONFIG;
    if (!configPath || !process.env.OMP_SUPERAGENT_HOST_SOCKET)
      throw new Error("Start this extension with omp-sa start and its owned stock OMP Host");
    rootContext = ctx;
    client = loadConfigSnapshot(configPath).then(({ config }) => coordinatorHeadClient(config, {
      sessionId: ctx.sessionManager.getSessionId(), pid: process.pid, agentKind: ctx.agent.kind,
    }));
    await client;
    ctx.ui.setStatus("superagent", "Gateway-managed HEAD");
  });
  pi.on("tool_call", async (event, ctx) => {
    if (ctx.agent.kind !== "main" && managerTools.has(event.toolName))
      return { block: true, reason: "Lane management is restricted to the main superagent HEAD" };
    try {
      if (!rootContext) throw new Error("The native HEAD is not ready");
      await (await requireClient(rootContext)).call("authorize", event.input, event.toolName, ctx.agent.kind);
    } catch (error) {
      return { block: true, reason: errorMessage(error) };
    }
  });
  const stopSleepProbe = pi.events.on(HEAD_SLEEP_PROBE_READY, value => {
    const { respond } = value as HeadSleepProbeReadyEvent;
    respond(client ? client.then(connection => connection.call<boolean>("sleep_ready")).catch(() => false) : false);
  });
  const stopRotationProbe = pi.events.on(HEAD_ROTATION_PROBE, value => {
    const { mode, state, respond } = value as RotationProbeEvent;
    respond(client ? client.then(connection => connection.call<RotationAttestation | null>("rotation_probe", { mode, state })).catch(() => null)
      : Promise.resolve(null));
  });
  const stopRotationGuard = pi.events.on(HEAD_ROTATION_GUARD, value => {
    const { id, mode, state, respond } = value as RotationGuardEvent;
    respond(client ? client.then(connection => connection.call<boolean>("rotation_guard", { id, mode, state })).catch(() => false) : false);
  });
  pi.on("session_shutdown", async (_event, ctx) => {
    if (ctx.agent.kind !== "main") return;
    closed = true;
    stopServices();
    stopSleepProbe();
    stopRotationProbe();
    stopRotationGuard();
    rootContext = undefined;
  });
}
