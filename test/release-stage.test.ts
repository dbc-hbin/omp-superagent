import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { loadConfig } from "../src/config/config";
import { installedReleaseRoot, parseReleaseTarget, releaseRoot, stageRelease } from "../src/gateway/release-stage";

const version = "9.8.7";
const officialUrl = `https://github.com/dbc-hbin/omp-superagent/releases/download/v${version}/omp-superagent-${version}.tgz`;
const assetUrl = "https://release-assets.githubusercontent.com/github-production-release-asset/fixture?signature=example";
const platform = `${process.platform}-${process.arch}`;
const gateway = `gateway/bin/omp-gateway-${platform}`;
const owner = `host-owner/bin/omp-host-owner-${platform}`;
const headCore = `host-owner/bin/omp-head-core-${platform}.${process.platform === "darwin" ? "dylib" : "so"}`;
const temporary: string[] = [];
const source = new URL("../src/", import.meta.url);

async function privateState() {
  const path = await mkdtemp(join(tmpdir(), "omp-release-test-"));
  temporary.push(path);
  return path;
}

async function makeRemovable(path: string) {
  await chmod(path, 0o700);
  for (const entry of await readdir(path, { withFileTypes: true }))
    if (entry.isDirectory()) await makeRemovable(join(path, entry.name));
}

afterEach(async () => {
  mock.restore();
  for (const path of temporary.splice(0)) {
    await makeRemovable(path);
    await rm(path, { force: true, recursive: true });
  }
});

function mockFetch(implementation: (...args: Parameters<typeof fetch>) => Promise<Response>) {
  return spyOn(globalThis, "fetch").mockImplementation(Object.assign(implementation, { preconnect: fetch.preconnect }));
}

function nativeHeader(executable: boolean) {
  const data = Buffer.alloc(32);
  if (process.platform === "darwin") {
    data.writeUInt32LE(0xfeedfacf, 0);
    data.writeUInt32LE(process.arch === "arm64" ? 0x0100000c : 0x01000007, 4);
    data.writeUInt32LE(executable ? 2 : 6, 12);
  } else {
    data.writeUInt32LE(0x464c457f, 0);
    data[4] = 2;
    data[5] = 1;
    data.writeUInt16LE(executable ? 2 : 3, 16);
    data.writeUInt16LE(process.arch === "arm64" ? 183 : 62, 18);
  }
  return data;
}

function tarEntry(path: string, body: Buffer, mode: number, kind = "0", link = "") {
  const header = Buffer.alloc(512);
  header.write(`package/${path}`);
  header.write(mode.toString(8).padStart(7, "0"), 100);
  header.write(body.length.toString(8).padStart(11, "0"), 124);
  header.fill(32, 148, 156);
  header.write(kind, 156);
  header.write(link, 157);
  header.write("ustar\0", 257);
  header.write(header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, "0") + "\0", 148);
  return Buffer.concat([header, body, Buffer.alloc((512 - body.length % 512) % 512)]);
}

interface FixtureOptions {
  version?: string;
  manifest?: Record<string, unknown>;
  mode?: number;
  escapedPath?: string;
  cli?: string;
  bundleScript?: string;
  extraEntries?: Buffer[];
}

function fixtureFiles(options: FixtureOptions) {
  return [
    ["package.json", JSON.stringify({ name: "omp-superagent", version: options.version ?? version,
      engines: { bun: ">=1.4.4" }, ...options.manifest }), 0o644],
    ["src/cli.ts", options.cli ?? "export {};\n", 0o644],
    ["scripts/prepare-worker-memory.ts", options.bundleScript ?? `
      import { mkdir, writeFile } from "node:fs/promises";
      const out = new URL("../.upstream/", import.meta.url);
      await mkdir(out);
      await writeFile(new URL("worker-memory-sdk.mjs", out), "export {};\\n");
    `, 0o644],
    [gateway, nativeHeader(true), options.mode ?? 0o755],
    [owner, nativeHeader(true), 0o755],
    [headCore, nativeHeader(false), 0o644],
  ] as const;
}

