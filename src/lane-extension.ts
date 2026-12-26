import { jsonDigest } from "./contracts";
import { readFileSync } from "node:fs";
import { isRecord } from "@oh-my-pi/pi-utils/type-guards";
import { fileEvidence } from "./lane/file-evidence";
import { fileURLToPath } from "node:url";
import type { ToolCall, ToolResultMessage } from "@oh-my-pi/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { collectPendingToolCalls } from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { Type } from "@sinclair/typebox/type";
import { Value } from "@sinclair/typebox/value";
import { type LaneEvidence, type LaneReportEvent, parseLaneReportResult } from "./lane/lane-report";
import { registerResultAttach, RESULT_ATTACH_TOOL } from "./messaging/result-attachment";
import { registerDecisionAsk } from "./lane/decision-tool";
import { MANAGED_SUPERKIT_ENV } from "./omp/managed-super";
import { managedSuperkitSkillPaths } from "./omp/superkit-skills";

const instructions = readFileSync(new URL("../skills/lane/SKILL.md", import.meta.url), "utf8");
const laneReferenceDirectory = fileURLToPath(new URL("../skills/lane/references", import.meta.url));
const nonempty = Type.String({ minLength: 1, pattern: "\\S" });
const evidenceReference = Type.Union([
  Type.Object({ kind: Type.Literal("file"), path: nonempty }, { additionalProperties: false }),
  Type.Object({ kind: Type.Literal("tool"), toolCallId: nonempty }, { additionalProperties: false }),
]);
const evidence = Type.Array(evidenceReference, { maxItems: 32 });
const waiting = Type.Union([
  Type.Object({ kind: Type.Union([Type.Literal("tool"), Type.Literal("approval"), Type.Literal("job")]),
    id: nonempty, target: nonempty }, { additionalProperties: false }),
  Type.Object({ kind: Type.Literal("dependency"), target: nonempty }, { additionalProperties: false }),
]);
// Providers require an object at the tool root. Enforce the status-dependent
// fields at execution, before inspecting files, tools or the native journal.
const parameters = Type.Object({
  status: Type.Union([Type.Literal("progress"), Type.Literal("waiting"), Type.Literal("resolved")]),
  summary: Type.String({ minLength: 1, maxLength: 4000, pattern: "\\S" }),
  evidence: Type.Optional(evidence),
  waiting: Type.Optional(waiting),
}, { additionalProperties: false });
// Resumed native journals can still contain retired board tools. They were never work evidence.
const coordinationTool = (name: string) =>
  name === "lane_report" || name === RESULT_ATTACH_TOOL || name === "decision_ask" || name.startsWith("board_");
function toolRecords(branch: readonly SessionEntry[], ids: ReadonlySet<string>) {
  const calls = new Map<string, ToolCall>();
  const results = new Map<string, ToolResultMessage>();
  // Branch order preserves the first call and the last result for each ID.
  for (const entry of branch) {
    if (entry.type !== "message") continue;
    const message = entry.message;
    if (message.role === "assistant") {
      for (const block of message.content) {
        if (block.type === "toolCall" && ids.has(block.id) && !calls.has(block.id)) calls.set(block.id, block);
      }
    } else if (message.role === "toolResult" && ids.has(message.toolCallId)) {
      results.set(message.toolCallId, message);
    }
  }
  return { calls, results };
}

