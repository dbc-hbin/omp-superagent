import { afterEach, expect, spyOn, test } from "bun:test";
import { chmod, cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { activeManagedUlw, managedUlwLaunch, managedUlwLaunchExtensions, managedUlwStatus, updateManagedUlw, type UlwManifest } from "../src/omp/managed-super";
import { connect, startHost, type HostOptions } from "../src/omp/host";
import type { WorkerMemoryBinding } from "../src/worker/worker-memory-storage";
import { getExtensionNameFromPath } from "@oh-my-pi/pi-coding-agent/discovery/helpers";
import { stopHostFixtures } from "./fixtures/host-fixture-processes";
import { writeStockHostExecutable } from "./fixtures/stock-host";
import { offlineMnemopi } from "./fixtures/native-memory";

const cleanups: Array<() => Promise<void>> = [];
// Production packages are deliberately not pruned. Tests own their entire temp
// root, and must restore write permission solely to remove those isolated files.
async function writable(path: string): Promise<void> {
  try {
    const stat = await lstat(path);
    if (stat.isSymbolicLink()) return;
    if (stat.isDirectory()) {
      await chmod(path, 0o700);
      for (const entry of await readdir(path)) await writable(join(path, entry));
    } else await chmod(path, 0o600);
  } catch (error) {
    // startHost may still be removing its private .launch-* directory after exit.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); }, { timeout: 45_000 });

async function command(args: string[], cwd: string, env?: NodeJS.ProcessEnv): Promise<string> {
  const child = Bun.spawn(args, { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (exit) throw new Error(`${args[0]} failed: ${stderr}`);
  return stdout.trim();
}
async function promptExtension(revision: string, defect = "none"): Promise<string> {
  const source = await readFile(join(import.meta.dir, "fixtures/managed-super-prompt-extension.ts"), "utf8");
  return source.replace('const defect: string = "none";', `const defect: string = ${JSON.stringify(defect)};`)
    + `\nexport const revision = ${JSON.stringify(revision)};\n`;
}
async function moveWorkflowSkills(remote: string): Promise<void> {
  for (const [oldId, newId] of [
    ["ultrawork", "super"], ["ulw-plan", "super-plan"], ["ulw-execute", "super-run"],
    ["ulw-loop", "super-loop"], ["mass-ulw", "super-graph"], ["ulw-research", "super-research"],
  ]) {
    const oldDirectory = join(remote, "skills", oldId);
    const newDirectory = join(remote, "skills", newId);
    await rename(oldDirectory, newDirectory);
    const target = join(newDirectory, "SKILL.md");
    await writeFile(target, (await readFile(target, "utf8")).replace(`name: ${oldId}\n`, `name: ${newId}\n`));
  }
}
async function packageFixture(packageName: string) {
  const root = await mkdtemp(join(await realpath("/tmp"), "omu-"));
  const starting: ReturnType<typeof startHost>[] = [];
  let closing = false;
  cleanups.push(async () => {
    closing = true;
    if (starting.length) {
      // A rejected or interrupted start may already have spawned both processes.
      const outcomes = await Promise.allSettled(starting);
      const started = outcomes.filter(outcome => outcome.status === "fulfilled").length;
      const exited = await stopHostFixtures(root);
      if (exited < started) throw new Error(`Expected ${started} Host fixture receipts, found ${exited}; retained ${root}`);
    }
    await writable(root);
    await rm(root, { recursive: true, force: true });
  });
  const startFixtureHost = (options: HostOptions) => {
    if (closing) throw new Error(`Host fixture teardown has started: ${root}`);
    const launch = startHost(options);
    starting.push(launch);
    return launch;
  };
  const remote = join(root, "remote");
  await mkdir(remote);
  await mkdir(join(remote, "skills/fixture"), { recursive: true });
  await writeFile(join(remote, "skills/fixture/SKILL.md"), "---\nname: ulw-local-fixture\ndescription: Local git install fixture.\n---\nRead only fixture.\n");
  for (const id of ["ultrawork", "ulw-plan", "ulw-execute", "ulw-loop", "mass-ulw", "ulw-research"]) {
    await mkdir(join(remote, "skills", id));
    const body = id === "ultrawork" ? `<ultrawork-mode>
Carry the explicitly requested objective through authorized work and verify the result.
</ultrawork-mode>` : "Independent fixture for native skill discovery.";
    await writeFile(join(remote, "skills", id, "SKILL.md"),
      `---\nname: ${id}\ndescription: Local git install fixture for ${id}.\n---\n${body}\n`);
  }
  await writeFile(join(remote, "resource.txt"), "resource-v1");
  await writeFile(join(remote, "package.json"), JSON.stringify({ name: packageName, version: "0.0.0-fixture", type: "module",
    omp: { extensions: ["./index.ts"] }, scripts: { postinstall: "exit 91", build: "exit 92" } }));
  await writeFile(join(remote, "index.ts"), await promptExtension("v1"));
  return { root, remote, startFixtureHost };
}

type FixtureRelease = { readonly tag: string; readonly sha256: string; readonly revision: string; readonly asset: string };

async function fixture(packageName = "omp-ulw", metadataAuthorization: string | null = null) {
  const local = await packageFixture(packageName);
  const { root, remote } = local;
  const managed = join(root, "managed");
  await command(["git", "init", "--initial-branch=main"], remote);
  await command(["git", "config", "user.email", "fixture@example.invalid"], remote);
  await command(["git", "config", "user.name", "Managed ULW fixture"], remote);
  const commitUnreleased = async () => {
    await command(["git", "add", "."], remote);
    await command(["git", "-c", "commit.gpgSign=false", "commit", "-m", "fixture revision"], remote);
    return command(["git", "rev-parse", "HEAD"], remote);
  };

  const latestPath = "/repos/fixture/omp-superkit/releases/latest";
  const assetName = (tag: string) => `omp-superkit-${tag.slice(1)}.zip`;
  const assetPath = ({ tag, asset }: FixtureRelease) => `/releases/download/${tag}/${asset}`;
  const archives = new Map<string, string>();
  let latest: FixtureRelease | undefined;
  const selectLatest = (release: FixtureRelease, sha256 = release.sha256) => { latest = { ...release, sha256 }; };
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (request.method !== "GET") return new Response(null, { status: 405 });
      if (url.pathname === latestPath && latest) {
        if (request.headers.get("authorization") !== metadataAuthorization) return new Response(null, { status: 403 });
        return Response.json({
          tag_name: latest.tag, draft: false, prerelease: false,
          assets: [{
            name: latest.asset,
            browser_download_url: new URL(assetPath(latest), url).href,
            digest: `sha256:${latest.sha256}`,
          }],
        });
      }
      if (request.headers.has("authorization")) return new Response(null, { status: 403 });
      const archive = archives.get(url.pathname);
      if (archive) {
        const file = Bun.file(archive, { type: "application/zip" });
        if (await file.exists()) return new Response(file);
      }
      return new Response(null, { status: 404 });
    },
  });
  cleanups.push(async () => { await server.stop(true); });
  const commit = async ({
    asset, prefix = "omp-superkit/", tag = `v0.0.${archives.size + 1}`,
  }: { readonly asset?: string; readonly prefix?: string; readonly tag?: string } = {}): Promise<FixtureRelease> => {
    const revision = await commitUnreleased();
    // An annotated tag has a different object ID from the release's commit.
    await command(["git", "-c", "tag.gpgSign=false", "tag", "-a", tag, revision, "-m", "fixture release"], remote);
    const name = asset ?? assetName(tag);
    const archive = join(root, name);
    await command(["git", "archive", "--format=zip", `--prefix=${prefix}`, `--output=${archive}`,
      `--add-virtual-file=${prefix}release-only.txt:published asset bytes`, tag], remote);
    const sha256 = new Bun.CryptoHasher("sha256").update(await readFile(archive)).digest("hex");
    const release = { tag, sha256, revision, asset: name };
    archives.set(assetPath(release), archive);
    selectLatest(release);
    return release;
  };
  const first = await commit();
  const manifestPath = join(root, "super.json");
  const manifest: UlwManifest = { repository: remote, releaseApi: new URL(latestPath, server.url).href,
    directory: managed, checkIntervalMs: 60_000, commandTimeoutMs: 30_000, probeTimeoutMs: 30_000 };
  await writeFile(manifestPath, JSON.stringify(manifest));
  const options = { manifestPath, root: managed };
  const releasePath = (release: FixtureRelease) => join(managed, "releases", release.sha256, "package");
  const cli = (extra: readonly string[] = [], env?: NodeJS.ProcessEnv) => command([
    process.execPath, resolve(import.meta.dir, "../scripts/prepare-super.ts"), "--manifest", manifestPath, "--root", managed, ...extra,
  ], root, env);
  return { ...local, managed, options, first, manifest, manifestPath, releasePath, commit, commitUnreleased, selectLatest, cli };
}

async function launchFixture(packageName = "omp-superkit", alternateName = "omp-ulw") {
  const f = await packageFixture(packageName);
  const home = join(f.root, "home");
  const agentDir = join(home, "agent");
  const unrelated = join(f.root, "operator-package");
  const oldUlw = join(f.root, "old-ulw");
  await mkdir(join(agentDir, "extensions"), { recursive: true });
  await writeFile(join(agentDir, "config.yml"), JSON.stringify(offlineMnemopi), { mode: 0o600 });
  await mkdir(join(unrelated, "skills/operator-skill"), { recursive: true });
  await mkdir(oldUlw);
  await writeFile(join(agentDir, "extensions/ambient.ts"), "throw new Error('discovery must not import ambient modules');\n");
  await writeFile(join(unrelated, "index.ts"), "throw new Error('discovery must not import package modules');\n");
  await writeFile(join(unrelated, "extra.ts"), "throw new Error('disabled module must not load');\n");
  await writeFile(join(unrelated, "skills/operator-skill/SKILL.md"),
    "---\nname: operator-skill\ndescription: Preserved operator resource.\n---\nOperator resource.\n");
  await writeFile(join(unrelated, "package.json"), JSON.stringify({
    name: "operator-package", omp: { extensions: ["./index.ts"] },
  }));
  await writeFile(join(oldUlw, "package.json"), JSON.stringify({ name: alternateName, omp: { extensions: ["./index.ts"] } }));
  await writeFile(join(oldUlw, "index.ts"), "throw new Error('unmanaged ULW must not load');\n");
  const configPath = join(f.root, "launch.json");
  await writeFile(configPath, JSON.stringify({ extensions: [unrelated, oldUlw] }));
  const launch = (commandArgs: string[] = [], env: Record<string, string | undefined> = {}, parentConfigPath?: string) => managedUlwLaunchExtensions({
    cwd: f.root, managedUlwPath: f.remote, extensionPaths: [], configPath, parentConfigPath,
    commandArgs,
    launchArgs: [...commandArgs, "--mode", "rpc-ui", "--cwd", f.root, "-e", f.remote, "--config", configPath],
    env: { PATH: process.env.PATH, HOME: home, PI_CODING_AGENT_DIR: agentDir,
      XDG_CONFIG_HOME: join(home, "config"), CI: "true", ...env },
    bunCommand: [process.execPath, "--no-env-file"],
  });
  return { ...f, home, agentDir, unrelated, oldUlw, configPath, launch };
}

test("stock launch snapshot retains unrelated ambient modules and package resources, replacing only ULW identity", async () => {
  const f = await launchFixture();
  const { extensionPaths: paths, noExtensions } = await f.launch();
  expect(noExtensions).toBe(true);
  expect(paths).toContain(join(f.agentDir, "extensions/ambient.ts"));
  expect(paths).toContain(join(f.unrelated, "index.ts"));
  expect(paths).toContain(f.unrelated);
  expect(paths).not.toContain(f.oldUlw);
  expect(paths).not.toContain(join(f.oldUlw, "index.ts"));
  expect(paths.filter(entry => entry === f.remote)).toHaveLength(1);
  // Explicit managed resources precede configured resources in stock OMP.
  expect(paths.indexOf(f.remote)).toBeLessThan(paths.indexOf(f.unrelated));
  expect(paths.indexOf(join(f.remote, "index.ts"))).toBeLessThan(paths.indexOf(join(f.unrelated, "index.ts")));
  expect(await readFile(join(f.unrelated, "skills/operator-skill/SKILL.md"), "utf8")).toContain("Operator resource.");
}, 60_000);

test("stock launch refuses resource roots that would resurrect a disabled sibling module", async () => {
  const f = await launchFixture();
  await writeFile(join(f.unrelated, "package.json"), JSON.stringify({
    name: "operator-package", omp: { extensions: ["./index.ts", "./extra.ts"] },
  }));
  await writeFile(f.configPath, JSON.stringify({
    extensions: [f.unrelated, f.oldUlw], disabledExtensions: ["extension-module:extra"],
  }));
  await expect(f.launch()).rejects.toThrow("re-enable disabled modules or change hook order");
  expect(await readFile(join(f.unrelated, "extra.ts"), "utf8")).toContain("disabled module must not load");
}, 60_000);

test("stock launch excludes a second ULW reached through native ambient symlink discovery", async () => {
  const f = await launchFixture("omp-ulw", "omp-superkit");
  await writeFile(f.configPath, JSON.stringify({ extensions: [f.unrelated] }));
  await symlink(f.oldUlw, join(f.agentDir, "extensions/old-ulw"));
  const launch = await f.launch();
  expect(launch.noExtensions).toBe(true);
  expect(launch.extensionPaths.some(entry => entry.includes("old-ulw"))).toBe(false);
  expect(launch.extensionPaths).toContain(join(f.agentDir, "extensions/ambient.ts"));
  expect(launch.extensionPaths).toContain(f.unrelated);
}, 60_000);

test("stock launch reports package hook order that explicit discovery cannot preserve", async () => {
  const f = await launchFixture();
  await mkdir(join(f.unrelated, "hooks/pre"), { recursive: true });
  await writeFile(join(f.unrelated, "hooks/pre/proof.ts"), "throw new Error('hook discovery must not run factories');\n");
  await expect(f.launch()).rejects.toThrow("re-enable disabled modules or change hook order");
}, 60_000);

test("stock launch reports TypeScript commands that --no-extensions cannot preserve", async () => {
  const f = await launchFixture();
  const global = join(f.agentDir, "config.yml");
  const bytes = "memory: { backend: off }\n";
  await writeFile(global, bytes);
  await mkdir(join(f.agentDir, "commands/operator"), { recursive: true });
  await writeFile(join(f.agentDir, "commands/operator/index.ts"), "throw new Error('command discovery must not execute factories');\n");
  await expect(f.launch()).rejects.toThrow("cannot preserve TypeScript custom commands");
  expect(await readFile(global, "utf8")).toBe(bytes);
}, 60_000);

test("stock launch preserves ordinary native discovery and TypeScript commands when there is no other ULW copy", async () => {
  const f = await launchFixture();
  await writeFile(f.configPath, JSON.stringify({ extensions: [f.unrelated] }));
  await mkdir(join(f.agentDir, "commands/operator"), { recursive: true });
  await writeFile(join(f.agentDir, "commands/operator/index.ts"), "throw new Error('command discovery must not execute factories');\n");
  const launch = await f.launch();
  expect(launch.noExtensions).toBe(false);
  expect(launch.extensionPaths).toEqual([f.remote]);
}, 60_000);

test("stock launch honors original --no-extensions without resurrecting ambient or configured modules", async () => {
  const f = await launchFixture();
  await mkdir(join(f.agentDir, "commands/operator"), { recursive: true });
  await writeFile(join(f.agentDir, "commands/operator/index.ts"), "throw new Error('disabled command must not load');\n");
  const launch = await f.launch(["--no-extensions", "-e", f.unrelated]);
  expect(launch).toMatchObject({ extensionPaths: [f.remote], noExtensions: true, memoryWriteDir: f.agentDir });
  expect(launch.extensionPaths).not.toContain(join(f.agentDir, "extensions/ambient.ts"));
  expect(launch.extensionPaths).not.toContain(f.oldUlw);
}, 60_000);

test("stock launch rejects a conflicting original explicit ULW directory or module instead of pretending flags can remove it", async () => {
  const f = await launchFixture();
  await writeFile(f.configPath, "{}");
  for (const args of [
    ["-e", f.oldUlw],
    [`--extension=${join(f.oldUlw, "index.ts")}`],
    ["--no-extensions", "--hook", f.oldUlw],
  ]) {
    await expect(f.launch(args)).rejects.toThrow("explicitly selected by -e/--hook");
  }
}, 60_000);

test("stock launch includes original extra extensions when checking disabled modules under exclusion", async () => {
  const f = await launchFixture();
  await writeFile(join(f.unrelated, "package.json"), JSON.stringify({
    name: "operator-package", omp: { extensions: ["./index.ts", "./extra.ts"] },
  }));
  await writeFile(f.configPath, JSON.stringify({
    extensions: [f.oldUlw], disabledExtensions: ["extension-module:extra"],
  }));
  await expect(f.launch(["--extension", f.unrelated])).rejects.toThrow("re-enable disabled modules or change hook order");
}, 60_000);

test("stock launch rejects reordering an original explicit module ahead of ambient modules", async () => {
  const f = await launchFixture();
  await writeFile(f.configPath, JSON.stringify({ extensions: [f.oldUlw] }));
  const cliExtension = join(f.root, "cli-extension.ts");
  await writeFile(cliExtension, "throw new Error('CLI discovery must not execute factories');\n");
  await expect(f.launch(["-e", cliExtension])).rejects.toThrow("re-enable disabled modules or change hook order");
}, 60_000);

test("stock launch uses original --config overlays and the generated config in native replacement order", async () => {
  const f = await launchFixture();
  const originalConfig = join(f.root, "operator.json");
  const replacementConfig = join(f.root, "replacement.json");
  await writeFile(originalConfig, JSON.stringify({ extensions: [f.unrelated, f.oldUlw] }));
  await writeFile(replacementConfig, JSON.stringify({ extensions: [f.unrelated] }));
  await writeFile(f.configPath, "{}");
  const excluded = await f.launch(["--config", originalConfig]);
  expect(excluded.noExtensions).toBe(true);
  expect(excluded.extensionPaths).toContain(f.unrelated);
  expect(excluded.extensionPaths).not.toContain(f.oldUlw);
  const replaced = await f.launch(["--config", originalConfig, `--config=${replacementConfig}`]);
  expect(replaced).toMatchObject({ extensionPaths: [f.remote], noExtensions: false, memoryWriteDir: f.agentDir });
  await writeFile(f.configPath, JSON.stringify({ extensions: [f.unrelated] }));
  expect(await f.launch(["--config", originalConfig])).toMatchObject({ extensionPaths: [f.remote], noExtensions: false, memoryWriteDir: f.agentDir });
}, 60_000);

test("stock launch preserves PI_CONFIG_FILES precedence beneath original CLI configs", async () => {
  const f = await launchFixture();
  const environmentConfig = join(f.root, "environment.json");
  const originalConfig = join(f.root, "operator.json");
  await writeFile(environmentConfig, JSON.stringify({ extensions: [f.oldUlw] }));
  await writeFile(originalConfig, JSON.stringify({ extensions: [f.unrelated] }));
  await writeFile(f.configPath, "{}");
  const launch = await f.launch(["--config", originalConfig], { PI_CONFIG_FILES: environmentConfig });
  expect(launch).toMatchObject({ extensionPaths: [f.remote], noExtensions: false, memoryWriteDir: f.agentDir });
}, 60_000);

test("stock launch bootstraps the explicit profile before its .env and native discovery", async () => {
  const f = await launchFixture();
  const profileAgent = join(f.home, ".omp/profiles/work/agent");
  const profileConfig = join(f.root, "profile.json");
  await mkdir(join(profileAgent, "extensions"), { recursive: true });
  await writeFile(join(profileAgent, "extensions/profile.ts"), "throw new Error('profile discovery must not execute factories');\n");
  await writeFile(profileConfig, JSON.stringify({ extensions: [f.unrelated, f.oldUlw] }));
  await writeFile(join(profileAgent, ".env"), `PI_CONFIG_FILES=${profileConfig}\n`);
  await writeFile(f.configPath, "{}");
  const launch = await f.launch(["--profile=work"]);
  expect(Bun.YAML.parse(await readFile(join(profileAgent, "config.yml"), "utf8"))).toEqual({ memory: { backend: "mnemopi" } });
  expect(launch.noExtensions).toBe(true);
  expect(launch.extensionPaths).toContain(join(profileAgent, "extensions/profile.ts"));
  expect(launch.extensionPaths).not.toContain(join(f.agentDir, "extensions/ambient.ts"));
  expect(launch.extensionPaths).toContain(f.unrelated);
  expect(launch.extensionPaths).not.toContain(f.oldUlw);
}, 60_000);

test("stock launch follows native profile value consumption instead of scanning tokens", async () => {
  const f = await launchFixture();
  const launch = await f.launch(["--system-prompt", "--profile", "work"]);
  expect(launch.noExtensions).toBe(true);
  expect(launch.extensionPaths).toContain(join(f.agentDir, "extensions/ambient.ts"));
}, 60_000);

test("Host memory writes stay within the original launch profile across dotenv and lane inheritance", async () => {
  const f = await launchFixture();
  const profile = join(f.root, "alternate");
  const config = join(profile, "config.yml");
  const bytes = "memory: {backend: off}\n";
  await mkdir(profile);
  await writeFile(config, bytes);
  await writeFile(join(f.root, ".env"), `PI_CODING_AGENT_DIR=${profile}\n`);
  await expect(f.launch([], { PI_CODING_AGENT_DIR: undefined })).rejects.toThrow("operator's launch profile");
  expect(await readFile(config, "utf8")).toBe(bytes);

  const parentConfig = join(f.root, "parent/config.json");
  await mkdir(join(f.root, "parent"));
  await writeFile(join(f.root, "parent/owner.json"), JSON.stringify({ configPath: parentConfig, memoryWriteDir: f.agentDir }));
  await expect(f.launch([], { PI_CODING_AGENT_DIR: profile }, parentConfig)).rejects.toThrow("operator's launch profile");
  expect(await readFile(config, "utf8")).toBe(bytes);
  const enabled = "memory: {backend: local}\n";
  await writeFile(config, enabled);
  expect((await f.launch([], { PI_CODING_AGENT_DIR: profile }, parentConfig)).memoryWriteDir).toBeNull();
  expect(await readFile(config, "utf8")).toBe(enabled);
}, 60_000);

test("native worker plans private memory from the selected project's effective settings only", async () => {
  const f = await launchFixture();
  const cwd = join(f.root, "project");
  await mkdir(join(cwd, ".omp"), { recursive: true });
  const profileConfig = join(f.agentDir, "config.yml");
  const profileBytes = JSON.stringify({ memory: { backend: "off" }, mnemopi: { scoping: "global" } });
  await writeFile(profileConfig, profileBytes);
  await writeFile(f.configPath, "{}");
  const key = crypto.randomUUID();
  const project = { repoId: "a".repeat(64), subdir: "" };
  const checkout = { ...project, project, repoRoot: cwd, gitDir: join(cwd, ".git") };
  const discover = (previous?: WorkerMemoryBinding) => managedUlwLaunchExtensions({
    cwd, configPath: f.configPath, managedUlwPath: f.remote, extensionPaths: [], commandArgs: [],
    launchArgs: ["--mode", "rpc-ui", "--allow-home", "-e", f.remote, "--config", f.configPath],
    env: { PATH: process.env.PATH, HOME: f.home, PI_CODING_AGENT_DIR: f.agentDir },
    bunCommand: [process.execPath, "--no-env-file"],
    worker: { nativeProfile: true, extensionPaths: [], memory: { key, previous, checkout } },
  });
  const projectConfig = join(cwd, ".omp/config.yml");
  const configure = (backend: string, scoping: string) =>
    writeFile(projectConfig, JSON.stringify({ memory: { backend }, mnemopi: { bank: "chosen", scoping } }));

  expect((await discover()).workerMemory).toBeUndefined();
  await configure("mnemopi", "per-project");
  const selected = await discover();
  expect(selected.workerMemory?.bank).toStartWith("chosen-project-");
  expect(selected.workerMemory?.profile).toEqual(selected.nativeProfile);
  expect(selected.memoryWriteDir).toBeNull();
  const previous = { key, project, profile: "a".repeat(64), file: "1:2", bank: selected.workerMemory!.bank };

  await configure("mnemopi", "per-project-tagged");
  expect((await discover()).workerMemory).toBeUndefined();
  await expect(discover(previous)).rejects.toThrow("different native backend or bank scope");
  await configure("local", "global");
  const dormant = await discover(previous);
  expect(dormant.workerMemoryDormant).toBe(true);
  expect(dormant.workerMemory).toBeUndefined();
  await configure("off", "per-project");
  await expect(discover(previous)).rejects.toThrow("Effective backend is off (project settings)");
  expect(await readFile(profileConfig, "utf8")).toBe(profileBytes);
}, 20_000);

test("combined discovery and preparation publish under the same effective native profile", async () => {
  const f = await launchFixture();
  const agentDir = join(f.root, "dotenv-agent");
  await mkdir(agentDir);
  await writeFile(join(agentDir, "config.yml"), JSON.stringify(offlineMnemopi));
  await writeFile(join(f.root, ".env"), `PI_CODING_AGENT_DIR=${agentDir}\n`);
  const sessionFile = join(f.root, "native", "session.jsonl");
  await mkdir(join(f.root, "native"), { mode: 0o700 });
  const args = ["--mode", "rpc-ui", "--cwd", f.root, "-e", f.remote, "--config", f.configPath, "--session", sessionFile];

  await managedUlwLaunch({
    cwd: f.root, managedUlwPath: f.remote, extensionPaths: [], configPath: f.configPath,
    commandArgs: [], launchArgs: args,
    env: { PATH: process.env.PATH, HOME: f.home, XDG_CONFIG_HOME: join(f.home, "config"), CI: "true" },
    bunCommand: [process.execPath, "--no-env-file"],
  }, {
    stderr: 2, timeoutMs: 10_000,
    manifest: () => ({ options: { command: [process.execPath], cwd: f.root, sessionFile },
      args, configPath: f.configPath, processBackend: "daemon" }),
  });

  const links = await readdir(join(agentDir, "sessions"), { recursive: true, withFileTypes: true });
  const names = links.filter(entry => entry.isSymbolicLink() && entry.name.endsWith(".jsonl"));
  expect(names).toHaveLength(1);
  expect(await realpath(join(names[0]!.parentPath, names[0]!.name))).toBe(sessionFile);
}, 20_000);

test("SDK preparation does not create a journal or publish links after its discovered agent alias is redirected", async () => {
  const f = await launchFixture();
  const alias = join(f.root, "profile-alias");
  const foreign = join(f.root, "foreign-agent");
  const sessionFile = join(f.root, "native", "session.jsonl");
  await mkdir(foreign);
  await symlink(f.agentDir, alias);
  const args = ["--mode", "rpc-ui", "--cwd", f.root, "-e", f.remote, "--config", f.configPath, "--session", sessionFile];

  await expect(managedUlwLaunch({
    cwd: f.root, managedUlwPath: f.remote, extensionPaths: [], configPath: f.configPath,
    commandArgs: [], launchArgs: args,
    env: { PATH: process.env.PATH, HOME: f.home, PI_CODING_AGENT_DIR: alias, CI: "true" },
    bunCommand: [process.execPath, "--no-env-file"],
  }, {
    stderr: 2, timeoutMs: 10_000,
    async manifest() {
      await rename(alias, join(f.root, "previous-alias"));
      await symlink(foreign, alias);
      return { options: { command: [process.execPath], cwd: f.root, sessionFile },
        args, configPath: f.configPath, processBackend: "daemon" };
    },
  })).rejects.toThrow("Native session preparation failed");

  await expect(lstat(sessionFile)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await readdir(foreign)).toEqual([]);
}, 20_000);

test("stock launch includes original plugin-dir hooks in native exclusion snapshots", async () => {
  const f = await launchFixture();
  const plugin = join(f.root, "operator-plugin");
  const hook = join(plugin, "hooks/pre/plugin-proof.ts");
  await mkdir(join(plugin, "hooks/pre"), { recursive: true });
  await writeFile(hook, "throw new Error('plugin discovery must not execute factories');\n");
  const launch = await f.launch([`--plugin-dir=${plugin}`]);
  expect(launch.noExtensions).toBe(true);
  expect(launch.extensionPaths).toContain(hook);
  expect(launch.extensionPaths).not.toContain(f.oldUlw);
}, 60_000);

test("stock launch rejects ULW plugin-dir resources that --no-extensions cannot exclude", async () => {
  const f = await launchFixture();
  await writeFile(f.configPath, "{}");
  await expect(f.launch(["--plugin-dir", f.oldUlw])).rejects.toThrow("cannot exclude another ULW copy's plugin resources");
}, 60_000);

test("stock launch rejects non-launch argv and end-of-options that prevents managed selection", async () => {
  const f = await launchFixture();
  await writeFile(f.configPath, "{}");
  await expect(f.launch(["--"])).rejects.toThrow("does not select the managed ULW package root");
  await expect(f.launch(["zsh", "-c", "exit 0"])).rejects.toThrow("not a shell command");
  await expect(f.launch(["--trusted-extension", join(f.remote, "index.ts")])).rejects.toThrow("--trusted-extension cannot be combined");
  await expect(f.launch(["--trusted-extension", join(f.remote, "index.ts"), "--"])).rejects.toThrow("cannot preserve managed ULW package resources");
}, 60_000);

test("stock launch does not resurrect disabled managed modules when replacing another ULW", async () => {
  const f = await launchFixture();
  await writeFile(f.configPath, JSON.stringify({ extensions: [f.oldUlw],
    disabledExtensions: [`extension-module:${getExtensionNameFromPath(join(f.remote, "index.ts"))}`] }));
  await expect(f.launch()).rejects.toThrow("re-enable disabled modules or change hook order");
}, 60_000);

test("stock launch refuses to change project package resource scope while excluding another ULW copy", async () => {
  const f = await launchFixture();
  await rename(join(f.unrelated, "skills"), join(f.unrelated, "knowledge"));
  await writeFile(join(f.unrelated, "package.json"), JSON.stringify({
    name: "operator-package", omp: { extensions: ["./index.ts"], skills: ["./knowledge"] },
  }));
  await mkdir(join(f.root, ".omp"));
  await writeFile(join(f.root, ".omp/config.yml"), JSON.stringify({ extensions: [f.unrelated, f.oldUlw] }));
  await writeFile(f.configPath, "{}");
  await expect(f.launch()).rejects.toThrow(`change project resource scope to user scope: ${f.unrelated}`);
}, 60_000);

test("real preparation CLI installs the latest published asset, not the newer branch, preserving provenance and skills", async () => {
  const f = await fixture();
  const original = await readFile(join(f.remote, "index.ts"), "utf8");
  await writeFile(join(f.remote, "resource.txt"), "unreleased branch bytes");
  await f.commitUnreleased();
  const expected = {
    revision: f.first.revision, upstreamRevision: f.first.revision, releaseTag: f.first.tag,
    upstreamReleaseTag: f.first.tag, packagePath: f.releasePath(f.first), error: null,
  };
  const aliasedRoot = join(f.root, "logical-root");
  await symlink(f.root, aliasedRoot);
  // The shipped archive contains different files than even the tagged Git tree.
  // Its package scripts also deliberately fail if preparation runs them.
  const output = JSON.parse(await f.cli(["--root", join(aliasedRoot, "managed")]));
  expect(output).toMatchObject({ ...expected, packagePath: join(aliasedRoot, "managed", "releases", f.first.sha256, "package") });
  expect(JSON.parse(await f.cli(["--status"]))).toMatchObject(expected);
  const installed = activeManagedUlw(f.options);
  expect(installed).toBe(f.releasePath(f.first));
  expect(await readFile(join(installed, "resource.txt"), "utf8")).toBe("resource-v1");
  expect(await readFile(join(installed, "release-only.txt"), "utf8")).toBe("published asset bytes");
  expect(JSON.parse(await readFile(join(installed, "package.json"), "utf8")).omp.skills).toEqual(["./skills"]);
  expect((await lstat(join(installed, "index.ts"))).mode & 0o222).toBe(0);
  const provenance = JSON.parse(await readFile(join(installed, "../provenance.json"), "utf8"));
  expect(provenance).toEqual({
    release: { tag: f.first.tag, sha256: f.first.sha256 }, revision: f.first.revision,
    repository: f.remote, preparedAt: expect.any(String),
  });
  expect(JSON.parse(await readFile(join(f.managed, "active.json"), "utf8"))).toEqual(provenance);
  expect(await readFile(join(f.remote, "index.ts"), "utf8")).toBe(original);
  expect(await readFile(join(f.remote, "resource.txt"), "utf8")).toBe("unreleased branch bytes");
  expect(await command(["git", "status", "--porcelain"], f.remote)).toBe("");
}, 60_000);

test("preparation uses the release token only for official GitHub metadata", async () => {
  const token = "ghs_123_fixture.payload.signature";
  const f = await fixture("omp-ulw", `Bearer ${token}`);
  const officialApi = "https://api.github.com/repos/dbc-hbin/omp-superkit/releases/latest";
  const taggedApi = new URL(`tags/${f.first.tag}`, officialApi).href;
  const curl = Bun.which("curl");
  if (!curl) throw new Error("The managed release test needs curl");
  const bin = join(f.root, "bin");
  await mkdir(bin);
  // Route only the official API URL to the fixture. Real curl sends the HTTP
  // requests, so the fixture can deny missing metadata auth or asset auth.
  await writeFile(join(bin, "curl"), `#!/usr/bin/env bun
const args = process.argv.slice(2);
if (process.env.OMP_SUPERAGENT_SUPERKIT_GITHUB_TOKEN || args.some(arg => arg.includes(${JSON.stringify(token)})))
  throw new Error("Release credential escaped onto a subprocess environment or command line");
if (${JSON.stringify([officialApi, taggedApi])}.includes(args.at(-1))) args[args.length - 1] = ${JSON.stringify(f.manifest.releaseApi)};
process.exit(await Bun.spawn([${JSON.stringify(curl)}, ...args], { stdin: "inherit", stdout: "inherit", stderr: "inherit" }).exited);
`, { mode: 0o700 });
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, OMP_SUPERAGENT_SUPERKIT_GITHUB_TOKEN: token };
  await expect(f.cli([], env)).rejects.toThrow("returned error: 403");
  await writeFile(f.manifestPath, JSON.stringify({ ...f.manifest, releaseApi: officialApi }));

  const result = JSON.parse(await f.cli([], env));
  expect(result).toMatchObject({ releaseTag: f.first.tag, error: null });
  expect(await readFile(join(activeManagedUlw(f.options), "release-only.txt"), "utf8")).toBe("published asset bytes");

  const pinnedRoot = join(f.root, "pinned");
  const pinnedEnv = { ...env, OMP_SUPERAGENT_SUPERKIT_TEST_TAG: f.first.tag, OMP_SUPERAGENT_SUPERKIT_TEST_SHA256: f.first.sha256 };
  expect(JSON.parse(await f.cli(["--root", pinnedRoot], pinnedEnv))).toMatchObject({ releaseTag: f.first.tag, error: null });
  await expect(f.cli([], { ...pinnedEnv, OMP_SUPERAGENT_SUPERKIT_TEST_SHA256: "0".repeat(64) }))
    .rejects.toThrow("does not match the selected test ZIP digest");
  await writeFile(join(f.remote, "resource.txt"), "another stable release");
  const second = await f.commit();
  await expect(f.cli([], pinnedEnv)).rejects.toThrow(`Expected Superkit release ${f.first.tag}, got ${second.tag}`);
  expect(activeManagedUlw(f.options)).toBe(f.releasePath(f.first));
  // Gateway maintenance follows latest even with inherited CI pins.
  expect(JSON.parse(await f.cli(["--latest"], pinnedEnv))).toMatchObject({
    releaseTag: second.tag, upstreamReleaseTag: second.tag, error: null,
  });
  expect(activeManagedUlw(f.options)).toBe(f.releasePath(second));
  expect(await readFile(join(f.releasePath(f.first), "release-only.txt"), "utf8")).toBe("published asset bytes");
}, 60_000);

test("a legacy branch installation migrates to the published package at the same commit without rewriting old files", async () => {
  const f = await fixture();
  const legacyRoot = join(f.managed, "revisions", f.first.revision);
  const legacyPackage = join(legacyRoot, "package");
  await mkdir(f.managed, { mode: 0o700 });
  await mkdir(legacyRoot, { recursive: true });
  await cp(f.remote, legacyPackage, { recursive: true, filter: source => source !== join(f.remote, ".git") });
  const legacyResource = join(legacyPackage, "resource.txt");
  await writeFile(legacyResource, "legacy installation bytes");
  await chmod(legacyResource, 0o444);
  const legacyInode = (await lstat(legacyResource)).ino;
  const legacy = JSON.stringify({
    revision: f.first.revision, repository: f.remote, branch: "refs/heads/main", preparedAt: "2025-01-01T00:00:00.000Z",
  });
  const provenancePath = join(legacyRoot, "provenance.json");
  await writeFile(join(f.managed, "owner.json"), JSON.stringify({ owner: "omp-superagent-managed-ulw-v1" }));
  await writeFile(join(f.managed, "active.json"), legacy);
  await writeFile(provenancePath, legacy, { mode: 0o444 });
  await chmod(legacyPackage, 0o555);
  expect(activeManagedUlw(f.options)).toBe(legacyPackage);

  const updated = await updateManagedUlw(f.options);
  expect(updated).toMatchObject({ revision: f.first.revision, releaseTag: f.first.tag, packagePath: f.releasePath(f.first) });
  expect(activeManagedUlw(f.options)).toBe(f.releasePath(f.first));
  expect(await readFile(join(f.releasePath(f.first), "release-only.txt"), "utf8")).toBe("published asset bytes");
  expect(await readFile(legacyResource, "utf8")).toBe("legacy installation bytes");
  expect((await lstat(legacyResource)).ino).toBe(legacyInode);
  expect(await readFile(provenancePath, "utf8")).toBe(legacy);
}, 60_000);

test("a published asset with the wrong SHA-256 cannot replace the active package", async () => {
  const f = await fixture();
  await updateManagedUlw(f.options);
  const pointerPath = join(f.managed, "active.json");
  const pointer = await readFile(pointerPath, "utf8");
  await writeFile(join(f.remote, "resource.txt"), "valid content, wrong SHA-256");
  const second = await f.commit();
  const wrongSha256 = `${second.sha256.startsWith("0") ? "1" : "0"}${second.sha256.slice(1)}`;
  f.selectLatest(second, wrongSha256);

  await expect(updateManagedUlw(f.options)).rejects.toThrow("previous active revision retained");
  const status = managedUlwStatus(f.options);
  expect(status).toMatchObject({
    revision: f.first.revision, releaseTag: f.first.tag, upstreamRevision: second.revision, upstreamReleaseTag: second.tag,
    updating: false,
  });
  expect(status.error).toContain("ZIP failed SHA-256 verification");
  expect(await readFile(pointerPath, "utf8")).toBe(pointer);
  expect(activeManagedUlw(f.options)).toBe(f.releasePath(f.first));
  expect(await readdir(join(f.managed, "releases"))).toEqual([f.first.sha256]);
}, 60_000);

test("upgrades to a renamed release ZIP with canonical SUPER skills and multiple extension modules", async () => {
  const f = await fixture();
  await updateManagedUlw(f.options);
  const firstPath = activeManagedUlw(f.options);
  const firstBytes = await readFile(join(firstPath, "index.ts"), "utf8");
  const inode = (await lstat(join(firstPath, "index.ts"))).ino;
  await updateManagedUlw(f.options);
  expect(activeManagedUlw(f.options)).toBe(firstPath);
  expect((await lstat(join(firstPath, "index.ts"))).ino).toBe(inode);
  const manifestPath = join(f.remote, "package.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  await writeFile(manifestPath, JSON.stringify({ ...manifest, name: "omp-superkit",
    omp: { extensions: ["./extensions/discovery.ts", "./index.ts"] } }));
  await mkdir(join(f.remote, "extensions"));
  await writeFile(join(f.remote, "extensions/discovery.ts"), `
    export default function extra(pi) {
      pi.registerFlag("fixture-canonical", { description: "Canonical package fixture", type: "boolean", default: true });
    }
  `);
  await moveWorkflowSkills(f.remote);
  for (const [index, id] of ["fixture", "super", "super-plan", "super-run", "super-loop", "super-graph", "super-research"].entries()) {
    await rename(join(f.remote, "skills", id), join(f.remote, "skills", `resource-${index}`));
  }
  await writeFile(join(f.remote, "index.ts"), await promptExtension("v2", "missing-descriptor"));
  const second = await f.commit({ asset: "managed-extension-bundle.zip", prefix: "release-package/" });
  expect(JSON.parse(await f.cli(["--release"]))).toEqual({ tag: second.tag, sha256: second.sha256 });
  expect(activeManagedUlw(f.options)).toBe(firstPath);
  const updated = await updateManagedUlw(f.options);
  expect(updated).toMatchObject({ revision: second.revision, releaseTag: second.tag });
  const secondPath = activeManagedUlw(f.options);
  expect(JSON.parse(await readFile(join(secondPath, "package.json"), "utf8")).name).toBe("omp-superkit");
  const secondBytes = await readFile(join(secondPath, "index.ts"), "utf8");
  const secondInode = (await lstat(join(secondPath, "index.ts"))).ino;
  expect(secondPath).not.toBe(firstPath);
  expect(await readFile(join(firstPath, "index.ts"), "utf8")).toBe(firstBytes);
  expect((await lstat(join(firstPath, "index.ts"))).ino).toBe(inode);
  await writeFile(join(f.remote, "index.ts"), "export default function incompatible() { throw new Error('fixture-incompatible-api'); }\n");
  const broken = await f.commit({ prefix: "" });
  await expect(updateManagedUlw(f.options)).rejects.toThrow("previous active revision retained");
  expect(activeManagedUlw(f.options)).toBe(secondPath);
  const failed = managedUlwStatus(f.options);
  expect(failed).toMatchObject({
    revision: second.revision, releaseTag: second.tag, upstreamRevision: broken.revision, upstreamReleaseTag: broken.tag,
  });
  expect(failed.error).toContain("fixture-incompatible-api");
  expect(failed.updating).toBe(false);
  expect(await readFile(join(secondPath, "index.ts"), "utf8")).toBe(secondBytes);
  expect((await lstat(join(secondPath, "index.ts"))).ino).toBe(secondInode);
  expect(await readFile(join(firstPath, "index.ts"), "utf8")).toBe(firstBytes);
  expect(await command(["git", "status", "--porcelain"], f.remote)).toBe("");
  await writeFile(f.manifestPath, JSON.stringify({ ...f.manifest, repository: join(f.root, "missing.git") }));
  await expect(updateManagedUlw(f.options)).rejects.toThrow("previous active revision retained");
  expect(activeManagedUlw(f.options)).toBe(secondPath);
  expect(managedUlwStatus(f.options).error).not.toBeNull();
  expect(await readFile(join(secondPath, "index.ts"), "utf8")).toBe(secondBytes);
}, 90_000);

