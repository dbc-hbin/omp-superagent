import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { sep } from "node:path";
import type { ExtensionAPI, Skill } from "@oh-my-pi/pi-coding-agent";
import { SUPERKIT_WORKFLOWS } from "../contracts";

// Canonical skill IDs match the commands. Older revisions used the legacy IDs
// as aliases and as pointer tags, including during the canonical skill rollout.
export const superkitWorkflows = SUPERKIT_WORKFLOWS.map(([command, legacy]) => [command, legacy] as const);

export type SuperkitSkill = Readonly<Pick<Skill, "name" | "filePath">>;

export function packageSuperkitSkills(skills: readonly SuperkitSkill[], packagePath: string): SuperkitSkill[] {
  return skills.filter(({ name, filePath }) => {
    if (!filePath.startsWith(packagePath + sep)) return false;
    assert(realpathSync(filePath).startsWith(packagePath + sep), `Managed Superkit skill leaves its package: ${name}`);
    return true;
  });
}

export function managedSuperkitSkillPaths(pi: ExtensionAPI, packagePath: string): string {
  const ids = new Set<string>(["super", "ultrawork", ...superkitWorkflows.flat()]);
  const skills = packageSuperkitSkills(pi.getCommands().flatMap(command => {
    const name = command.name.slice("skill:".length);
    return command.source === "skill" && command.name.startsWith("skill:") && command.path && ids.has(name)
      ? [{ name, filePath: command.path }] : [];
  }), packagePath);
  return `Packaged SUPER workflow files admitted by native OMP: ${JSON.stringify(Object.fromEntries(skills.map(({ name, filePath }) => [name, filePath])))}`;
}
