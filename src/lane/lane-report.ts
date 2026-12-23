import { isAbsolute, normalize } from "node:path";
import { isRecord } from "@oh-my-pi/pi-utils/type-guards";


export type LaneWaitTarget =
  | { kind: "tool" | "approval" | "job"; id: string; target: string }
  | { kind: "dependency"; target: string };

export interface LaneEvidence {
  kind: "file" | "tool";
  ref: string;
  fingerprint: string;
}

export interface LaneReport {
  status: "progress" | "waiting" | "resolved";
  summary: string;
  evidence: LaneEvidence[];
  waiting?: LaneWaitTarget;
}

export interface LaneReportEvent {
  type: "superagent-lane-report";
  sessionId: string;
  reportId: string;
  report: LaneReport;
}

export function laneWaitKey(waiting: LaneWaitTarget): string {
  return JSON.stringify([waiting.kind, waiting.kind === "dependency" ? waiting.target : waiting.id]);
}

const text = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
const keys = (value: Record<string, unknown>, names: string[]) =>
  Object.keys(value).every(key => names.includes(key));

function isLaneWaitTarget(value: unknown): value is LaneWaitTarget {
  return isRecord(value) && text(value.target) && (value.kind === "dependency"
    ? keys(value, ["kind", "target"])
    : (value.kind === "tool" || value.kind === "approval" || value.kind === "job") &&
      keys(value, ["kind", "id", "target"]) && text(value.id));
}

function isLaneReport(value: unknown): value is LaneReport {
  if (!isRecord(value) || !keys(value, ["status", "summary", "evidence", "waiting"]) ||
      (value.status !== "progress" && value.status !== "waiting" && value.status !== "resolved") ||
      !text(value.summary) || value.summary.length > 4000 || !Array.isArray(value.evidence) ||
      value.evidence.length > 32 || (value.status !== "waiting" && value.evidence.length === 0)) return false;
  if (value.evidence.some(item => !isRecord(item) || !keys(item, ["kind", "ref", "fingerprint"]) ||
      (item.kind !== "file" && item.kind !== "tool") || !text(item.ref) ||
      (item.kind === "file" && (!isAbsolute(item.ref) || normalize(item.ref) !== item.ref)) ||
      typeof item.fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(item.fingerprint))) return false;
  return value.status === "progress" ? !Object.hasOwn(value, "waiting") : isLaneWaitTarget(value.waiting);
}

/** Parse only the structured native result, never receipt text or a claimed event in content. */
export function parseLaneReportResult(result: unknown): LaneReportEvent | null {
  try {
    if (!isRecord(result) || result.isError === true || !isRecord(result.details)) return null;
    const event = result.details;
    if (!keys(event, ["type", "sessionId", "reportId", "report"]) ||
        event.type !== "superagent-lane-report" || !text(event.sessionId) || !text(event.reportId) ||
        !isLaneReport(event.report)) return null;
    return { type: event.type, sessionId: event.sessionId, reportId: event.reportId, report: event.report };
  } catch {
    // Malformed native details must not escape into the head's event loop.
    return null;
  }
}
