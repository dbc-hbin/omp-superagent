import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import { mkdir, mkdtempDisposable, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AuthStorage, ModelRegistry, SessionManager, Settings, createAgentSession } from "@oh-my-pi/pi-coding-agent";

test("ordinary native memory remains writable through the SDK store worker", async () => {
  await using root = await mkdtempDisposable(join(realpathSync(tmpdir()), "worker-memory-current-"));
  const cwd = join(root.path, "project");
  const agentDir = join(root.path, "agent");
  await Promise.all([mkdir(cwd), mkdir(agentDir)]);
  await writeFile(join(agentDir, "config.yml"), JSON.stringify({
    models: { offline: true }, mnemopi: { noEmbeddings: true },
  }), { flag: "wx" });
  const auth = await AuthStorage.create(":memory:");
  const settings = await Settings.loadIsolated({ cwd, agentDir, overrides: {
    "models.offline": true, "autolearn.enabled": true, "memory.backend": "mnemopi",
    "mnemopi.scoping": "per-project", "mnemopi.noEmbeddings": true, "mnemopi.llmMode": "none",
    "mnemopi.autoRecall": false, "mnemopi.autoRetain": false,
  } });
  const registry = new ModelRegistry(auth, join(agentDir, "models.yml"), { settings, ignoreLocalModelConfig: true });
  const sessionManager = SessionManager.create(cwd, join(agentDir, "sessions"));
  try {
    const { session } = await createAgentSession({
      cwd, agentDir, settings, modelRegistry: registry, authStorage: auth, sessionManager,
      model: createMockModel({ provider: "fixture", id: "worker-memory-head" }),
      bindProcessState: false, disableExtensionDiscovery: true, enableLsp: false, enableMCP: false,
      skipPythonPreflight: true, contextFiles: [], rules: [], promptTemplates: [], slashCommands: [],
      preloadedCustomToolPaths: [], toolNames: ["read"],
    });
    try {
      await sessionManager.ensureOnDisk();
      const state = session.getMnemopiSessionState();
      if (!state?.memory.dbPath) throw new Error("The native fixture did not start Mnemopi");
      await state.opened();
      const id = await state.rememberScoped("Local stock memory remains available.", { source: "retain" });
      expect(await state.memory.get(id)).toMatchObject({ content: "Local stock memory remains available." });
      using read = new Database(state.memory.dbPath, { readonly: true });
      expect(read.query("SELECT COUNT(*) AS count FROM working_memory").get()).toEqual({ count: 1 });
    } finally { await session.dispose(); }
  } finally {
    await sessionManager.close();
    auth.close();
  }
});