test("native Superstack update validation requires the exact command and the release's packaged Moonshot layout", async () => {
  const f = await fixture("omp-superkit");
  // The earlier release has neither resource and remains compatible.
  await updateManagedUlw(f.options);
  expect(activeManagedUlw(f.options)).toBe(f.releasePath(f.first));

  const skillDir = join(f.remote, "skills", "stack-resource");
  const skill = "---\nname: superstack\ndescription: Route requests to the appropriate workflow.\n---\nSelect the appropriate workflow for the current task.\n";
  const skillPath = join(skillDir, "SKILL.md");
  const referencePath = join(skillDir, "references", "moonshot.md");
  const reference = "# Moonshot\n\nCompare the outcome with the original baseline.\n";
  await mkdir(join(skillDir, "references"), { recursive: true });
  const packageManifest = join(f.remote, "package.json");
  const manifest = JSON.parse(await readFile(packageManifest, "utf8"));
  // Keep the fixture version unchanged: the verified release tag is authoritative.
  await writeFile(packageManifest, JSON.stringify({ ...manifest, omp: { extensions: ["./index.ts", "./stack.ts"] } }));
  const writeStackCommand = (name: string) => writeFile(join(f.remote, "stack.ts"), `
    export default function registerStack(pi) {
      pi.registerCommand(${JSON.stringify(name)}, {
        description: "Fixture routing command",
        handler: async () => { throw new Error("Preparation must not execute this command"); },
      });
    }
  `);
  await writeFile(skillPath, skill);
  await writeFile(referencePath, reference);
  await writeStackCommand("superstack");
  const valid = await f.commit({ tag: "v0.1.0" });
  await updateManagedUlw(f.options);
  const active = activeManagedUlw(f.options);
  expect(active).toBe(f.releasePath(valid));
  const pointer = await readFile(join(f.managed, "active.json"), "utf8");

  for (const [tag, includeSkill, includeCommand, includeReference, error] of [
    ["v0.1.1", false, true, true, "skill://superstack"],
    ["v0.1.2", true, false, true, "extension command /superstack is not advertised by the managed package"],
    ["v0.1.3", false, false, true, "skill://superstack"],
    ["v0.1.4", true, true, false, "moonshot.md"],
  ] as const) {
    if (includeSkill) await writeFile(skillPath, skill);
    else await rm(skillPath);
    if (!includeReference) await rm(referencePath);
    await writeStackCommand(includeCommand ? "superstack" : "superstack-example");
    const candidate = await f.commit({ tag });
    await expect(updateManagedUlw(f.options)).rejects.toThrow("previous active revision retained");
    expect(managedUlwStatus(f.options)).toMatchObject({
      revision: valid.revision, releaseTag: valid.tag, upstreamRevision: candidate.revision, upstreamReleaseTag: tag,
      updating: false, error: expect.stringContaining(error),
    });
    expect(await readFile(join(f.managed, "active.json"), "utf8")).toBe(pointer);
    expect(activeManagedUlw(f.options)).toBe(active);
    expect(await readFile(join(active, "skills/stack-resource/SKILL.md"), "utf8")).toBe(skill);
    expect(await readFile(join(active, "skills/stack-resource/references/moonshot.md"), "utf8")).toBe(reference);
    expect((await readdir(f.managed)).filter(entry => entry.startsWith(".stage-"))).toEqual([]);
    expect((await readdir(join(f.managed, "releases"))).sort()).toEqual([f.first.sha256, valid.sha256].sort());
  }

  // Native discovery uses the skill ID, not the directory name.
  const moonshotDir = join(f.remote, "skills", "engineering-resource");
  const moonshot = "---\nname: moonshot\ndescription: Scope an engineering target.\n---\nMeasure the equivalent outcome.\n";
  await mkdir(moonshotDir);
  await writeFile(join(moonshotDir, "SKILL.md"), moonshot);
  const modern = await f.commit({ tag: "v0.3.3" });
  await expect(updateManagedUlw(f.options)).resolves.toMatchObject({ revision: modern.revision, releaseTag: modern.tag });
  const modernPath = activeManagedUlw(f.options);
  expect(modernPath).toBe(f.releasePath(modern));
  expect(await readFile(join(modernPath, "skills/engineering-resource/SKILL.md"), "utf8")).toBe(moonshot);

  await rm(join(moonshotDir, "SKILL.md"));
  await writeFile(referencePath, reference);
  const obsolete = await f.commit({ tag: "v0.3.4" });
  await expect(updateManagedUlw(f.options)).rejects.toThrow("skill://moonshot");
  expect(managedUlwStatus(f.options)).toMatchObject({ releaseTag: modern.tag, upstreamReleaseTag: obsolete.tag });
  expect(activeManagedUlw(f.options)).toBe(modernPath);
}, 90_000);

