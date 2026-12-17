import { Type, type Static } from "@sinclair/typebox/type";
import { Value } from "@sinclair/typebox/value";
import type { LanePresetSnapshot } from "../contracts";
import { workspaceCheckSchema } from "../lane/completion-schema";
import { validWorkerDirectory } from "./worker-destination";
import { workerCheckoutSchema, workerDirectorySchema, workerLaneIdSchema, workerLaunchModelSchema, workerMemoryProjectSchema,
  workerRevisionSchema, type WorkerPolicy } from "./worker-wire";

export class WorkerRefusal extends Error {}

const strict = { additionalProperties: false } as const;
const end = "(?![\\s\\S])";
const text = Type.String({ minLength: 1, maxLength: 4096, pattern: `^[^\\u0000-\\u001f\\u007f]+${end}` });
const absolute = Type.String({ maxLength: 4096, pattern: `^/[^\\u0000-\\u001f\\u007f]*${end}` });
const id = Type.String({ minLength: 1, maxLength: 128, pattern: `^[a-zA-Z0-9][a-zA-Z0-9_-]*${end}` });
const repoId = Type.String({ pattern: `^[0-9a-f]{64}${end}` });
const generation = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const subdir = Type.String({ maxLength: 2048, pattern: `^[^\\\\\\u0000-\\u001f\\u007f]*${end}` });
const workspaceFields = {
  repoId,
  revision: workerRevisionSchema,
  subdir,
  workerCheckout: Type.Optional(workerCheckoutSchema),
};
const workspace = Type.Object(workspaceFields, strict);
const currentWorkspace = Type.Object({ repoId, subdir, current: Type.Literal(true) }, strict);
const laneFields = { generation, laneId: workerLaneIdSchema };
const directoryFields = { directory: workerDirectorySchema };
const laneRefSchema = Type.Union([Type.Object({ ...workspaceFields, ...laneFields }, strict),
  Type.Object({ ...directoryFields, ...laneFields }, strict)]);
const role = Type.String({ pattern: `^[a-zA-Z][a-zA-Z0-9_-]{0,127}${end}` });
type NativeLevel = NonNullable<LanePresetSnapshot["defaultThinkingLevel"]>;
// Worker protocol v1 (host-owner/src/worker_rpc.rs), not the installed catalog.
const workerLevels = ["auto", "minimal", "low", "medium", "high", "xhigh", "max"] as const satisfies readonly `${NativeLevel}`[];
const launch = Type.Object({
  model: Type.Optional(workerLaunchModelSchema),
  modelPreset: Type.Optional(Type.Object({
    name: role,
    preset: Type.Object({
      modelRoles: Type.Record(role, text, { ...strict, maxProperties: 128 }),
      defaultThinkingLevel: Type.Optional(Type.Union(workerLevels.map(level => Type.Literal(level as NativeLevel)))),
    }, strict),
  }, strict)),
  subagentConcurrency: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
  memorySync: Type.Optional(Type.Literal(true)),
  memoryProject: Type.Optional(workerMemoryProjectSchema),
}, strict);
const envelope = { version: Type.Literal(1) };
const bound = { ...envelope, workerId: id, ref: laneRefSchema };
const request = Type.Union([
  Type.Object({ ...envelope, op: Type.Literal("describe"), workspace: Type.Optional(Type.Union([
    workspace, currentWorkspace, Type.Object({ requested: text }, strict), Type.Object(directoryFields, strict),
  ])) }, strict),
  Type.Object({ ...envelope, op: Type.Literal("allocate-empty"), workerId: id, laneId: workerLaneIdSchema }, strict),
  Type.Object({ ...bound, op: Type.Literal("probe"), reconcile: Type.Optional(Type.Literal(true)) }, strict),
  Type.Object({ ...bound, op: Type.Literal("verify"), sessionId: text, check: workspaceCheckSchema }, strict),
  Type.Object({ ...bound, op: Type.Literal("open"), launch }, strict),
  Type.Object({ ...bound, op: Type.Literal("attach") }, strict),
]);
const policySchema = Type.Object({
  workerId: id, stateDir: absolute,
  repos: Type.Array(Type.Object({
    id: repoId, cwd: absolute,
    currentWorkspace: Type.Optional(Type.Literal(true)),
    trustedCheckout: Type.Optional(Type.Literal(true)),
  }, strict), { maxItems: 128 }),
  capacity: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
  command: Type.Array(text, { minItems: 1, maxItems: 64 }),
  direct: Type.Optional(Type.Literal(true)),
  pathPlacement: Type.Optional(Type.Literal(true)),
  nativeProfile: Type.Optional(Type.Literal(true)),
}, strict);

export function parseWorkerRequest(line: Buffer): Static<typeof request> {
  let payload: unknown;
  try { payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(line)); }
  catch { throw new WorkerRefusal("Invalid worker request JSON"); }
  if (!Value.Check(request, payload)) throw new WorkerRefusal("Invalid worker request");
  if (payload.op === "allocate-empty") return payload;
  if ((payload.op === "open" || payload.op === "attach" || payload.op === "verify" || payload.op === "probe" && payload.reconcile) && payload.ref.generation === 0)
    throw new WorkerRefusal("Invalid worker generation");
  const placement = payload.op === "describe" ? payload.workspace : payload.ref;
  if (placement && ("requested" in placement && !validWorkerDirectory(placement.requested)
    || "directory" in placement && (!validWorkerDirectory(placement.directory.requested)
      || !placement.directory.cwd.startsWith("/") || !validWorkerDirectory(placement.directory.cwd))))
    throw new WorkerRefusal("Invalid worker directory");
  if (payload.op === "open" && (payload.launch.memoryProject && (!payload.launch.memorySync || !("directory" in payload.ref))
    || "directory" in payload.ref && payload.launch.memorySync && !payload.launch.memoryProject))
    throw new WorkerRefusal("Worker directory memory requires a matching project nomination");
  const subdir = payload.op === "open" && payload.launch.memoryProject ? payload.launch.memoryProject.subdir
    : placement && "subdir" in placement ? placement.subdir : undefined;
  if (subdir && subdir.split("/").some(part => part === "" || part === "." || part === ".." || part.toLowerCase() === ".git"))
    throw new WorkerRefusal("Invalid worker subdirectory");
  return payload;
}

export function parseWorkerPolicy(value: unknown): WorkerPolicy {
  if (!Value.Check(policySchema, value) || !value.command[0]?.startsWith("/")
    || value.pathPlacement && !value.direct || !value.pathPlacement && !value.repos.length
    || value.nativeProfile && (!value.direct || !value.pathPlacement)
    || value.direct && value.repos.some(repo => repo.currentWorkspace || repo.trustedCheckout))
    throw new WorkerRefusal("Invalid worker policy");
  if (new Set(value.repos.map(repo => repo.id)).size !== value.repos.length)
    throw new WorkerRefusal("Worker policy has duplicate repository identities");
  return value;
}
