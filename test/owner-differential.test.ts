import { expect, test } from "bun:test";
import { join } from "node:path";

const differential = process.env.OMP_SUPERAGENT_NATIVE_TEST === "1" ? test : test.skip;
const cases = [
  ["clean", "clean-terminal", 0],
  ["child-nonzero", "nonzero-native-terminal", 1],
] as const;

for (const [mode, transcript, expectedExit] of cases) {
  differential(`native Host owner matches the recorded original: ${mode}`, async () => {
    const root = join(import.meta.dir, "rust-anything");
    const original = Bun.file(join(root, "rust/app-cases", `${transcript}.stdout`));
    const child = Bun.spawn([process.execPath, "--no-env-file", "--no-install", join(root, "owner-probe.ts"), "rust", mode], {
      cwd: root, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 25_000,
    });
    const [code, stdout, stderr] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
    expect({ code, stderr }).toEqual({ code: expectedExit, stderr: "" });
    expect(JSON.parse(stdout)).toEqual(await original.json());
  }, 30_000);
}
