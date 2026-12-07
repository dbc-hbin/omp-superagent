import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { sep } from "node:path";
import type { ExtensionAPI, Skill } from "@oh-my-pi/pi-coding-agent";

// Canonical skill IDs match the commands. Older revisions used the legacy IDs
// as aliases and as pointer tags, including during the canonical skill rollout.
export const superkitWorkflows = [
  ["super-plan", "ulw-plan"],
  ["super-run", "ulw-execute"],
  ["super-loop", "ulw-loop"],
  ["super-graph", "mass-ulw"],
  ["super-research", "ulw-research"],
] as const;

const canonicalSuperkitSkills = ["super", ...superkitWorkflows.map(([command]) => command)] as const;
const legacySuperkitSkills = ["ultrawork", ...superkitWorkflows.map(([, id]) => id)] as const;

export type SuperkitSkill = Readonly<Pick<Skill, "name" | "filePath">>;

export function packageSuperkitSkills(skills: readonly SuperkitSkill[], packagePath: string): SuperkitSkill[] {
  return skills.filter(({ name, filePath }) => {
    if (!filePath.startsWith(packagePath + sep)) return false;
    assert(realpathSync(filePath).startsWith(packagePath + sep), `Managed Superkit skill leaves its package: ${name}`);
    return true;
  });
}

export function managedSuperkitSkillPaths(pi: ExtensionAPI, packagePath: string): string {
  const ids = new Set<string>([...canonicalSuperkitSkills, ...legacySuperkitSkills]);
  const skills = packageSuperkitSkills(pi.getCommands().flatMap(command => {
    const name = command.name.slice("skill:".length);
    return command.source === "skill" && command.name.startsWith("skill:") && command.path && ids.has(name)
      ? [{ name, filePath: command.path }] : [];
  }), packagePath);
  return `Packaged SUPER workflow files admitted by native OMP: ${JSON.stringify(Object.fromEntries(skills.map(({ name, filePath }) => [name, filePath])))}`;
}
