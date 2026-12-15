import { createHash } from "node:crypto";

export function laneIdForInput(inputId: string): string {
  return `lane-${createHash("sha256").update(inputId).digest("hex").slice(0, 24)}`;
}

export function cronLaneId(jobId: string): string {
  return `cron-${createHash("sha256").update(jobId).digest("hex").slice(0, 24)}`;
}

export function isCronLane(id: string): boolean {
  return /^cron-[a-f0-9]{24}$/.test(id);
}