for (const [defect, rejection] of [
  ["no-effect", "exactly one applied model preset"],
  ["empty-preset", "working instructions"],
  ["model-insensitive-preset", "Supported model-specific instructions must differ from the no-model prompt"],
  ["missing-workflow", "exactly one explicitly activated SUPER policy"],
  ["duplicate-preset", "exactly one applied model preset"],
  ["duplicate-workflow", "exactly one explicitly activated SUPER policy"],
  ["missing-command", "extension command /super-run is not advertised by the managed package"],
  ["mismatched-policy", "Activated SUPER policy must use the installed ultrawork directive"],
  ["quoted-workflow", "Ordinary or quoted text must not activate SUPER policy"],
  ["injected-workflow", "Ordinary or quoted text must not activate SUPER policy"],
  ["prompt-sends-user-message", "prompt probe forbids agent, tool, service and session-control effects"],
  ["plain-pointer", "Only an explicitly selected specialized SUPER invocation may add a workflow directive"],
  ["renamed-skill", "Native Superkit skill discovery must retain skill://ulw-execute and its installed path"],
  ["legacy-pointer", "SUPER directive must name /super-graph and point to its installed super-graph skill"],
  ["wrong-pointer-command", "SUPER directive must name /super-graph and point to its installed super-graph skill"],
  ["joined-pointer-command", "SUPER directive must name /super-graph and point to its installed mass-ulw skill"],
  ["path-prefix-pointer", "SUPER directive must name /super-graph and point to its installed mass-ulw skill"],
  ["hidden-canonical-skill", "Native Superkit skill discovery must retain skill://super-run and its installed path"],
  ["escaped-canonical-skill", "Managed ULW resource symlink leaves its package"],
] as const) {
  test(`rejects ${defect} candidate before changing the active pointer`, async () => {
    const f = await fixture();
    await updateManagedUlw(f.options);
    const active = activeManagedUlw(f.options);
    const pointer = await readFile(join(f.managed, "active.json"), "utf8");
    const installed = await readFile(join(active, "index.ts"), "utf8");
    await writeFile(join(f.remote, "index.ts"), await promptExtension("incompatible", defect));
    if (defect === "legacy-pointer" || defect === "wrong-pointer-command" ||
        defect === "hidden-canonical-skill" || defect === "escaped-canonical-skill") {
      await moveWorkflowSkills(f.remote);
    }
    if (defect === "renamed-skill" || defect === "hidden-canonical-skill") {
      const id = defect === "renamed-skill" ? "ulw-execute" : "super-run";
      const path = join(f.remote, "skills", id, "SKILL.md");
      const original = await readFile(path, "utf8");
      await writeFile(path, original.replace(`name: ${id}`, "name: different-workflow"));
    }
    if (defect === "escaped-canonical-skill") {
      const skill = join(f.remote, "skills/super/SKILL.md");
      await rm(skill);
      // Resolve inside the extraction directory, but outside the package.
      // An absolute symlink is rejected earlier by some system unzip builds.
      await symlink("../../..", skill);
    }
    const candidate = await f.commit();
    await expect(updateManagedUlw(f.options)).rejects.toThrow("previous active revision retained");
    expect(await readFile(join(f.managed, "active.json"), "utf8")).toBe(pointer);
    expect(activeManagedUlw(f.options)).toBe(active);
    expect(await readFile(join(active, "index.ts"), "utf8")).toBe(installed);
    const status = managedUlwStatus(f.options);
    expect(status.revision).toBe(f.first.revision);
    expect(status.upstreamRevision).toBe(candidate.revision);
    expect(status.updating).toBe(false);
    expect(status.error).toContain(rejection);
    expect((await readdir(f.managed)).filter(entry => entry.startsWith(".stage-"))).toEqual([]);
    expect(await readdir(join(f.managed, "releases"))).toEqual([f.first.sha256]);
  }, 90_000);
}

