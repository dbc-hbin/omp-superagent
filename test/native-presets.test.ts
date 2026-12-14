import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Effort } from "@oh-my-pi/pi-catalog/effort";

const root = process.env.OMP_NATIVE_PRESET_TEST_ROOT;
if (!root) {
  test("native preset persistence changes only the selected profile", async () => {
    const isolated = await fs.mkdtemp(path.join(await fs.realpath("/tmp"), "native-presets-"));
    const home = path.join(isolated, "home");
    await fs.mkdir(home);
    const child = Bun.spawn([process.execPath, "--no-env-file", "test", import.meta.path], {
      cwd: isolated, env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home,
        XDG_CONFIG_HOME: path.join(home, "config"), XDG_DATA_HOME: path.join(home, "data"),
        XDG_STATE_HOME: path.join(home, "state"), XDG_CACHE_HOME: path.join(home, "cache"),
        PI_CODING_AGENT_DIR: path.join(home, "agent"), OMP_NATIVE_PRESET_TEST_ROOT: isolated },
      stdout: "pipe", stderr: "pipe",
    });
    try {
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
      ]);
      expect({ code, output: code === 0 ? "" : stdout + stderr }).toEqual({ code: 0, output: "" });
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL");
      await child.exited;
      await fs.rm(isolated, { recursive: true, force: true });
    }
  }, 30_000);
} else {
  test("read-only lookup and SDK preset save preserve unrelated profile settings", async () => {
    const { NativePresetManager } = await import("../src/omp/native-presets");
    const { Settings } = await import("@oh-my-pi/pi-coding-agent/config/settings");
    const { AgentStorage } = await import("@oh-my-pi/pi-coding-agent/session/agent-storage");
    const { getAgentDbPath } = await import("@oh-my-pi/pi-utils/dirs");
    const { getBundledModel } = await import("@oh-my-pi/pi-catalog/models");
    const model = getBundledModel("anthropic", "claude-sonnet-4-5");
    const routed = getBundledModel("openrouter", "z-ai/glm-4.7");
    if (!model || !routed) throw new Error("The SDK bundled fixture model is unavailable");
    const agentDir = path.join(root, "selected-profile"), cwd = path.join(root, "project");
    await Promise.all([fs.mkdir(agentDir), fs.mkdir(cwd)]);
    const config = path.join(agentDir, "config.yml"), auth = path.join(agentDir, "auth.json");
    const routedSelector = "openrouter/z-ai/glm-4.7@cerebras:high";
    const modelSelector = `${model.provider}/${model.id}`;
    const original = JSON.stringify({ customFixture: { untouched: true }, memory: { backend: "off" },
      modelRoles: { default: routedSelector, slow: routedSelector, judge: modelSelector },
      modelPresets: { routed: { modelRoles: { default: routedSelector } },
        inherited: { modelRoles: { slow: null } }, cleared: { modelRoles: { default: null, slow: null } },
        blocked: { modelRoles: { default: "@slow", slow: null } },
        aliased: { modelRoles: { default: "@slow", slow: routedSelector }, defaultThinkingLevel: "high" } } });
    await fs.writeFile(config, original);
    await fs.writeFile(auth, "private test sentinel", { mode: 0o600 });
    const settings = await Settings.loadReadOnly({ cwd, agentDir });
    try {
      const manager = new NativePresetManager(settings, async () => [model, routed], () => true);
      const inspection = await manager.inspect();
      expect(inspection.presets.find(preset => preset.name === "inherited")?.modelRoles).toEqual({ slow: null });
      expect((await manager.resolve("routed")).snapshot.modelRoles.default).toBe(routedSelector);
      const inherited = await manager.resolve("inherited");
      expect(inherited.model).toEqual({ provider: routed.provider, id: routed.id });
      expect(inherited.snapshot.modelRoles).toEqual({ default: routedSelector, judge: modelSelector });
      const cleared = await new NativePresetManager(settings, async () => [model], () => true).resolve("cleared");
      expect(cleared.snapshot.modelRoles).toEqual({ default: modelSelector, judge: modelSelector });
      await expect(manager.resolve("blocked")).rejects.toThrow("Default model selector");
      expect(await fs.readFile(config, "utf8")).toBe(original);
      expect(await Bun.file(getAgentDbPath(agentDir)).exists()).toBe(false);
      const overlayFile = path.join(root, "preset-overlay.yml");
      await fs.writeFile(overlayFile, JSON.stringify({ modelRoles: { slow: modelSelector }, defaultThinkingLevel: "low" }));
      const overlaid = await Settings.loadReadOnly({ cwd, agentDir, configFiles: [overlayFile] });
      try {
        const selection = await new NativePresetManager(overlaid, async () => [model, routed], () => true).resolve("aliased");
        expect(selection.model).toEqual({ provider: model.provider, id: model.id });
        expect(selection.snapshot.modelRoles.slow).toBe(modelSelector);
        expect(selection.snapshot.defaultThinkingLevel).toBe(Effort.Low);
      } finally { overlaid.cancelPendingSaves(); }
      const metadata = new Map<string, string>();
      const receipts = { getMeta: (key: string) => metadata.get(key) ?? null,
        setMeta: (key: string, value: string) => { metadata.set(key, value); } };
      expect((await manager.initialize({ high: { model: { provider: model.provider, id: model.id },
        reason: "The owner selected the available native model." } }, receipts)).created).toEqual(["high"]);
      const selected = await manager.resolve("high");
      expect(selected.model).toEqual({ provider: model.provider, id: model.id });
      expect(await manager.persistSelection(selected)).toEqual(selected.snapshot);
      const persisted = Bun.YAML.parse(await fs.readFile(config, "utf8"));
      expect(persisted).toMatchObject({ customFixture: { untouched: true }, memory: { backend: "off" },
        modelRoles: { default: `${model.provider}/${model.id}` } });
      expect(await fs.readFile(auth, "utf8")).toBe("private test sentinel");
      expect(await Bun.file(getAgentDbPath(agentDir)).exists()).toBe(true);
      expect(await Bun.file(getAgentDbPath()).exists()).toBe(false);
      expect((await manager.initialize({ high: { model: selected.model, reason: "Repeated setup" } })).created).toEqual([]);
      expect(await manager.syncRoles(receipts, () => true)).toBe("applied");
      expect((await manager.resolve("high")).snapshot.modelRoles.default).toBe(routedSelector);
      const manualSelector = "openrouter/z-ai/glm-4.7@fireworks:high";
      const manual = { ...settings.getGlobalSettings(), modelRoles: { ...selected.snapshot.modelRoles },
        modelPresets: { routed: { modelRoles: { default: routedSelector } },
          high: { ...selected.snapshot, modelRoles: { ...selected.snapshot.modelRoles, default: manualSelector } } } };
      metadata.clear();
      for (const selector of [routedSelector, "openrouter/z-ai/glm-4.7@together:high"]) {
        manual.modelRoles.slow = selector;
        await fs.writeFile(config, JSON.stringify(manual));
        expect(await manager.syncRoles(receipts, () => true)).toBe("applied");
      }
      expect((await manager.resolve("high")).snapshot.modelRoles.default).toBe(manualSelector);
      expect(await manager.persistSelection(cleared)).toEqual(cleared.snapshot);
      expect(Bun.YAML.parse(await fs.readFile(config, "utf8")))
        .toHaveProperty("modelRoles", { default: modelSelector, judge: modelSelector });
    } finally { settings.cancelPendingSaves(); AgentStorage.close(); }

    const repair = path.join(root, "repair"), overlay = path.join(root, "owner-overlay.yml");
    await fs.mkdir(repair);
    await fs.writeFile(overlay, "modelPresets:\n  high: null\n");
    const preflight = Bun.spawn([process.execPath, "--no-env-file", "--no-install",
      path.resolve(import.meta.dir, "../src/omp/repair-profile-preflight.ts")], {
      cwd: repair, env: { HOME: process.env.HOME, XDG_CONFIG_HOME: repair },
      stdin: new Blob([JSON.stringify({ installation: import.meta.dir, workspace: cwd, profile: null,
        selectors: { PI_CODING_AGENT_DIR: agentDir, XDG_DATA_HOME: process.env.XDG_DATA_HOME },
        files: [overlay], limit: 1024 * 1024 })]), stdout: "pipe", stderr: "pipe",
    });
    try {
      const [stdout, stderr, code] = await Promise.all([
        new Response(preflight.stdout).text(), new Response(preflight.stderr).text(), preflight.exited,
      ]);
      expect({ code, error: stderr }).toEqual({ code: 0, error: "" });
      const projected = JSON.parse(stdout).overlays[0];
      expect(Bun.YAML.parse(await fs.readFile(projected, "utf8"))).toEqual({ modelPresets: { high: null } });
    } finally {
      if (preflight.exitCode === null) preflight.kill("SIGKILL");
      await preflight.exited;
    }
  });
}
