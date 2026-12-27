import { expect } from "bun:test";
import { mkdir, mkdtempDisposable, realpath } from "node:fs/promises";
import { join } from "node:path";

export async function runIsolatedProfile(file: string, prefix: string, rootVariable: string) {
  await using isolated = await mkdtempDisposable(join(await realpath("/tmp"), prefix));
  const home = join(isolated.path, "home");
  await mkdir(home);
  const child = Bun.spawn([process.execPath, "--no-env-file", "test", file], {
    cwd: isolated.path, env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home,
      XDG_CONFIG_HOME: join(home, "config"), XDG_DATA_HOME: join(home, "data"),
      XDG_STATE_HOME: join(home, "state"), XDG_CACHE_HOME: join(home, "cache"),
      PI_CODING_AGENT_DIR: join(home, "agent"), [rootVariable]: isolated.path },
    stdout: "pipe", stderr: "pipe",
  });
  try {
    const [stdout, stderr, code] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
    expect({ code, output: code === 0 ? "" : stdout + stderr }).toEqual({ code: 0, output: "" });
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL");
    await child.exited;
  }
}