test("an already prepared release with a loadable no-op still needs the composition probe before activation", async () => {
  const f = await fixture();
  await updateManagedUlw(f.options);
  const active = activeManagedUlw(f.options);
  const pointer = await readFile(join(f.managed, "active.json"), "utf8");
  await writeFile(join(f.remote, "index.ts"), "export default function legacyLoadOnlyFixture() {}\n");
  const candidate = await f.commit();
  // Simulate an immutable release accepted by a load-only gate. The wire stub
  // no longer serves its archive, so the refusal must come from the local probe.
  const releaseRoot = join(f.managed, "releases", candidate.sha256);
  const prepared = f.releasePath(candidate);
  await mkdir(releaseRoot);
  const archive = join(f.root, candidate.asset);
  await command(["unzip", "-q", archive, "-d", releaseRoot], f.root);
  await rename(join(releaseRoot, "omp-superkit"), prepared);
  await rm(archive);
  await writeFile(join(releaseRoot, "provenance.json"), JSON.stringify({
    release: { tag: candidate.tag, sha256: candidate.sha256 }, revision: candidate.revision,
    repository: f.remote, preparedAt: new Date().toISOString(),
  }), { mode: 0o444 });
  await chmod(join(prepared, "index.ts"), 0o444);
  await chmod(join(prepared, "skills"), 0o555);
  await chmod(prepared, 0o555);
  await expect(updateManagedUlw(f.options)).rejects.toThrow("exactly one applied model preset");
  expect(await readFile(join(f.managed, "active.json"), "utf8")).toBe(pointer);
  expect(activeManagedUlw(f.options)).toBe(active);
  expect(managedUlwStatus(f.options)).toMatchObject({
    upstreamRevision: candidate.revision, upstreamReleaseTag: candidate.tag, updating: false,
  });
  expect(await readFile(join(prepared, "index.ts"), "utf8")).toContain("legacyLoadOnlyFixture");
  expect((await readdir(f.managed)).filter(entry => entry.startsWith(".stage-"))).toEqual([]);
}, 90_000);

