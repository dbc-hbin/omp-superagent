import type { Database } from "bun:sqlite";
import { isAbsolute, normalize } from "node:path";
import { Type } from "@sinclair/typebox/type";
import { Value } from "@sinclair/typebox/value";
import type { Lane } from "../contracts";
import { validWorkerDirectory } from "../worker/worker-destination";
import { workerScratchLaneId } from "../worker/worker-scratch-path";
import { workerCheckoutSchema, workerDirectorySchema, workerRevisionSchema, type RemotePlacement } from "../worker/worker-wire";

export interface LaneRow {
  readonly data: string;
  /** Missing only when opening a pre-migration ledger read-only. */
  readonly remote?: string | null;
}

const workerFields = {
  workerId: Type.String({ pattern: "^[A-Za-z0-9_-]{1,128}(?![\\s\\S])" }),
  stateDir: Type.String(),
};
const strict = { additionalProperties: false };
const remoteSchema = Type.Union([
  Type.Object({
    ...workerFields,
    repoId: Type.String({ pattern: "^[a-f0-9]{64}(?![\\s\\S])" }),
    revision: workerRevisionSchema,
    subdir: Type.String({ maxLength: 2048 }),
    workerCheckout: Type.Optional(workerCheckoutSchema),
  }, strict),
  Type.Object({ ...workerFields, directory: workerDirectorySchema }, strict),
]);

function parseRemote(json: string, laneId: string): RemotePlacement {
  const parsed: unknown = JSON.parse(json);
  if (!Value.Check(remoteSchema, parsed)
    || !isAbsolute(parsed.stateDir) || normalize(parsed.stateDir) !== parsed.stateDir || /[\r\n\0]/.test(parsed.stateDir))
    throw new Error("Invalid durable remote lane placement");
  const scratchLane = "directory" in parsed ? workerScratchLaneId(parsed.directory.requested) : undefined;
  const validWorkspace = "directory" in parsed
    ? validWorkerDirectory(parsed.directory.requested) && (scratchLane === undefined || scratchLane === laneId)
      && parsed.directory.cwd.startsWith("/") && validWorkerDirectory(parsed.directory.cwd)
    : !/[\\\u0000-\u001f\u007f]/.test(parsed.subdir)
      && (!parsed.subdir || parsed.subdir.split("/").every(part => part && part !== "." && part !== ".." && part.toLowerCase() !== ".git"));
  if (!validWorkspace) throw new Error("Invalid durable remote lane placement");
  return parsed;
}

/** Placement is a separate immutable SQLite field; state-only updates do not rewrite it. */
export function laneData({ remote: _placement, ...lane }: Lane): string {
  return JSON.stringify(lane);
}

export function toLane(row: LaneRow): Lane {
  const { remote: _placement, ...lane } = JSON.parse(row.data) as Lane;
  if (lane.engine !== undefined && lane.engine !== "omp" && lane.engine !== "agy") throw new Error("Invalid durable lane engine");
  return { ...lane, engine: lane.engine ?? "omp", ...(row.remote == null ? {} : { remote: parseRemote(row.remote, lane.id) }),
    model: lane.model ?? null, modelReason: lane.modelReason ?? null,
    modelPreset: lane.modelPreset ?? null, modelPresetSnapshot: lane.modelPresetSnapshot ?? null };
}

export function readLaneRows(db: Database): Lane[] {
  // Status can read a legacy ledger before any process opens the writer.
  return db.query<LaneRow, []>("SELECT * FROM lanes ORDER BY rowid").all().map(toLane);
}

export function lanePlacement(lane: Lane) {
  return lane.remote ? { target: "remote" as const, ...lane.remote } : { target: "local" as const };
}
