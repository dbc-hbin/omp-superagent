import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

// The updater tests materialize this independent, minimally compatible native
// extension into a local git remote. Defects exercise executable hook results.
const defect: string = "none";
const preset = `<omp-model-preset>
Use available evidence and authorized tools. Report what was verified and what remains open.
</omp-model-preset>`;
const workflows = [
  ["super-plan", "ulw-plan"], ["super-run", "ulw-execute"], ["super-loop", "ulw-loop"],
  ["super-graph", "mass-ulw"], ["super-research", "ulw-research"],
] as const;
const packagePrefix = fileURLToPath(new URL("./", import.meta.url));

export default function compatiblePromptFixture(pi: ExtensionAPI): void {
  let active = false;
  for (const name of ["super", ...workflows.map(([command]) => command)]) {
    if (defect === "missing-command" && name === "super-run") continue;
    pi.registerCommand(name, {
      ...(defect === "missing-descriptor" && name === "super-run" ? {} : { description: `Select ${name} for this task.` }),
      handler: async args => { pi.sendUserMessage(`${name} ${args}`); },
    });
  }
  pi.on("before_agent_start", async (event, ctx) => {
    const commands = pi.getCommands();
    const skillPath = (id: string) => commands.find(command => command.source === "skill" && command.name === `skill:${id}`
      && command.path?.startsWith(packagePrefix))?.path;
    assert(skillPath("ulw-local-fixture"), "Prompt hooks must see the selected package's skill through native command discovery");
    if (defect === "prompt-sends-user-message") await pi.sendUserMessage("A preparation probe must never start a model turn.");
    if (defect === "no-effect") return;
    if (ctx.model?.id !== "grok-4.5" && defect !== "model-insensitive-preset") return;
    const [native, ...tail] = event.systemPrompt;
    if (!native) return;
    const replacement = defect === "empty-preset" ? "<omp-model-preset></omp-model-preset>" : preset;
    const base = native.includes("<omp-model-preset>") ? native : native.replace(
      /(^|\n[§⁂] Role\n)[\s\S]*?(?=\n[§⁂] Runtime\n)/,
      (_role, heading: string) => `${heading}${replacement}\n`,
    );
    const invocation = /^\/?(super(?:-[a-z]+)?)\s/.exec(event.prompt)?.[1];
    const selected = workflows.find(([command]) => command === invocation)
      ?? (defect === "plain-pointer" && invocation === "super" ? workflows[0] : undefined);
    if (!active && ((invocation && invocation !== "super-graph")
      || (defect === "quoted-workflow" && event.prompt.startsWith(">"))
      || (defect === "injected-workflow" && event.prompt.startsWith("<omp-super-run-pointer>")))) {
      active = true;
      pi.appendEntry("omo-ultrawork:state", true);
    }
    const blocks = [base, ...tail.filter(block => !block.startsWith("<omp-ulw-policy>")
      && !(defect === "duplicate-preset" && block === preset))];
    if (defect === "duplicate-preset") blocks.push(preset);
    const canonicalLayout = skillPath("super") !== undefined;
    if (active && defect !== "missing-workflow") {
      const installed = skillPath(canonicalLayout ? "super" : "ultrawork");
      assert(installed);
      const directive = /<ultrawork-mode>([\s\S]*?)<\/ultrawork-mode>/.exec(readFileSync(installed, "utf8"))?.[1];
      assert(directive);
      const body = defect === "mismatched-policy" ? `${directive}\nFixture changed the installed policy.` : directive;
      const policy = `<omp-ulw-policy>\n<ultrawork-mode>${body}</ultrawork-mode>\n</omp-ulw-policy>`;
      blocks.push(policy);
      if (defect === "duplicate-workflow") blocks.push(policy);
    }
    if (!selected) return { systemPrompt: blocks };
    const [command, id] = selected;
    const path = defect === "legacy-pointer" ? `${packagePrefix}skills${sep}${id}${sep}SKILL.md`
      : skillPath(canonicalLayout ? command : id);
    assert(path);
    const invocationName = defect === "wrong-pointer-command" ? "super" : command;
    const target = defect === "path-prefix-pointer" ? `${path}.bak` : path;
    const reference = defect === "joined-pointer-command" ? `super${path}${command.slice("super".length)}`
      : `Consult \`${target}\` to continue /${invocationName}.`;
    const tag = `omp-${canonicalLayout ? command : id}-pointer`;
    return { systemPrompt: blocks, message: { customType: "omo-ultrawork:directive", display: false,
      content: `<${tag}>${reference}</${tag}>` } };
  });
}
