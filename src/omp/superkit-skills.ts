import { lstatSync } from "node:fs";
import { join } from "node:path";

// Canonical skill IDs match the commands. Older revisions used the legacy IDs
// as aliases and as pointer tags, including during the canonical skill rollout.
export const superkitWorkflows = [
  ["super-plan", "ulw-plan"],
  ["super-run", "ulw-execute"],
  ["super-loop", "ulw-loop"],
  ["super-graph", "mass-ulw"],
  ["super-research", "ulw-research"],
] as const;

export const canonicalSuperkitSkills = ["super", ...superkitWorkflows.map(([command]) => command)] as const;
export const legacySuperkitSkills = ["ultrawork", ...superkitWorkflows.map(([, id]) => id)] as const;

// Select the layout for the whole revision: the probe rejects incomplete
// canonical packages rather than falling back to individual legacy aliases.
export function hasCanonicalSuperkitSkills(packagePath: string): boolean {
  return canonicalSuperkitSkills.some(id =>
    lstatSync(join(packagePath, "skills", id, "SKILL.md"), { throwIfNoEntry: false }) !== undefined);
}

export function matchesSuperkitPointer(content: unknown, [command, legacyId]: typeof superkitWorkflows[number], target: string): boolean {
  if (typeof content !== "string") return false;
  for (const id of [command, legacyId]) {
    const open = `<omp-${id}-pointer>`;
    const close = `</omp-${id}-pointer>`;
    if (!content.startsWith(open) || !content.endsWith(close)) continue;
    // The wrapper and canonical skill path can both contain the command.
    const body = content.slice(open.length, -close.length);
    return body.includes(target) && body.split(target).some(part => part.includes(command));
  }
  return false;
}
