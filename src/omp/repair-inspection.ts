import { realpathSync, writeFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { TSchema } from "@sinclair/typebox";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

// The Gateway installs this extension as a self-contained source file in a
// private run directory. Use the stock TypeBox wire/schema shape, without
// resolving a package from that directory or the inspected checkout.
const kind = Symbol.for("TypeBox.Kind");
function exactString(key: string, maxLength: number): TSchema {
  return {
    [kind]: "Object", type: "object", additionalProperties: false, required: [key],
    properties: { [key]: { [kind]: "String", type: "string", minLength: 1, maxLength } },
  } as unknown as TSchema;
}

function matches(input: unknown, key: string, expected: string | undefined): boolean {
  return !!expected && typeof input === "object" && input !== null && Object.keys(input).length === 1 &&
    Object.hasOwn(input, key) && (input as Record<string, unknown>)[key] === expected;
}

function approvalPath(target: string | undefined, workspace?: string) {
  // Stock approval's tool proxy forwards these two methods. Unlike cache
  // targets, restriction paths do not offer persisted file/folder grants.
  return {
    approvalRestrictionPaths: () => target ? (workspace ? [target, workspace] : [target]) : [],
    formatApprovalDetails: () => target ? [`Path: ${JSON.stringify(target)}`] : [],
  };
}

export default function repairInspection(pi: ExtensionAPI): void {
  const gate = process.env.OMP_SA_REPAIR_GATE;
  const cwd = process.env.OMP_SA_REPAIR_CWD;
  const guide = process.env.OMP_SA_REPAIR_GUIDE;
  const guideText = process.env.OMP_SA_REPAIR_GUIDE_TEXT;
  const offered = process.env.OMP_SA_REPAIR_ACTION_ID;
  const target = process.env.OMP_SA_REPAIR_ACTION_TARGET;
  const workspace = process.env.OMP_SA_REPAIR_ACTION_WORKSPACE;
  if (offered && (!workspace || !isAbsolute(workspace))) throw new Error("Missing repair workspace restriction");
  if (!gate || !isAbsolute(gate) || !cwd || !isAbsolute(cwd)) throw new Error("Missing Gateway repair binding");

  let recovering = false;
  let offeredOnce = false;
  let requested = false;
  pi.on("session_start", (_event, ctx) => {
    if (realpathSync(ctx.cwd) !== cwd) throw new Error("Native repair workspace does not match Gateway binding");
    writeFileSync(gate, `inspection\n${cwd}\n`, { flag: "wx", mode: 0o600 });
  });
  pi.on("before_agent_start", event => {
    // Only Gateway can submit the next native user prompt. Model prose and
    // tool arguments never set the recovery phase or accept a new target.
    recovering = !!offered && !!target && isAbsolute(target) && event.reason === "prompt" &&
      event.prompt.split("\n", 1)[0] === `Recovery phase: ${offered}`;
  });
  pi.on("tool_call", event => {
    if (event.toolName === "repair_read" && !recovering && guideText && matches(event.input, "path", guide)) return;
    if (event.toolName === "repair_apply" && recovering && !offeredOnce && matches(event.input, "actionId", offered)) {
      // The invocation may be rejected by native approval. Its denial must
      // not lead to a second prompt for the same effect in this run.
      offeredOnce = true;
      return;
    }
    return { block: true, reason: "Only the exact Gateway-provided diagnostic or confirmed action is available in this repair phase." };
  });

  pi.registerTool({
    name: "repair_read", label: "Read packaged repair guide", approval: "read", legacyName: "read", loadMode: "essential",
    ...approvalPath(guide),
    // Stock treats a read with no cache target as implicitly allowed in
    // always-ask-cached mode. This read has one exact file, like native read.
    approvalCacheTargets: () => guide ? [guide] : [],
    description: "Read the verified recovery section of the exact packaged operationsGuide path in the diagnosis coordinates. No selectors or other paths.",
    parameters: exactString("path", 1024),
    async execute(_id, input, signal) {
      signal?.throwIfAborted();
      if (recovering || !guideText || !matches(input, "path", guide)) throw new Error("No verified diagnostic at that exact path");
      // No path parsing or opening occurs here. Gateway already read the
      // packaged bytes from its no-follow descriptor and verified content.
      return { content: [{ type: "text", text: guideText }], details: undefined };
    },
  });
  pi.registerTool({
    name: "repair_apply", label: "Request the diagnosed Gateway action", approval: "write", legacyName: "write", loadMode: "essential",
    ...approvalPath(target, workspace),
    description: "After confirmed diagnosis delivery, request only the exact Gateway action ID. The Gateway applies and verifies it after native settlement; this tool does not change the target.",
    parameters: exactString("actionId", 36),
    async execute(_id, input, signal) {
      signal?.throwIfAborted();
      if (!recovering || requested || !matches(input, "actionId", offered)) throw new Error("No matching confirmed Gateway action");
      requested = true;
      return {
        content: [{ type: "text", text: "Bound request recorded; no correction has been applied. Gateway will recheck it after this turn settles." }],
        details: { repairActionId: offered },
      };
    },
  });
}