function releaseFixture(archive: Uint8Array<ArrayBuffer>, releaseVersion = version) {
  const target = { version: releaseVersion, sha256: Bun.CryptoHasher.hash("sha256", archive, "hex") };
  return { archive, target };
}

function fixture(options: FixtureOptions = {}) {
  const archive = gzipSync(Buffer.concat([
    ...fixtureFiles(options).map(([path, body, mode]) => tarEntry(path, typeof body === "string" ? Buffer.from(body) : body, mode)),
    ...(options.escapedPath ? [tarEntry(options.escapedPath, Buffer.from("outside"), 0o644)] : []),
    ...(options.extraEntries ?? []),
    Buffer.alloc(1024),
  ]));
  return releaseFixture(new Uint8Array(archive), options.version);
}

async function packFixture(root: string, files: readonly (readonly [string, string | Buffer, number])[]) {
  const packageDir = join(root, "package-input");
  for (const [name, data, mode] of files) {
    const path = join(packageDir, name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, data, { mode });
  }
  const path = join(root, "bun-packed.tgz");
  const child = Bun.spawn([process.execPath, "pm", "pack", "--ignore-scripts", "--filename", path], {
    cwd: packageDir, env: { HOME: root, TMPDIR: root, LANG: "C", LC_ALL: "C" }, stdout: "pipe", stderr: "pipe", timeout: 5_000,
  });
  const [code, stdout, stderr] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
  expect(code, `${stdout}\n${stderr}`).toBe(0);
  return releaseFixture(new Uint8Array(await readFile(path)));
}

function paxRecord(value: string) {
  const bodyBytes = Buffer.byteLength(value) + 2;
  let size = bodyBytes + 1;
  while (size !== bodyBytes + String(size).length) size = bodyBytes + String(size).length;
  return `${size} ${value}\n`;
}

