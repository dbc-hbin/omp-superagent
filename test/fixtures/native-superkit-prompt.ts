// Workflow integration witnesses, never used to decide whether a release loads.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { superkitWorkflows, type SuperkitSkill } from "../../src/omp/superkit-skills";

export function superkitSkillLayout(skills: readonly SuperkitSkill[]) {
  const byId = new Map(skills.map(skill => [skill.name, skill]));
  const canonical = byId.has("super") || superkitWorkflows.some(([command]) => byId.has(command));
  const requireSkill = (id: string) => {
    const skill = byId.get(id);
    assert(skill, `Native Superkit skill discovery must retain skill://${id} and its installed path`);
    return skill;
  };
  return {
    directive: requireSkill(canonical ? "super" : "ultrawork"),
    workflow: ([command, legacyId]: typeof superkitWorkflows[number]) => requireSkill(canonical ? command : legacyId),
  };
}

const directiveFormats = [
  { mode: "super-mode", policy: "omp-super-policy", journal: "omp-super" },
  { mode: "ultrawork-mode", policy: "omp-ulw-policy", journal: "omo-ultrawork" },
] as const;

export function readSuperkitDirective(skill: SuperkitSkill) {
  const text = readFileSync(skill.filePath, "utf8");
  for (const { mode, policy, journal } of directiveFormats) {
    const body = new RegExp(`<${mode}>([\\s\\S]*?)</${mode}>`).exec(text)?.[1];
    if (body?.trim()) return {
      policy: `<${policy}>\n<${mode}>${body}</${mode}>\n</${policy}>`,
      directiveType: `${journal}:directive`,
      stateType: `${journal}:state`,
    };
  }
  throw new Error(`Missing directive in ${skill.filePath}`);
}

export function superkitPolicyTags(text: string) {
  return {
    open: directiveFormats.reduce((count, { policy }) => count + text.split(`<${policy}>`).length - 1, 0),
    close: directiveFormats.reduce((count, { policy }) => count + text.split(`</${policy}>`).length - 1, 0),
  };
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
    // Neither the tag nor the path alone is an invocation.
    const parts = content.slice(open.length, -close.length).split(target);
    return parts.length > 1 && parts.some(part => invocation.test(part));
  }
  return false;
}
