// Workflow integration witnesses, never used to decide whether a release loads.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { superkitWorkflows, type SuperkitSkill } from "../../src/omp/superkit-skills";

export function superkitSkillLayout(skills: readonly SuperkitSkill[]) {
  const byId = new Map(skills.map(skill => [skill.name, skill]));
  const requireSkill = (id: string) => {
    const skill = byId.get(id);
    assert(skill, `Native Superkit skill discovery must retain skill://${id} and its installed path`);
    return skill;
  };
  return {
    directive: requireSkill("super"),
    workflow: (command: typeof superkitWorkflows[number]) => requireSkill(command),
  };
}

export function readSuperkitDirective(skill: SuperkitSkill) {
  const text = readFileSync(skill.filePath, "utf8");
  const body = /<super-mode>([\s\S]*?)<\/super-mode>/.exec(text)?.[1];
  assert(body?.trim(), `Missing directive in ${skill.filePath}`);
  return {
    policy: `<omp-super-policy>\n<super-mode>${body}</super-mode>\n</omp-super-policy>`,
    directiveType: "omp-super:directive",
    stateType: "omp-super:state",
  };
}

export function superkitPolicyTags(text: string) {
  return {
    open: text.split("<omp-super-policy>").length - 1,
    close: text.split("</omp-super-policy>").length - 1,
  };
}

export function matchesSuperkitPointer(content: unknown, command: typeof superkitWorkflows[number], skill: SuperkitSkill): boolean {
  if (typeof content !== "string") return false;
  const path = skill.filePath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const target = new RegExp(`(?:^|(?<=[\\s\`"'(<]))(?:${path}|skill://${skill.name})(?=$|[\\s\`"')>,;!?]|\\.(?=$|\\s))`, "g");
  const invocation = new RegExp(`(?:^|[^\\w./\\\\-])/?${command}(?![\\w/\\\\-]|\\.[\\w-])`);
  const open = `<omp-${command}-pointer>`;
  const close = `</omp-${command}-pointer>`;
  if (!content.startsWith(open) || !content.endsWith(close)) return false;
  // Neither the tag nor the path alone is an invocation.
  const parts = content.slice(open.length, -close.length).split(target);
  return parts.length > 1 && parts.some(part => invocation.test(part));
}
