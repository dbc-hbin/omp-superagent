import { copyFile, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

export const agyProfileName = "superagent-superkit";

const nativeTools = `Call this session's native tools directly using their advertised schemas. Use the
session's MCP interface for server tools, including Superagent management and memory.
No script, workflow discovery or capability probe is a prerequisite for a tool call.
Use code for processing data and native workflows for independent agents, not for
routing tool calls. Keep permissions, cancellation and waits with AGY. Never retry a
denial or cancellation elsewhere, or repeat an effect whose outcome is uncertain.`;

// Adapt the plugin's execution boundary, never the CLI or its generated tool descriptions.
// Keep the upstream role, Superstack, hooks, references and attribution in the same tree.
function nativeResource(path: string, text: string): string {
  switch (path) {
    case "rules/AGENTS.md":
      return text.replace(/^## Code mode by default\n[\s\S]*?(?=^## |(?![\s\S]))/m,
        "## Code mode by default\n\n" + nativeTools + "\n\n");
    case "skills/code-mode/SKILL.md":
      return `---
name: code-mode
description: Batch independent work and reduce results with native AGY tools and scoped MCP.
disable-model-invocation: true
---

# Native code mode

Apply [turn entry](../super/references/agy-contract.md#turn-entry) and the
[tool policy](../../rules/AGENTS.md#code-mode-by-default). Parallelize independent reads.
Preflight every target before ordered writes. Use [patterns](references/patterns.md)
for selection, verification and recovery. Keep source locations, failures and omissions.
Use [native dispatch](../run-parallel-work-batch/references/native-dispatch.md) for
independent reasoning and [measurement](references/measurement.md) only on request.
Moonshot requires a managed OMP lane.
`;
    case "skills/code-mode/references/patterns.md":
      return text.replace(/^## Select and read[\s\S]*?(?=^## Diagnose and verify)/m, `## Select and read

Select authorized paths and ranges first. Read with native tools. To reduce already
collected plain text with [read-evidence.py](../scripts/read-evidence.py), pass reads
as a map of source IDs to text, optional select as newline-separated IDs, optional
needle as a literal and budget as the UTF-8 output limit in Args. Never pass tool
specifications. Inspect errors and omissions. Retrieve required missing ranges.

## Preflight a change set

Check scope, aliases, expected originals and unique matches before any edits.
Use conditional edits when available. Stop on drift, inspect partial effects and
never replay a batch. Preserve unrelated work.

`).replace("current bridge schemas", "current tool schemas").replace("controls through the bridge when supported", "controls")
        .replace(/^\| Tool missing from the bridge .*$/m, "| Missing tool | Report the specific capability if it blocks work. |");
    case "skills/code-mode/scripts/read-evidence.py":
      // Keep the pure selection and projection algorithms. The script gets data, never tool names.
      return text.replace(/^async def read_one\(spec\):[\s\S]*?(?=^log\(project\()/m, `reads = args["reads"]
selection = args.get("select")
keys = select_reads(reads, selection)
results = [reads[key] for key in keys]
`).replace('"calls": len(keys) + int(selection is not None)', '"calls": 0');
    case "skills/super/references/agy-contract.md":
      return text.replace(/^- \[Native code mode\]\(#code-execution\)[\s\S]*?(?=^- |^$)/m,
        "- Use the worker's own native tools and [code mode](#code-execution). Pass the required instructions, never additional authority.\n")
        .replace(/^## Code execution\n\n[\s\S]*?(?=\n\n)/m,
          "## Code execution\n\nFollow the [tool policy](../../../rules/AGENTS.md#code-mode-by-default). Live schemas override examples.");
    case "skills/run-parallel-work-batch/references/native-dispatch.md":
      return text.replace(/Use [^\n.]*\bcall_tool\b[^\n.]*\. /, "");
    case "skills/superstack/references/principles/validate-system-boundaries.md":
      return text.replace("A workflow's `call_tool` returns text. Parse it", "Parse returned text");
    case "skills/code-mode/references/measurement.md":
      return text.replaceAll("call_tool", "workflow dispatch")
        .replace(/^For the \[read workflow\][\s\S]*?(?=\n\n)/m,
          "The [data projection](../scripts/read-evidence.py) makes no internal calls. Count the original native reads as direct attempts, not workflow calls.");
    default: return text;
  }
}

export async function buildAgyProfile(source: string, workspace: string): Promise<void> {
  const discovery = join(workspace, ".agents");
  const plugin = join(discovery, "plugins", agyProfileName);
  await mkdir(plugin, { recursive: true });
  // Hide only the standalone copy for this workspace. Otherwise both sets of rules load.
  await writeFile(join(discovery, "plugins.json"), JSON.stringify({ exclude: ["agy-superkit"] }));
  const manifest = JSON.parse(await readFile(join(source, "plugin.json"), "utf8"));
  await writeFile(join(plugin, "plugin.json"), JSON.stringify({ ...manifest, name: agyProfileName }));
  async function copy(relative: string): Promise<void> {
    for (const entry of await readdir(join(source, relative), { withFileTypes: true })) {
      const path = relative ? relative + "/" + entry.name : entry.name;
      const from = join(source, path), to = join(plugin, path);
      if (path === "plugin.json") continue;
      if (entry.isDirectory()) {
        await mkdir(to);
        await copy(path);
      } else if (!entry.isFile()) throw new Error(`Unexpected AGY plugin resource: ${path}`);
      else if (/^(rules|skills)\/.*\.(md|py)$/.test(path)) {
        const body = nativeResource(path, await readFile(from, "utf8"));
        if (/\bcall_tool\b/.test(body)) throw new Error(`Unsupported workflow tool dependency: ${path}`);
        await writeFile(to, body);
      } else await copyFile(from, to);
    }
  }
  await copy("");
}
