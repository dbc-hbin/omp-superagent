// Bind the candidate's extension modules with OMP, without starting a turn.
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { getBundledModel, getBundledProviders } from "@oh-my-pi/pi-catalog";
import { AuthStorage, ModelRegistry, SessionManager, Settings, createAgentSession } from "@oh-my-pi/pi-coding-agent";
import { verifyHostSuperkit } from "./omp/host-superkit";
import { readManagedSuperkitPackage } from "./omp/managed-super";

const [packageArg] = process.argv.slice(2);
const home = process.env.HOME;
const agentDir = process.env.PI_CODING_AGENT_DIR;
assert(packageArg && home && agentDir && resolve(dirname(agentDir)) === resolve(home) && resolve(process.cwd()) === resolve(home),
  "Managed Superkit probe requires a package path and the updater's isolated HOME, agent directory and working directory");
const { packagePath } = readManagedSuperkitPackage(packageArg);
let networkAttempts = 0;
const refuseNetwork = () => { networkAttempts++; throw new Error("Managed Superkit probe forbids network and provider calls"); };
globalThis.fetch = Object.assign(async () => refuseNetwork(), { preconnect: refuseNetwork });

await mkdir(agentDir, { recursive: true, mode: 0o700 });
const settings = await Settings.loadIsolated({
  cwd: home, agentDir, inMemory: true,
  overrides: {
    disabledProviders: [...new Set([...getBundledProviders(), "ollama", "lm-studio", "llama.cpp", "apple"])],
    "memory.backend": "off", "autolearn.enabled": false,
  },
});
const authStorage = await AuthStorage.create(":memory:");
try {
  // Fix the SDK bootstrap inputs so it need not discover or authenticate a model.
  const model = getBundledModel("xai", "grok-4.5");
  assert(model, "Pinned OMP catalog is missing the offline bootstrap model");
  const { session, extensionsResult } = await createAgentSession({
    cwd: home, agentDir, settings, authStorage, sessionManager: SessionManager.inMemory(home), model,
    modelRegistry: new ModelRegistry(authStorage, join(home, "models.yml"), { settings }),
    additionalExtensionPaths: [packagePath], disableExtensionDiscovery: true,
    contextFiles: [], rules: [], promptTemplates: [], slashCommands: [],
    preloadedCustomToolPaths: [], enableMCP: false, enableLsp: false, skipPythonPreflight: true,
  });
  try {
    assert.deepEqual(extensionsResult.errors, [], "Native OMP rejected managed Superkit");
    await verifyHostSuperkit(session, packagePath);
  } finally { await session.dispose(); }
  assert.equal(networkAttempts, 0);
} finally { authStorage.close(); }
process.exit(0);
