import { lstatSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseEnv } from "node:util";
import { pathIsWithinLexical } from "@oh-my-pi/pi-utils/dirs";
import { checkWorkerFile, readWorkerFile } from "./worker-registration";
import { WorkerRefusal } from "./worker-request";

export const workerDotenvFiles = [".env", ".env.local", ".env.development", ".env.development.local",
  ".env.production", ".env.production.local", ".env.test", ".env.test.local"];
const projectInputs = [...workerDotenvFiles, ".bunfig.toml", "bunfig.toml", ".omp", ".pi", ".claude", ".codex", ".cursor", ".gemini",
  ".opencode", ".agent", ".agents", ".cline", ".windsurf", ".codeium", ".omp-plugin", ".claude-plugin",
  "mcp.json", ".mcp.json", ".vscode/mcp.json", "opencode.json", "opencode.jsonc", "WATCHDOG.yml", "WATCHDOG.yaml"];
const workerBootstrapVariable = /^(?:HOME$|PWD$|PATH$|NODE_ENV$|BUN_|XDG_|(?:OMP|PI)_(?:SUPERAGENT_|AUTH_BROKER_|PROFILE$|APP_NAME$|CONFIG_|CODING_AGENT_DIR$|NATIVES_DIR$))/u;
const thinkingLevels = new Set(["auto", "minimal", "low", "medium", "high", "xhigh", "max"]);
const rolePattern = /^[a-zA-Z][a-zA-Z0-9_-]{0,127}(?![\s\S])/u;
const modelPattern = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*\/[^\s\u0000-\u001f\u007f]+(?![\s\S])/u;

type ProjectSettings<Role extends string | null = string> = { defaultThinkingLevel?: string; modelRoles?: Record<string, Role> };

function inputRefusal(name: string) {
  return new WorkerRefusal(`Worker startup refuses project configuration (${name}); only supported data in an operator-trusted checkout is allowed`);
}

/** Native project dotenv supplies application values, not alternate managed bootstrap inputs. */
export function assertNativeWorkerProjectEnvironment(cwd: string): void {
  for (const name of [".bunfig.toml", "bunfig.toml"]) {
    if (lstatSync(join(cwd, name), { throwIfNoEntry: false }))
      throw new WorkerRefusal("Native worker project cannot provide Bun startup configuration");
  }
  for (const name of workerDotenvFiles) {
    const path = join(cwd, name);
    try {
      const bytes = readWorkerFile(path, 0o644);
      if (!bytes) continue;
      const keys = Object.keys(parseEnv(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
      if (keys.some(key => workerBootstrapVariable.test(key)))
        throw new WorkerRefusal("Native worker project dotenv cannot change managed bootstrap inputs");
    } catch (cause) {
      if (cause instanceof WorkerRefusal) throw cause;
      throw new WorkerRefusal("Native worker project dotenv is not a verified regular file", { cause });
    }
  }
}

function plainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object") return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** Keep the native provider disabled: allow only these typed values into the private launch overlay. */
function readProjectSettings(path: string, json: boolean): ProjectSettings<string | null> {
  const bytes = readWorkerFile(path, 0o644);
  if (!bytes) throw inputRefusal(".omp");
  const content = bytes.toString("utf8");
  const settings: unknown = !content.trim() ? {} : json ? JSON.parse(content) : Bun.YAML.parse(content);
  if (!plainObject(settings)) throw inputRefusal(".omp");
  const result: ProjectSettings<string | null> = {};
  for (const [key, value] of Object.entries(settings)) {
    if (key === "defaultThinkingLevel" && typeof value === "string" && thinkingLevels.has(value)) {
      result.defaultThinkingLevel = value;
    } else if (key === "modelRoles" && plainObject(value)) {
      const roles: Record<string, string | null> = {};
      for (const [role, model] of Object.entries(value)) {
        if (!rolePattern.test(role) || model !== null && !(typeof model === "string" && modelPattern.test(model)))
          throw inputRefusal(".omp");
        roles[role] = model;
      }
      result.modelRoles = roles;
    } else throw inputRefusal(".omp");
  }
  return result;
}

function readProjectOmp(path: string): ProjectSettings {
  const info = lstatSync(path);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o022) !== 0) throw inputRefusal(".omp");
  let yaml: ProjectSettings<string | null> = {}, json: ProjectSettings<string | null> = {};
  for (const name of readdirSync(path)) {
    const file = join(path, name);
    if (name === "config.yml") yaml = readProjectSettings(file, false);
    else if (name === "settings.json") json = readProjectSettings(file, true);
    else if (["AGENTS.md", "RULES.md", "README.md", ".gitignore"].includes(name)) checkWorkerFile(lstatSync(file), 0o644);
    else throw inputRefusal(".omp");
  }
  const { modelRoles: jsonRoles, ...jsonSettings } = json;
  const { modelRoles: yamlRoles, ...yamlSettings } = yaml;
  const settings: ProjectSettings = { ...jsonSettings, ...yamlSettings };
  if (jsonRoles || yamlRoles) {
    // Stock OMP clears a project role back to the profile. A null in --config
    // would instead mask that profile role. Resolve the project layer first.
    const roles: Record<string, string> = {};
    for (const [name, model] of Object.entries({ ...jsonRoles, ...yamlRoles })) {
      if (model !== null) roles[name] = model;
    }
    settings.modelRoles = roles;
  }
  return settings;
}

/** Stock discovery can read ancestors; the opt-in extends no higher than the exact enrolled root. */
export function assertWorkerWorkspaceStartup(cwd: string, home: string, trustedRoot?: string): ProjectSettings {
  let settings: ProjectSettings = {};
  for (let dir = cwd; ; dir = dirname(dir)) {
    if (dir === home || (dir !== cwd && ["/tmp", "/private/tmp", "/var/tmp", "/private/var/tmp"].includes(dir))) break;
    const trusted = trustedRoot !== undefined && pathIsWithinLexical(trustedRoot, dir);
    for (const name of projectInputs) {
      const path = join(dir, name);
      const info = lstatSync(path, { throwIfNoEntry: false });
      if (!info) continue;
      if (!trusted) throw inputRefusal(name);
      try {
        if (name === ".omp") {
          const project = readProjectOmp(path);
          if (dir === cwd) settings = project; // Stock settings scope is exactly the selected cwd.
        } else if (workerDotenvFiles.includes(name)) {
          // The CLI/SDK bootstrap outside the checkout. Do not copy, evaluate, or
          // load dotenv values into the worker environment; project tools can read them.
          checkWorkerFile(info, 0o644);
        } else throw inputRefusal(name);
      } catch {
        // Parser/OS messages can contain settings values or dotenv paths.
        throw inputRefusal(name);
      }
    }
    if (dirname(dir) === dir) break;
  }
  return settings;
}