test("concurrent real installer processes serialize and never publish an incomplete release", async () => {
  const f = await fixture();
  const [first, second] = await Promise.all([f.cli(), f.cli()]);
  const expected = { revision: f.first.revision, releaseTag: f.first.tag, packagePath: f.releasePath(f.first) };
  expect(JSON.parse(first)).toMatchObject(expected);
  expect(JSON.parse(second)).toMatchObject(expected);
  expect(activeManagedUlw(f.options)).toBe(f.releasePath(f.first));
  expect((await readdir(f.managed)).filter(entry => entry.startsWith(".stage-"))).toEqual([]);
  expect(await readdir(join(f.managed, "releases"))).toEqual([f.first.sha256]);
}, 60_000);

test("new Hosts select the newly active package despite an old head marker; live Hosts retain readable old files", async () => {
  const f = await fixture();
  await updateManagedUlw(f.options);
  const firstPath = activeManagedUlw(f.options);
  const launcher = join(f.root, "host.ts");
  await writeStockHostExecutable(launcher, `import * as fs from 'node:fs';
import { recordHostFixture } from ${JSON.stringify(resolve(import.meta.dir, "fixtures/host-fixture-processes.ts"))};
import { stockHostFixture } from ${JSON.stringify(resolve(import.meta.dir, "fixtures/stock-host.ts"))};
import { readSessionHeaderId } from ${JSON.stringify(import.meta.resolve("@oh-my-pi/pi-coding-agent/session/session-loader"))};
recordHostFixture(${JSON.stringify(f.root)});
const args=process.argv.slice(2); const value=flag=>args[args.indexOf(flag)+1];
const socket=process.env.OMP_SUPERAGENT_HOST_SOCKET; const sessionFile=value('--session');
const packagePath=process.env.OMP_SUPERAGENT_MANAGED_ULW_PATH;
fs.writeFileSync(socket+'.observed.json',JSON.stringify({packagePath,args,managedRoot:process.env.OMP_SUPERAGENT_TEST_MANAGED_ULW_ROOT}));
const sessionId=await readSessionHeaderId(sessionFile);
if(!sessionId)throw new Error('Fixture requires the actual persisted session identity');
await stockHostFixture({sessionId,sessionFile,state:()=>({sessionName:fs.readFileSync(packagePath+'/index.ts','utf8')})});`);
  const home = join(f.root, "host-home");
  await mkdir(join(home, "agent"), { recursive: true });
  await writeFile(join(home, "agent/config.yml"), JSON.stringify(offlineMnemopi), { mode: 0o600 });
  const launch = async (name: string, env: Record<string, string>, managedUlwRoot?: string) => {
    const options: HostOptions = { command: [launcher], socketPath: join(f.root, `${name}.sock`),
      sessionFile: join(f.root, `${name}.jsonl`), cwd: f.root, extensionPath: launcher,
      managedUlwRoot, env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, PI_CODING_AGENT_DIR: join(home, "agent"), ...env },
      logPath: join(f.root, `${name}.log`), subagentConcurrency: 1 };
    await f.startFixtureHost(options);
    return JSON.parse(await readFile(options.socketPath + ".observed.json", "utf8")) as { packagePath: string; args: string[]; managedRoot: string };
  };
  const head = await launch("head", {}, f.managed);
  expect(head.packagePath).toBe(firstPath);
  expect(head.managedRoot).toBe(f.managed);
  await writeFile(join(f.remote, "index.ts"), await promptExtension("v2"));
  await f.commit();
  await updateManagedUlw(f.options);
  const secondPath = activeManagedUlw(f.options);
  const lane = await launch("lane", { OMP_SUPERAGENT_MANAGED_ULW_PATH: head.packagePath,
    OMP_SUPERAGENT_TEST_MANAGED_ULW_ROOT: head.managedRoot });
  expect(lane.packagePath).toBe(secondPath);
  expect(lane.packagePath).not.toBe(head.packagePath);
  expect(head.args.filter(arg => arg === firstPath)).toHaveLength(1);
  expect(lane.args.filter(arg => arg === secondPath)).toHaveLength(1);
  expect(await readFile(join(head.packagePath, "index.ts"), "utf8")).toContain("v1");
  const liveHead = await connect(join(f.root, "head.sock"));
  try {
    const response = await liveHead.request({ type: "get_state" });
    expect(JSON.stringify(response)).toContain("v1");
    expect(JSON.stringify(response)).not.toContain("v2");
  } finally { await liveHead.close(); }
}, 90_000);

