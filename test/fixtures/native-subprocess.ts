import { mkdtemp, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate as drainEvents } from "node:timers/promises";
import { FOREGROUND_WINDOW_MS } from "@oh-my-pi/pi-coding-agent/async";
import { privateDirectory } from "../../src/config/config";
import { nativeTestCommand } from "./native-command";

function privateNativeEnvironment(root: string) {
  const home = join(root, "home");
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, USERPROFILE: home,
    PI_CODING_AGENT_DIR: join(root, "agent"), PI_NO_TITLE: "1", CI: "true", NO_COLOR: "1",
    XDG_CONFIG_HOME: join(root, "config"), XDG_DATA_HOME: join(root, "data"),
    XDG_CACHE_HOME: join(root, "cache"), XDG_STATE_HOME: join(root, "state"),
    TMPDIR: root, TMP: root, TEMP: root,
  };
}

/** Allowlist shared by subprocess proofs that also launch provider CLIs. */
export function isolatedNativeEnvironment(root: string) {
  return { ...privateNativeEnvironment(root),
    CODEX_HOME: join(root, "codex"), CLAUDE_CONFIG_DIR: join(root, "claude"), COPILOT_HOME: join(root, "copilot") };
}

export const fixtureManagedUlw = join(import.meta.dir, "managed-super");
// Stock Bash promotes a still-running command after its public foreground window.
export const nativeBackgroundDeadline = FOREGROUND_WINDOW_MS + 40_000;

/** Private native Host roots; scenarios retain responsibility for their process and directory cleanup. */
export async function nativeRuntimeFixture(prefix: string) {
  const command = await nativeTestCommand();
  const natives = process.env.OMP_TEST_NATIVES_DIR;
  const root = await mkdtemp(join(await realpath("/tmp"), prefix));
  const env = { ...privateNativeEnvironment(root), ...(natives ? { PI_NATIVES_DIR: natives } : {}) };
  const agentDir = env.PI_CODING_AGENT_DIR;
  for (const directory of [root, env.HOME, agentDir, join(root, "run"), join(root, "logs"), join(root, "sessions/main")])
    privateDirectory(directory);
  return { command, root, env, agentDir };
}

export async function writeNativeSettings(agentDir: string, settings: string, models = "providers: {}\n"): Promise<void> {
  await writeFile(join(agentDir, "config.yml"), settings, { mode: 0o600 });
  await writeFile(join(agentDir, "models.yml"), models, { mode: 0o600 });
}

/** Failure bound for real subprocess and RPC work, not a synchronization delay. */
export async function within<T>(work: Promise<T>, ms: number, label: string): Promise<T> {
  const expired = Promise.withResolvers<never>();
  const timer = setTimeout(() => expired.reject(new Error(label)), ms);
  try { return await Promise.race([work, expired.promise]); }
  finally { clearTimeout(timer); }
}

/** Cooperatively observe real native events and durable writes; a deadline is only a failure bound. */
export async function waitForNativeCondition(
  predicate: () => boolean | Promise<boolean>, ms: number, label: string,
): Promise<void> {
  const deadline = Date.now() + ms;
  await within((async () => {
    while (!await predicate()) {
      if (Date.now() >= deadline) throw new Error(label);
      await drainEvents();
    }
  })(), ms, label);
}

export function nativeProcessAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH") return false;
    throw error;
  }
}
