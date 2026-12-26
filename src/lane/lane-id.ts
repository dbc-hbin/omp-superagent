import { shortDigest } from "../contracts";

export function laneIdForInput(inputId: string): string {
  return `lane-${shortDigest(inputId)}`;
}

export function cronLaneId(jobId: string): string {
  return `cron-${shortDigest(jobId)}`;
}

export function isCronLane(id: string): boolean {
  return /^cron-[a-f0-9]{24}$/.test(id);
}