test("missing resources and a failed release lookup cannot activate; unrelated local checkout is untouched", async () => {
  const f = await fixture();
  await expect(updateManagedUlw({ ...f.options, root: f.remote })).rejects.toThrow();
  expect(await command(["git", "status", "--porcelain"], f.remote)).toBe("");
  await rm(join(f.remote, "skills"), { recursive: true });
  const broken = await f.commit();
  await expect(updateManagedUlw(f.options)).rejects.toThrow("previous active revision retained");
  expect(managedUlwStatus(f.options)).toMatchObject({ upstreamReleaseTag: broken.tag, error: expect.stringContaining("skills") });
  await expect(Promise.resolve().then(() => activeManagedUlw(f.options))).rejects.toThrow("not installed");
  await writeFile(f.manifestPath, JSON.stringify({ ...f.manifest, releaseApi: new URL("/missing", f.manifest.releaseApi).href }));
  await expect(updateManagedUlw(f.options)).rejects.toThrow("previous active revision retained");
  expect(managedUlwStatus(f.options)).toMatchObject({ revision: null, upstreamReleaseTag: null, error: expect.stringContaining("404") });
}, 60_000);

test("an older published latest release cannot replace the live package; a crashed SQLite lock owner needs no lock-file deletion", async () => {
  const f = await fixture();
  await updateManagedUlw(f.options);
  await writeFile(join(f.remote, "resource.txt"), "resource-v2");
  const second = await f.commit();
  await updateManagedUlw(f.options);
  const secondPath = activeManagedUlw(f.options);
  f.selectLatest(f.first);
  await expect(updateManagedUlw(f.options)).rejects.toThrow("fast-forward");
  expect(activeManagedUlw(f.options)).toBe(secondPath);
  expect(await readFile(join(secondPath, "resource.txt"), "utf8")).toBe("resource-v2");
  expect(managedUlwStatus(f.options)).toMatchObject({
    releaseTag: second.tag, upstreamReleaseTag: f.first.tag, upstreamRevision: f.first.revision,
  });
  f.selectLatest(second);
  const lockPath = join(f.managed, "update.sqlite");
  const before = (await lstat(lockPath)).ino;
  const owner = Bun.spawn([process.execPath, "-e", `import { Database } from 'bun:sqlite';
const db = new Database(${JSON.stringify(lockPath)}); db.exec('BEGIN IMMEDIATE');
console.log('locked'); await Bun.stdin.text();`], { cwd: f.root, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  try {
    const reader = owner.stdout.getReader();
    const ready = await reader.read();
    if (ready.done || !new TextDecoder().decode(ready.value).includes("locked")) throw new Error("Lock fixture failed to acquire ownership");
    reader.releaseLock();
    owner.kill("SIGKILL");
    await owner.exited;
    await updateManagedUlw(f.options);
    expect((await lstat(lockPath)).ino).toBe(before);
    expect(activeManagedUlw(f.options)).toBe(secondPath);
    expect(managedUlwStatus(f.options).error).toBeNull();
  } finally { owner.kill("SIGKILL"); await owner.exited; }
}, 90_000);

test("managedUlwLaunch enforces discovery timeout independently of preparation timeout", async () => {
  const f = await launchFixture();
  let manifestCalled = false;
  await expect(managedUlwLaunch({
    cwd: f.root,
    managedUlwPath: f.remote,
    extensionPaths: [],
    configPath: f.configPath,
    commandArgs: [],
    launchArgs: ["--mode", "rpc-ui", "--cwd", f.root, "-e", f.remote, "--config", f.configPath],
    env: { PATH: process.env.PATH, HOME: f.home, PI_CODING_AGENT_DIR: f.agentDir, XDG_CONFIG_HOME: join(f.home, "config"), CI: "true" },
    bunCommand: [process.execPath, "--no-env-file"],
    discoveryTimeoutMs: 1,
  }, {
    stderr: 2,
    timeoutMs: 30_000,
    manifest: () => {
      manifestCalled = true;
      return {};
    },
  })).rejects.toThrow("Stock OMP discovery timed out");
  expect(manifestCalled).toBe(false);
});

function mockLaunchOptions(script: string) {
  return {
    cwd: import.meta.dir,
    managedUlwPath: import.meta.dir,
    extensionPaths: [],
    configPath: join(import.meta.dir, "unused"),
    commandArgs: [],
    launchArgs: [],
    env: { PATH: process.env.PATH },
    bunCommand: ["/bin/sh", "-c", script],
    discoveryTimeoutMs: 1_000,
  };
}

test("returns the typed discovery refusal without waiting for the helper to exit", async () => {
  await expect(managedUlwLaunch(mockLaunchOptions(`
IFS= read -r _input
printf '\nMANAGED_ULW_LAUNCH_ERROR "test discovery refusal"\n'
exec sleep 4
`))).rejects.toThrow("test discovery refusal");
}, 2_000);

test("preparation timeout does not wait on a background process holding stdout", async () => {
  await expect(managedUlwLaunch(mockLaunchOptions(`
IFS= read -r _input
printf '\nMANAGED_ULW_LAUNCH {"extensionPaths":[],"noExtensions":true,"memoryWriteDir":null}\n'
cat >/dev/null
sleep 4 &
`), { stderr: 2, timeoutMs: 100, manifest: () => ({}) })).rejects.toThrow("Native session preparation timed out");
}, 2_000);

test("a late manifest builder cannot cross the worker launch fence", async () => {
  const manifest = Promise.withResolvers<object>();
  const clock = spyOn(performance, "now");
  let fenced = false;
  try {
    await expect(managedUlwLaunch(mockLaunchOptions(`
IFS= read -r _input
printf '\nMANAGED_ULW_LAUNCH {"extensionPaths":[],"noExtensions":true,"memoryWriteDir":null}\n'
cat >/dev/null
`), {
      stderr: 2, timeoutMs: 100,
      manifest: () => {
        // Model a timer firing before the clock reaches the absolute deadline.
        clock.mockReturnValue(performance.now());
        return manifest.promise;
      },
      beforeManifest: () => { fenced = true; },
    })).rejects.toThrow("Native session preparation timed out");
    manifest.resolve({});
    await Bun.sleep(0);
    expect(fenced).toBe(false);
  } finally { clock.mockRestore(); }
});
