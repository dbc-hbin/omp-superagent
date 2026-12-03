import { expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { dirname, join } from "node:path";
import { workerDirectoryBinding } from "../src/worker/worker-directory";
import { attestWorkerDirectoryGit } from "../src/worker/worker-git-startup";
import type { WorkerPolicy } from "../src/worker/worker-wire";

async function withPolicy(run: (root: string, policy: WorkerPolicy) => Promise<void>): Promise<void> {
  const root = fs.mkdtempSync(join(fs.realpathSync("/tmp"), "ow-directory-"));
  try {
    const stateDir = join(root, "account", ".omp-sa-worker", "direct");
    fs.mkdirSync(stateDir, { mode: 0o700, recursive: true });
    await run(root, { stateDir, workerId: "worker-directory-test", capacity: 1, repos: [],
      command: ["/usr/bin/false"], direct: true, pathPlacement: true });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function runGit(root: string, args: readonly string[]): void {
  execFileSync("/usr/bin/git", args, {
    env: { PATH: "/usr/bin:/bin", HOME: root, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    stdio: "pipe",
  });
}

test.each([".", "objects"])("direct placement rejects a bare Git repository at %s", async subdir => {
  await withPolicy(async (root, policy) => {
    const bare = join(root, "bare");
    runGit(root, ["init", "--bare", "--quiet", "--template=", bare]);
    await expect(workerDirectoryBinding(policy, join(bare, subdir))).rejects.toThrow(/bare Git/);
  });
});

test("directory Git attestation refuses an admitted worktree that Git now treats as bare", async () => {
  await withPolicy(async (root, policy) => {
    const cwd = join(root, "checkout");
    runGit(root, ["init", "--quiet", "--template=", cwd]);
    const binding = await workerDirectoryBinding(policy, cwd);
    if (binding.gitDir === undefined) throw new Error("Expected a Git directory binding for the fixture");

    runGit(root, ["-C", cwd, "config", "--local", "core.bare", "true"]);

    await expect(attestWorkerDirectoryGit(cwd, binding)).rejects.toThrow(/Git layout or physical binding changed/);
  });
});

test("direct placement refuses a sibling restricted enrollment's private directory", async () => {
  await withPolicy(async (_root, policy) => {
    const restricted = join(dirname(policy.stateDir), "restricted");
    fs.mkdirSync(restricted, { mode: 0o700 });
    await expect(workerDirectoryBinding(policy, restricted)).rejects.toThrow(/private storage must not overlap/);
  });
});

test.each([
  ["alias/child", "account/.omp-sa-worker/direct"],
  ["alias/child", "account/.omp-sa-worker"],
  ["alias", "account"],
] as const)("direct placement refuses %s when alias points to %s", async (selected, physical) => {
  await withPolicy(async (root, policy) => {
    const cwd = join(root, selected);
    const alias = join(root, "alias");
    fs.mkdirSync(cwd, { mode: 0o700, recursive: true });
    // Model a bind mount: a different canonical path produces the same stat.
    // No mount or privileged filesystem setup is needed.
    const lstatSync = fs.lstatSync;
    const stat = spyOn(fs, "lstatSync").mockImplementation(new Proxy(lstatSync, {
      apply(target, receiver, args: readonly unknown[]) {
        return Reflect.apply(target, receiver, args[0] === alias ? [join(root, physical), ...args.slice(1)] : args);
      },
    }));
    const binding = (() => {
      try { return workerDirectoryBinding(policy, cwd); }
      finally { stat.mockRestore(); }
    })();
    await expect(binding).rejects.toThrow(/private storage must not overlap/);
  });
});
