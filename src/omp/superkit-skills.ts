import assert from "node:assert/strict";
import { readFileSync, realpathSync } from "node:fs";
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

export function superkitSkillLayout(skills: readonly SuperkitSkill[]) {
  const byId = new Map(skills.map(skill => [skill.name, skill]));
  // Select one complete vocabulary from native IDs, not directory names. A
  // partially migrated package must not fall back to individual legacy skills.
  const canonical = canonicalSuperkitSkills.some(id => byId.has(id));
  const ids = canonical ? canonicalSuperkitSkills : legacySuperkitSkills;
  const requireSkill = (id: string) => {
    const skill = byId.get(id);
    assert(skill, `Native Superkit skill discovery must retain skill://${id} and its installed path`);
    return skill;
  };
  for (const id of ids) requireSkill(id);
  return {
    directive: requireSkill(ids[0]),
    workflow: ([command, legacyId]: typeof superkitWorkflows[number]) => requireSkill(canonical ? command : legacyId),
  };
}

export function readSuperkitDirective(skill: SuperkitSkill): string {
  const directive = /<ultrawork-mode>([\s\S]*?)<\/ultrawork-mode>/.exec(readFileSync(skill.filePath, "utf8"))?.[1];
  assert(directive && directive.trim(), `Managed Superkit must ship a directive in its installed ${skill.name} skill`);
  return directive;
}

export function matchesSuperkitPointer(content: unknown, [command, legacyId]: typeof superkitWorkflows[number], skill: SuperkitSkill): boolean {
  if (typeof content !== "string") return false;
  const path = skill.filePath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const target = new RegExp(`(?:^|(?<=[\\s\`"'(<]))(?:${path}|skill://${skill.name})(?=$|[\\s\`"')>,;!?]|\\.(?=$|\\s))`, "g");
  const invocation = new RegExp(`(?:^|[^\\w./\\\\-])/?${command}(?![\\w/\\\\-]|\\.[\\w-])`);
  for (const id of [command, legacyId]) {
    const open = `<omp-${id}-pointer>`;
    const close = `</omp-${id}-pointer>`;
    if (!content.startsWith(open) || !content.endsWith(close)) continue;
    // A command embedded only in the tag or path is not a named invocation;
    // a path prefix followed by another segment/extension is not the target.
    const parts = content.slice(open.length, -close.length).split(target);
    return parts.length > 1 && parts.some(part => invocation.test(part));
  }
  return false;
}