function selectRelease(state: string, target: { version: string; sha256: string }, ulwRoot: string | null) {
  using db = new Database(join(state, "coordination.sqlite"));
  db.run("CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  db.run("INSERT OR REPLACE INTO metadata VALUES ('gateway:active-release', ?)", [JSON.stringify({ target, ulwRoot })]);
}

async function runCli(cwd: string, args: string[], env?: Record<string, string>, entry = fileURLToPath(new URL("cli.ts", source))) {
  const child = Bun.spawn([process.execPath, "--no-env-file", entry, ...args], {
    cwd, env: { PATH: process.env.PATH, OMP_STAGE_TEST_TOKEN: "fixture-only", ...env },
    stdout: "pipe", stderr: "pipe", timeout: 5_000,
  });
  const [code, stdout, stderr] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
  return { code, stdout, stderr };
}

test("release targets accept only canonical bounded versions and lowercase digests", () => {
  const sha256 = "ab".repeat(32);
  expect(parseReleaseTarget({ version: "0.4294967295.1", sha256 })).toEqual({ version: "0.4294967295.1", sha256 });
  for (const version of ["9.8.7\n", "09.8.7", "v9.8.7", "4294967296.0.0", "9.8.7-rc", "9.8.7+build", "../9.8.7"])
    expect(() => parseReleaseTarget({ version, sha256 })).toThrow();
  for (const invalid of [sha256.toUpperCase(), `${sha256}\n`, `sha256:${sha256}`])
    expect(() => parseReleaseTarget({ version, sha256: invalid })).toThrow();
  expect(() => parseReleaseTarget({ version, sha256, url: "https://example.com" })).toThrow();
});

test("stages only the exact asset, atomically publishes it, and reuses without downloading", async () => {
  const parent = await privateState();
  const state = join(parent, "instance");
  const alias = join(parent, "via");
  await mkdir(state, { mode: 0o700 });
  await symlink(parent, alias);
  const { archive, target } = fixture({ manifest: { scripts: { postinstall: "exit 1" } } });
  const urls: string[] = [];
  const fetchMock = mockFetch(async (url, init) => {
    urls.push(String(url));
    expect(init?.redirect).toBe("manual");
    expect(await readdir(join(state, "releases"))).not.toContain(`${version}-${target.sha256}`);
    return String(url) === officialUrl ? Response.redirect(assetUrl, 302) : new Response(archive);
  });
  const root = releaseRoot(state, target);
  expect(root).toBe(join(state, "releases", `${version}-${target.sha256}`, "node_modules", "omp-superagent"));
  expect(await stageRelease(state, target)).toBe(root);
  expect(urls).toEqual([officialUrl, assetUrl]);
  expect((await lstat(root)).mode & 0o777).toBe(0o500);
  expect((await lstat(join(root, gateway))).mode & 0o777).toBe(0o500);
  expect(await readFile(join(root, ".upstream/worker-memory-sdk.mjs"), "utf8")).toBe("export {};\n");
  expect(await readdir(join(state, "releases"))).toEqual([`${version}-${target.sha256}`]);
  fetchMock.mockClear();
  expect(await stageRelease(state, target)).toBe(root);
  expect(await installedReleaseRoot(join(alias, "instance"), target)).toBe(await realpath(root));
  await expect(installedReleaseRoot(state, { ...target, version: "9.8.8" })).rejects.toThrow("not staged");
  expect(fetchMock).not.toHaveBeenCalled();
});

test("refuses a release when the fixed worker-memory bundle cannot be prepared", async () => {
  const state = await privateState();
  const { archive, target } = fixture({ bundleScript: "process.exit(1);" });
  mockFetch(async () => new Response(archive));
  await expect(stageRelease(state, target)).rejects.toThrow("worker-memory bundle preparation failed");
  expect(await readdir(join(state, "releases"))).toEqual([]);
});

test("stages actual Bun pack output with Korean and long filenames intact", async () => {
  const state = await privateState();
  const korean = "docs/한글 문서.txt";
  const long = `docs/${"long-".repeat(22)}name.txt`;
  const { archive, target } = await packFixture(state, [
    ...fixtureFiles({ manifest: { files: ["src/", "docs/", "scripts/", "gateway/bin/", "host-owner/bin/"] } }),
    [korean, "한국어 파일 본문", 0o644],
    [long, "long filename contents", 0o644],
  ]);
  mockFetch(async () => new Response(archive));
  const root = await stageRelease(state, target);
  expect(await readFile(join(root, korean), "utf8")).toBe("한국어 파일 본문");
  expect(await readFile(join(root, long), "utf8")).toBe("long filename contents");
  expect(await installedReleaseRoot(state, target)).toBe(await realpath(root));
});

test("the actual staged CLI uses only the selected config and release for start, doctor, and registration", async () => {
  const state = await realpath(await privateState());
  const otherState = await privateState();
  const config = join(state, "config.json");
  const marker = join(state, "operation-ran");
  const omp = join(state, "omp-fixture");
  await writeFile(omp, `#!/bin/sh
if [ "$1" = "--version" ]; then printf 'omp/19.6.0\\n';
elif [ "$1" = "ps" ]; then printf '%s\\n' '--signal SIGNAL';
else printf '%s\\n' '--mode --resume --extension --model rpc-ui'; fi
`, { mode: 0o700 });
  const configValue = { stateDir: ".", headCwd: ".", command: [omp], maxHosts: 2, maxSubagents: 2, idleMs: 0,
    discord: { tokenEnv: "OMP_STAGE_TEST_TOKEN", ownerId: "123", allowedGuildIds: ["456"], allowedChannelIds: [] } };
  const original = JSON.stringify(configValue);
  await writeFile(config, original);

  // Run the real second CLI, injecting atomic replacement just before its
  // entry point. Only the operation endpoints that would affect the outside
  // world are replaced with recorders in this isolated package.
  const entry = (await readFile(new URL("cli.ts", source), "utf8")).replace(/^#![^\n]*\n/, `$&
    import { renameSync } from "node:fs";
    if (process.env.TEST_REPLACE_CONFIG)
      renameSync(process.env.TEST_REPLACE_CONFIG, process.argv[process.argv.indexOf("--config") + 1]);
    if (process.env.TEST_REPLACE_SELECTION) {
      using db = new Database("coordination.sqlite");
      db.run("UPDATE metadata SET value=? WHERE key='gateway:active-release'", [process.env.TEST_REPLACE_SELECTION]);
    }
  `);
  const sources = await Promise.all([
    "config/credentials.ts", "contracts.ts", "group/group-policy.ts",
    "omp/host-owner-path.ts", "omp/installed-omp.ts", "gateway/release-runtime.ts", "gateway/release-stage.ts",
    "gateway/gateway-protocol.ts", "messaging/delivery.ts",
  ].map(async path => [`src/${path}`, await readFile(new URL(path, source)), 0o644] as const));
  const report = `({ args: process.argv.slice(2), root: process.env.OMP_SUPERAGENT_RELEASE_ULW_ROOT,
    handoffConsumed: process.env.OMP_SUPERAGENT_RELEASE_CLI_HANDOFF === undefined })`;
  const { archive, target } = await packFixture(state, [
    ...fixtureFiles({ cli: entry }), ...sources,
    ["src/config/config-base.ts", await readFile(new URL("config/config.ts", source)), 0o644],
    ["src/config/config.ts", `
      import { renameSync } from "node:fs";
      import { loadConfigSource as readSource, parseConfig as parseBase } from "./config-base";
      export * from "./config-base";
      export async function loadConfigSource(path) {
        const source = await readSource(path);
        if (process.env.TEST_REPLACE_AFTER_SNAPSHOT) renameSync(process.env.TEST_REPLACE_AFTER_SNAPSHOT, source.path);
        return source;
      }
      export function parseConfig(value, path) {
        if (value && typeof value === "object" && "futureWorkspace" in value)
          return parseBase({ ...value, headCwd: value.futureWorkspace }, path);
        return parseBase(value, path);
      }
    `, 0o644],
    ["src/gateway/gateway-native.ts", `
      export function requireGateway() { return new URL(${JSON.stringify(`../../${gateway}`)}, import.meta.url).pathname; }
      export async function launchGateway(config, sourceHash) {
        if (sourceHash !== Bun.CryptoHasher.hash("sha256", await Bun.file(config.path).arrayBuffer(), "hex"))
          throw new Error("Native launch configuration changed");
        await Bun.write(${JSON.stringify(marker)}, "start");
        return { ...${report}, config: config.path, sourceHash };
      }
    `, 0o644],
    ["src/omp/managed-memory.ts", `
      export function memoryBlockReason() { return "unreachable"; }
      export async function inspectManagedMemory() {
        await Bun.write(${JSON.stringify(marker)}, "doctor");
        return { status: "enabled", ...${report} };
      }
    `, 0o644],
    ["src/messaging/discord-command-registration.ts", `
      export async function registerDiscordCommands(config, options) {
        await Bun.write(${JSON.stringify(marker)}, "register");
        return { ...${report}, apply: options.apply, guilds: config.discord.allowedGuildIds };
      }
    `, 0o644],
  ]);
  const next = fixture({ version: "10.0.0", cli: 'console.log("wrong release ran");' });
  mockFetch(async url => new Response(String(url) === officialUrl ? archive : next.archive));
  const staged = await stageRelease(state, target);
  await stageRelease(state, next.target);
  const root = join(state, "existing-managed-superkit");
  selectRelease(state, target, root);
  const startArgs = ["start", "main", "--config", "config.json"];
  const doctorArgs = ["doctor", "--config", "config.json"];
  const registerArgs = ["discord-commands", "--config", "config.json", "--apply"];
  const started = await runCli(state, startArgs);
  expect(started.code, started.stderr).toBe(0);
  expect(JSON.parse(started.stdout)).toMatchObject({ args: startArgs, root, config, handoffConsumed: true,
    sourceHash: Bun.CryptoHasher.hash("sha256", original, "hex") });
  const doctor = await runCli(state, doctorArgs);
  expect(doctor.code, doctor.stderr).toBe(0);
  expect(JSON.parse(doctor.stdout)).toMatchObject({ config, gatewayExecutable: join(staged, gateway),
    memory: { status: "enabled", args: doctorArgs, root, handoffConsumed: true } });
  const registered = await runCli(state, registerArgs);
  expect(registered.code, registered.stderr).toBe(0);
  expect(JSON.parse(registered.stdout)).toEqual({ args: registerArgs, root, handoffConsumed: true, apply: true, guilds: ["456"] });

  const future = JSON.stringify({ ...configValue, headCwd: undefined, futureWorkspace: configValue.headCwd });
  await writeFile(config, future);
  await expect(loadConfig(config)).rejects.toThrow("headCwd is required");
  const futureStart = await runCli(state, startArgs);
  expect(futureStart.code, futureStart.stderr).toBe(0);
  expect(JSON.parse(futureStart.stdout)).toMatchObject({ config, args: startArgs,
    sourceHash: Bun.CryptoHasher.hash("sha256", future, "hex") });
  await writeFile(config, original);

  const afterSnapshot = join(state, "after-snapshot.json");
  await writeFile(afterSnapshot, JSON.stringify({ ...configValue, stateDir: otherState, headCwd: otherState }));
  const snapshotDoctor = await runCli(state, doctorArgs, { TEST_REPLACE_AFTER_SNAPSHOT: afterSnapshot });
  expect(snapshotDoctor.code, snapshotDoctor.stderr).toBe(0);
  expect(JSON.parse(snapshotDoctor.stdout)).toMatchObject({ headCwd: state, config, memory: { status: "enabled", root } });
  await writeFile(config, original);
  await rm(marker);

  for (const [args, changed] of [
    [startArgs, JSON.stringify({ ...configValue, stateDir: otherState })],
    [doctorArgs, `${original}\n`],
    [registerArgs, JSON.stringify({ ...configValue, discord: { ...configValue.discord, allowedGuildIds: ["789"] } })],
  ] as const) {
    const replacement = join(state, "next-config.json");
    await writeFile(replacement, changed);
    const refused = await runCli(state, args, { TEST_REPLACE_CONFIG: replacement });
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("Configuration changed during the selected Superagent CLI handoff");
    expect(refused.stdout).toBe("");
    expect(await Bun.file(marker).exists()).toBe(false);
    await writeFile(config, original);
  }
  const superseded = await runCli(state, startArgs, { TEST_REPLACE_SELECTION: JSON.stringify({ target: next.target, ulwRoot: null }) });
  expect(superseded.code).toBe(1);
  expect(superseded.stderr).toContain("selected Superagent release changed during CLI handoff");
  expect(superseded.stdout).toBe("");
  expect(await Bun.file(marker).exists()).toBe(false);

  // Even a normal installed CLI that ruled out a newer release in A must not
  // launch its binary in B if the config changes after that selection.
  using db = new Database(join(state, "coordination.sqlite"));
  db.run("DELETE FROM metadata WHERE key='gateway:active-release'");
  selectRelease(otherState, next.target, root);
  await writeFile(afterSnapshot, JSON.stringify({ ...configValue, stateDir: otherState }));
  const installedEntry = join(staged, "src/cli.ts");
  const staleStart = await runCli(state, startArgs, { TEST_REPLACE_AFTER_SNAPSHOT: afterSnapshot }, installedEntry);
  expect(staleStart.code).toBe(1);
  expect(staleStart.stderr).toContain("Native launch configuration changed");
  expect(await Bun.file(marker).exists()).toBe(false);
  await writeFile(config, original);
  const normalStart = await runCli(state, startArgs, undefined, installedEntry);
  expect(normalStart.code, normalStart.stderr).toBe(0);
  expect(JSON.parse(normalStart.stdout)).toMatchObject({ config, sourceHash: Bun.CryptoHasher.hash("sha256", original, "hex") });

  selectRelease(state, target, root);
  const stamp = join(dirname(dirname(staged)), "release.json");
  await chmod(stamp, 0o600);
  await writeFile(stamp, "{}");
  const refused = await runCli(state, startArgs);
  expect(refused.code).toBe(1);
  expect(refused.stderr).toContain("matching provenance");
  expect(refused.stdout).toBe("");
});

test.each(["http://release-assets.githubusercontent.com/fixture", "https://release-assets.githubusercontent.com.evil.test/a",
  "https://release-assets.githubusercontent.com:444/a", "https://evil.test/a"])("refuses redirect outside allowed HTTPS assets: %s", async (url) => {
  const state = await privateState();
  const { target } = fixture();
  const fetchMock = mockFetch(async () => Response.redirect(url, 302));
  await expect(stageRelease(state, target)).rejects.toThrow("redirected outside");
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(await readdir(join(state, "releases"))).toEqual([]);
});

test("rejects the wrong digest before interpreting archive contents", async () => {
  const state = await privateState();
  const { target } = fixture();
  mockFetch(async () => new Response("not a tar archive"));
  await expect(stageRelease(state, target)).rejects.toThrow("SHA-256 mismatch");
  expect(await readdir(join(state, "releases"))).toEqual([]);
});

test("discards an archive whose advertised length exceeds the download bound", async () => {
  const state = await privateState();
  const { archive, target } = fixture();
  mockFetch(async () => new Response(archive, { headers: { "content-length": "100663297" } }));
  await expect(stageRelease(state, target)).rejects.toThrow("bounded archive");
  expect(await readdir(join(state, "releases"))).toEqual([]);
});

test.each([
  ["wrong version", { manifest: { version: "9.8.8" } }, "name or version mismatch"],
  ["wrong name", { manifest: { name: "other" } }, "name or version mismatch"],
  ["non-executable Gateway", { mode: 0o644 }, "EACCES"],
  ["non-registry dependency", { manifest: { dependencies: { example: "file:../other" } } }, "registry version specs"],
  ["an absent Bun engine", { manifest: { engines: undefined } }, "valid engines.bun version range"],
  ["malformed Bun engine syntax", { manifest: { engines: { bun: "garbage" } } }, "valid engines.bun version range"],
] as const)("refuses verified archive with %s", async (_case, options, error) => {
  const state = await privateState();
  const { target, archive } = fixture(options);
  mockFetch(async () => new Response(archive));
  await expect(stageRelease(state, target)).rejects.toThrow(error);
  expect(await readdir(join(state, "releases"))).toEqual([]);
});

test("native release extraction contains paths and materializes canonical archive content", async () => {
  const state = await privateState();
  const outside = join(state, "outside");
  await writeFile(outside, "untouched");
  const { target, archive } = fixture({ escapedPath: "../../../../outside", extraEntries: [
    tarEntry("docs/current", Buffer.from("first"), 0o644),
    tarEntry("docs/current", Buffer.from("native last entry"), 0o644),
    tarEntry("docs/copy", Buffer.alloc(0), 0o644, "2", "current"),
    tarEntry("PaxHeader/escape", Buffer.from(paxRecord("path=package/../../../../outside")), 0o644, "x"),
    tarEntry("docs/fallback", Buffer.from("outside"), 0o644),
    tarEntry("PaxHeader/paths", Buffer.from(paxRecord("path=package/docs/one") + paxRecord("path=package/docs/two")), 0o644, "x"),
    tarEntry("docs/fallback", Buffer.from("native PAX path"), 0o644),
  ] });
  mockFetch(async () => new Response(archive));
  const root = await stageRelease(state, target);
  expect(await readFile(outside, "utf8")).toBe("untouched");
  expect((await readdir(join(root, "docs"))).sort()).toEqual(["copy", "current", "two"]);
  for (const name of ["current", "copy"]) {
    expect(await readFile(join(root, "docs", name), "utf8")).toBe("native last entry");
    const entry = await lstat(join(root, "docs", name));
    expect(entry.isFile() && entry.nlink === 1 && (entry.mode & 0o777) === 0o400).toBe(true);
  }
  expect(await readFile(join(root, "docs/two"), "utf8")).toBe("native PAX path");
});

test.each([
  ["external link", [tarEntry("docs/link", Buffer.alloc(0), 0o644, "2", "../../../../outside")], "unresolved link"],
  ["missing link", [tarEntry("docs/link", Buffer.alloc(0), 0o644, "2", "missing")], "unresolved link"],
  ["malformed PAX", [tarEntry("PaxHeader/bad", Buffer.from("100 path=package/etc\n"), 0o644, "x")], "PAX"],
] as const)("native release extraction refuses %s without publishing or changing outside files", async (_case, entries, error) => {
  const state = await privateState();
  const outside = join(state, "outside");
  await writeFile(outside, "untouched");
  const { target, archive } = fixture({ extraEntries: [...entries] });
  mockFetch(async () => new Response(archive));
  await expect(stageRelease(state, target)).rejects.toThrow(error);
  expect(await readFile(outside, "utf8")).toBe("untouched");
  expect(await readdir(join(state, "releases"))).toEqual([]);
});

test("an incompatible Bun cannot publish a release or launch a previously staged one", async () => {
  const state = await privateState();
  const old = fixture({ manifest: { engines: { bun: ">=1.4.4 <2 || ^2.0.0" } } });
  const newer = fixture({ version: "10.0.0", manifest: { engines: { bun: ">=9999.0.0" } } });
  mockFetch(async url => new Response(String(url) === officialUrl ? old.archive : newer.archive));
  const published = await stageRelease(state, old.target);
  selectRelease(state, old.target, null);
  await expect(stageRelease(state, newer.target)).rejects.toThrow('Release requires Bun ">=9999.0.0"');
  expect(await readdir(join(state, "releases"))).toEqual([`${version}-${old.target.sha256}`]);
  {
    using db = new Database(join(state, "coordination.sqlite"), { readonly: true });
    expect(db.query("SELECT value FROM metadata WHERE key='gateway:active-release'").get())
      .toEqual({ value: JSON.stringify({ target: old.target, ulwRoot: null }) });
  }

  // Model a sealed payload published on a different Bun runtime. Its receipt
  // and active row are still valid, but this process must not execute its CLI.
  const manifest = join(published, "package.json");
  await chmod(manifest, 0o600);
  await writeFile(manifest, JSON.stringify({ name: "omp-superagent", version, engines: { bun: ">=9999.0.0" } }));
  await chmod(manifest, 0o400);
  await writeFile(join(state, "config.json"), JSON.stringify({ stateDir: ".", headCwd: ".", command: [process.execPath],
    maxHosts: 2, maxSubagents: 2, idleMs: 0,
    discord: { tokenEnv: "OMP_STAGE_TEST_TOKEN", ownerId: "123", allowedGuildIds: [], allowedChannelIds: [] } }));
  const refused = await runCli(state, ["start", "--config", "config.json"]);
  expect(refused.code).toBe(1);
  expect(refused.stderr).toContain('Release requires Bun ">=9999.0.0"');
  expect(refused.stdout).toBe("");
});

test("refuses an existing release with wrong provenance without replacing it", async () => {
  const state = await privateState();
  const { target } = fixture();
  const published = dirname(dirname(releaseRoot(state, target)));
  await mkdir(published, { recursive: true, mode: 0o700 });
  const stamp = join(published, "release.json");
  const contents = `${JSON.stringify({ ...target, sha256: "00".repeat(32) })}\n`;
  await writeFile(stamp, contents, { mode: 0o400 });
  await chmod(published, 0o500);
  const fetchMock = mockFetch(async () => { throw new Error("unexpected network"); });
  await expect(stageRelease(state, target)).rejects.toThrow("matching provenance");
  await expect(installedReleaseRoot(state, target)).rejects.toThrow("matching provenance");
  expect(fetchMock).not.toHaveBeenCalled();
  expect(await readFile(stamp, "utf8")).toBe(contents);
});