function toolEvidence(id: string, records: ReturnType<typeof toolRecords>): LaneEvidence {
  const call = records.calls.get(id);
  const result = records.results.get(id);
  if (!call || !result || result.toolName !== call.name || result.isError !== false ||
      coordinationTool(call.name) || (typeof call.arguments.path === "string" &&
        /^xd:\/\/(?:lane_report|board_[a-z_]+)(?:[/?#]|$)/.test(call.arguments.path)) ||
      parseLaneReportResult(result) || transportedCoordination(call, result)) {
    throw new Error("Lane tool evidence requires a completed successful native tool call, not a coordination receipt");
  }
  // Native identity/time envelopes are not evidence of changed work.
  const resultRecord = { toolName: result.toolName, content: result.content, details: result.details, isError: result.isError };
  return { kind: "tool", ref: id, fingerprint: jsonDigest(resultRecord) };
}

function transportedCoordination(call: ToolCall, result: ToolResultMessage): boolean {
  const details = result.details;
  if (!isRecord(details)) return false;
  const device = details.xdev;
  if (call.name === "write" && isRecord(device) && device.mode === "execute" &&
      typeof device.tool === "string" && call.arguments.path === `xd://${device.tool}` && coordinationTool(device.tool))
    return true;
  // The shell's dispatch records, not command text or stdout, identify tools that ran.
  return call.name === "bash" && Array.isArray(details.toolCommands) &&
    details.toolCommands.some((dispatch: unknown) => isRecord(dispatch) && dispatch.mode === "execute" &&
      typeof dispatch.exitCode === "number" && typeof dispatch.tool === "string" && coordinationTool(dispatch.tool));
}

/** A worker role entrypoint, never the head's manager or messenger client. */
export default function laneExtension(pi: ExtensionAPI): void {
  if (process.env.OMP_SUPERAGENT_ROLE !== "lane") return;
  const superkitPath = process.env[MANAGED_SUPERKIT_ENV];
  registerDecisionAsk(pi);
  registerResultAttach(pi);
  let observed: { sessionId: string; approvals: Set<string>; ended: Set<string> } | undefined;
  const observations = (ctx: ExtensionContext) => {
    const sessionId = ctx.sessionManager.getSessionId();
    if (observed?.sessionId !== sessionId) observed = { sessionId, approvals: new Set(), ended: new Set() };
    return observed;
  };
  pi.on("session_start", async (_event, ctx) => {
    if (ctx.agent.kind !== "main") {
      // Subtract only our tool; never re-enable an operator-excluded native tool.
      const active = pi.getActiveTools();
      const scoped = active.filter(name => name !== "lane_report" && name !== RESULT_ATTACH_TOOL);
      if (scoped.length !== active.length) await pi.setActiveTools(scoped);
    }
  });
  pi.on("tool_call", (event, ctx) => {
    if (event.toolName === "lane_report" && ctx.agent.kind !== "main") {
      return { block: true, reason: "Lane reporting is restricted to the root lane session" };
    }
    if (ctx.agent.kind === "main" && (event.toolName === "ask" || event.toolName === "write" && event.input.path === "xd://ask")) {
      return { block: true, reason: "Use decision_ask for a structured owner choice or manager review. Native execution approvals are unchanged." };
    }
  });
  pi.on("tool_approval_requested", (event, ctx) => {
    if (ctx.agent.kind === "main" && event.sessionId === ctx.sessionManager.getSessionId()) {
      observations(ctx).approvals.add(event.toolCallId);
    }
  });
  pi.on("tool_approval_resolved", (event, ctx) => {
    if (event.sessionId === ctx.sessionManager.getSessionId() && observed?.sessionId === event.sessionId)
      observed.approvals.delete(event.toolCallId);
  });
  pi.on("turn_start", (_event, ctx) => {
    if (ctx.agent.kind === "main") observations(ctx).ended.clear();
  });
  // Parallel calls finish independently; the journal appends their results in call order.
  pi.on("tool_execution_end", (event, ctx) => {
    if (ctx.agent.kind === "main") observations(ctx).ended.add(event.toolCallId);
  });
  pi.on("session_shutdown", (_event, ctx) => {
    if (ctx.agent.kind === "main" && observed?.sessionId === ctx.sessionManager.getSessionId()) observed = undefined;
  });
  pi.on("before_agent_start", async (event, ctx) => {
    if (ctx.agent.kind !== "main") return;
    return { systemPrompt: [
      ...event.systemPrompt,
      instructions,
      `Lane identity: ${process.env.OMP_SUPERAGENT_LANE}. Workspace: ${ctx.cwd}.`,
      `Packaged lane reference directory: ${JSON.stringify(laneReferenceDirectory)}`,
      ...(superkitPath ? [managedSuperkitSkillPaths(pi, superkitPath)] : []),
    ] };
  });
  pi.registerTool({
    name: "lane_report", label: "Report lane observations", approval: "read", loadMode: "essential",
    description: "Record an evidence-backed progress, waiting, or resolved observation in this lane's native tool journal. " +
      "Progress/resolved require selected real file paths or completed successful native toolCallIds; hashes are computed here. " +
      "Decision receipts and other coordination activity are not evidence of work. " +
      "Waiting/resolved name the exact tool/approval/job ID or a dependency label. Native tool/approval/job waiting IDs must be observable now. " +
      "Changed evidence or wait transitions are queued for HEAD, including work in an existing topic. " +
      "Reports do not themselves send messenger messages, prove acceptance, dispatch, resume, or change execution authority.",
    parameters,
    async execute(id, params, _signal, _onUpdate, ctx) {
      if (ctx.agent.kind !== "main") throw new Error("Lane reporting is restricted to the root lane session");
      if (!Value.Check(parameters, params)
        || (params.status !== "waiting" && !params.evidence?.length)
        || (params.status === "progress" ? Object.hasOwn(params, "waiting") : !params.waiting)) {
        throw new Error("Invalid lane report parameters");
      }
      const target = params.status === "waiting" ? params.waiting : undefined;
      if (target?.kind === "approval" && !observations(ctx).approvals.has(target.id)) {
        throw new Error("Lane approval wait requires an observed pending native tool approval");
      }
      if (target?.kind === "job" && !ctx.getAsyncJobSnapshot()?.running.some(job => job.id === target.id)) {
        throw new Error("Lane job wait requires a running native session job");
      }
      const references = params.evidence ?? [];
      const ids = new Set<string>();
      if (target?.kind === "tool") ids.add(target.id);
      for (const item of references) if (item.kind === "tool") ids.add(item.toolCallId);
      const branch = ids.size ? ctx.sessionManager.getBranch() : [];
      const records = toolRecords(branch, ids);
      if (target?.kind === "tool") {
        const call = records.calls.get(target.id);
        if (!call || observations(ctx).ended.has(target.id) || records.results.has(target.id) || target.id === id || call.name === "lane_report" ||
            !collectPendingToolCalls(branch).some(item => item.toolCallId === target.id && item.toolName === call.name)) {
          throw new Error("Lane tool wait requires an actual pending native tool call");
        }
      }
      const selected = references.map(item => item.kind === "file"
        ? fileEvidence(item.path, ctx.cwd) : toolEvidence(item.toolCallId, records));
      const event: LaneReportEvent = {
        type: "superagent-lane-report", sessionId: ctx.sessionManager.getSessionId(), reportId: id,
        report: { status: params.status, summary: params.summary, evidence: selected,
          ...(params.status === "progress" ? {} : { waiting: params.waiting }) },
      };
      // Eval bridges return nested details to the kernel, not a toolResult
      // message. The same native journal event survives that path and replay.
      pi.appendEntry("superagent-lane-report", event);
      return { content: [{ type: "text", text: `Recorded lane ${params.status} observation in the native tool result.` }], details: event };
    },
  });
}
