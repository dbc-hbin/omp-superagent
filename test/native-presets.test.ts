import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";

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
    if (!model) throw new Error("The SDK bundled fixture model is unavailable");
    const agentDir = path.join(root, "selected-profile"), cwd = path.join(root, "project");
    await Promise.all([fs.mkdir(agentDir), fs.mkdir(cwd)]);
    const config = path.join(agentDir, "config.yml"), auth = path.join(agentDir, "auth.json");
    const original = JSON.stringify({ customFixture: { untouched: true }, memory: { backend: "off" } });
    await fs.writeFile(config, original);
    await fs.writeFile(auth, "private test sentinel", { mode: 0o600 });
    const settings = await Settings.loadReadOnly({ cwd, agentDir });
    try {
      const manager = new NativePresetManager(settings, async () => [model], () => true);
      await manager.inspect();
      expect(await fs.readFile(config, "utf8")).toBe(original);
      expect(await Bun.file(getAgentDbPath(agentDir)).exists()).toBe(false);
      expect((await manager.initialize({ high: { model: { provider: model.provider, id: model.id },
        reason: "The owner selected the available native model." } })).created).toEqual(["high"]);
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
    } finally { settings.cancelPendingSaves(); AgentStorage.close(); }
  });
}
