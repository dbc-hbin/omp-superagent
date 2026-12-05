import { createHash } from "node:crypto";

export function laneIdForInput(inputId: string): string {
  return `lane-${createHash("sha256").update(inputId).digest("hex").slice(0, 24)}`;
}
