import { expect, test } from "bun:test";
import { YAML, type Subprocess } from "bun";
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { parseEnv } from "node:util";
import { nativeTestCommand } from "./fixtures/native-command";
import { setupNativePaths } from "./fixtures/setup-paths";

// Opt in because this exercises the installed real native CLI, Python, and Unix PTYs.
const ptyTest = process.env.OMP_SUPERAGENT_SETUP_PTY_TEST === "1" ? test : test.skip;
const repo = path.resolve(import.meta.dir, "..");
const relay = path.join(import.meta.dir, "fixtures/setup-pty.py");
const wrapper = path.join(repo, "scripts/setup.sh");
const cli = path.join(repo, "src/cli.ts");
const defaultNames = ["DISCORD_BOT_TOKEN", "TELEGRAM_BOT_TOKEN", "SLACK_BOT_TOKEN", "SLACK_APP_TOKEN"];
const customName = "SETUP_PTY_SLACK_BOT_TOKEN";
const unrelatedName = "SETUP_PTY_UNRELATED";
const trackedNames = [...defaultNames, customName, unrelatedName];
const mnemopiSavePrompt = "Write configuration/credentials and enable native Mnemopi memory? [y/N]: ";
const judgeRecommendation = "Recommended: configure a native judge model for OMP's judge role";
const judgeUnknown = "native OMP judge configuration could not be verified";
// Runner preflight is shared; every setup/doctor invocation still probes the real CLI itself.
let nativeCommandPreflight: Promise<string[]> | undefined;

// These are external-process failure deadlines; fake timers cannot drive a PTY.
// Successful interactions await real relay/prompt events, never a settling sleep.
async function within<T>(promise: Promise<T>, message: string): Promise<T> {
  const deadline = Promise.withResolvers<never>();
  const timer = setTimeout(() => deadline.reject(new Error(message)), 25_000);
  try { return await Promise.race([promise, deadline.promise]); }
  finally { clearTimeout(timer); }
}

interface RelayEvent {
  type: "output" | "reply" | "error" | "exit";
  id?: number;
  data?: string;
  message?: string;
  echo?: boolean | null;
  argv?: string[];
  pid?: number;
  readerPids?: number[];
  remaining?: number[];
  code?: number;
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T | PromiseLike<T>): void;
  reject(reason?: unknown): void;
}

class Terminal {
  readonly child: Subprocess<"pipe", "pipe", "pipe">;
  readonly stderr: Promise<string>;
  private readonly pump: Promise<void>;
  private readonly done = Promise.withResolvers<RelayEvent>();
  private readonly requests = new Map<number, Deferred<RelayEvent>>();
  private readonly prompts = new Set<{ text: string; resolve: () => void; reject: (error: Error) => void }>();
  private raw = "";
  private cursor = 0;
  private serial = 0;
  private ended = false;
  private exitCode?: number;

  constructor(command: string[], cwd: string, env: Record<string, string>, tty = true) {
    const child = Bun.spawn(["python3", "-u", relay, JSON.stringify({ command, tty })], {
      cwd, env, stdin: "pipe", stdout: "pipe", stderr: "pipe",
    });
    this.child = child;
    const stderr = new Response(child.stderr).text();
    this.stderr = stderr;
    void this.done.promise.catch(() => {});
    this.pump = (async () => {
      let pending = "";
      const decoder = new TextDecoder();
      for await (const bytes of child.stdout) {
        pending += decoder.decode(bytes, { stream: true });
        let newline: number;
        while ((newline = pending.indexOf("\n")) >= 0) {
          const event = JSON.parse(pending.slice(0, newline)) as RelayEvent;
          pending = pending.slice(newline + 1);
          if (event.type === "output") {
            this.raw += Buffer.from(event.data!, "base64").toString("utf8");
            for (const waiter of this.prompts) {
              const index = this.raw.indexOf(waiter.text, this.cursor);
              if (index < 0) continue;
              this.cursor = index + waiter.text.length;
              this.prompts.delete(waiter);
              waiter.resolve();
            }
          } else if (event.type === "exit") {
            this.ended = true;
            this.exitCode = event.code;
            this.done.resolve(event);
          } else {
            const request = this.requests.get(event.id!);
            this.requests.delete(event.id!);
            if (event.type === "error") request?.reject(new Error(event.message));
            else request?.resolve(event);
          }
        }
      }
      if (!this.ended) {
        const [code, relayError] = await Promise.all([child.exited, stderr]);
        throw new Error(`PTY relay exited (${code}) without an exit event${relayError ? `:\n${relayError.trim()}` : ""}`);
      }
    })().catch(error => {
      this.done.reject(error);
      for (const waiter of this.prompts) waiter.reject(error);
      for (const request of this.requests.values()) request.reject(error);
      this.prompts.clear();
      this.requests.clear();
      throw error;
    }).finally(() => {
      this.ended = true;
      const error = this.earlyExit("Setup exited before the expected terminal event");
      for (const waiter of this.prompts) waiter.reject(error);
      for (const request of this.requests.values()) request.reject(error);
      this.prompts.clear();
      this.requests.clear();
    });
    void this.pump.catch(() => {});
  }

  transcript(): string { return this.raw; }

  private earlyExit(message: string): Error {
    return new Error(`${message} (exit ${this.exitCode ?? "unknown"}):\n${this.raw}`);
  }

  async prompt(text: string): Promise<void> {
    const index = this.raw.indexOf(text, this.cursor);
    if (index >= 0) { this.cursor = index + text.length; return; }
    if (this.ended) throw this.earlyExit(`Setup exited before prompt: ${text}`);
    const pending = Promise.withResolvers<void>();
    const waiter = { text, resolve: () => pending.resolve(), reject: pending.reject };
    this.prompts.add(waiter);
    try { await within(pending.promise, `Setup did not render prompt: ${text}`); }
    finally { this.prompts.delete(waiter); }
  }

  private async request(value: Record<string, unknown>): Promise<RelayEvent> {
    const id = ++this.serial;
    const pending = Promise.withResolvers<RelayEvent>();
    this.requests.set(id, pending);
    this.child.stdin.write(`${JSON.stringify({ ...value, id })}\n`);
    await this.child.stdin.flush();
    try { return await within(pending.promise, "PTY request exceeded its deadline"); }
    finally { this.requests.delete(id); }
  }

  async input(value: string, secret = false): Promise<RelayEvent> {
    return this.request({ type: "write", data: Buffer.from(value).toString("base64"), secret });
  }

  async answer(prompt: string, value: string): Promise<void> {
    await this.prompt(prompt);
    await this.input(`${value}\n`);
  }

  async secret(name: string, value: string, configured: boolean): Promise<void> {
    await this.prompt(`${name} (${configured ? "configured; Enter keeps existing" : "not configured; required"}): `);
    const observed = await this.input(`${value}\n`, true);
    expect(observed.echo).toBe(false);
    expect(observed.argv!.length).toBeGreaterThan(0);
    if (value) expect(observed.argv!.join("\n")).not.toContain(value);
  }

  async finished(success: boolean, tty = true): Promise<void> {
    const event = await within(this.done.promise, "Setup did not exit");
    await within(Promise.all([this.child.exited, this.pump]), "PTY relay did not close");
    expect(await this.stderr).toBe("");
    if (success) expect(event.code).toBe(0);
    else expect(event.code).not.toBe(0);
    expect(event.echo).toBe(tty ? true : null);
    expect(event.remaining).toEqual([]);
  }

  async close(): Promise<void> {
    if (this.child.exitCode === null) this.child.kill("SIGTERM");
    try { await within(this.child.exited, "PTY relay did not terminate"); }
    finally { await this.pump.catch(() => {}); }
  }
}

interface Audit {
  phase: "launch" | "doctor" | "probe" | "profile";
  argv: string[];
  hashes: Record<string, string | null>;
  platform?: string;
  method?: string;
  credentialHash?: string;
  imageHash?: string;
}

interface Fixture {
  root: string;
  config: string;
  state: string;
  env: Record<string, string>;
  ambientEnv?: string;
  nativeConfig: string;
  nativeFallbackConfig: string;
  nativeDb: string;
  nativeProjectConfig: string;
  nativeMemories: string;
  nativeOriginal: string;
  nativeDbOriginal?: string;
  nativeCommand: string[];
  terminal(command?: string[], tty?: boolean): Terminal;
  audit(): Promise<Audit[]>;
  nativeSetupImports(): Promise<number>;
  inert(rejectedStart?: boolean, memorySaved?: boolean): Promise<void>;
  cleanup(): Promise<void>;
}

async function exists(target: string): Promise<boolean> {
  try { await fs.lstat(target); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function fixture(native: Record<string, unknown> | null = { memory: { backend: "off" },
  mnemopi: { bank: "pty-preserve-bank", autoRetain: false }, modelRoles: { judge: "vendor/keep-judge" } }): Promise<Fixture> {
  // macOS os.tmpdir() can exceed the real native Unix-socket path allowance.
  const root = await fs.realpath(await fs.mkdtemp("/tmp/osp-"));
  const config = path.join(root, "named-config.json");
  const state = path.join(root, "explicit-state");
  const audit = path.join(root, "process-audit.jsonl");
  const importAudit = path.join(root, "native-import-audit.jsonl");
  const violation = path.join(root, "forbidden-transport");
  const guard = path.join(root, "network-guard.js");
  await fs.mkdir(path.join(root, "home"));
  await fs.mkdir(path.join(root, "tmp"));
  // This preload observes the real CLI, not an alternate setup/doctor implementation.
  // Network and service activation remain forbidden during setup.
  await fs.writeFile(guard, `
import { appendFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import net from "node:net";
import tls from "node:tls";
import dgram from "node:dgram";
const names = JSON.parse(process.env.SETUP_PTY_NAMES);
function record(phase, argv = process.argv, env = process.env) {
  appendFileSync(process.env.SETUP_PTY_AUDIT, JSON.stringify({ phase, argv,
    hashes: Object.fromEntries(names.map(name => [name, env[name] === undefined ? null :
      createHash("sha256").update(env[name]).digest("hex")])) }) + "\\n");
}
function deny(operation) {
  return function () {
    writeFileSync(process.env.SETUP_PTY_VIOLATION, operation);
    throw new Error("Setup/doctor attempted forbidden transport: " + operation);
  };
}
net.Socket.prototype.connect = deny("net.connect");
net.Server.prototype.listen = deny("net.listen");
tls.connect = deny("tls.connect");
for (const name of ["bind", "connect", "send"]) dgram.Socket.prototype[name] = deny("dgram." + name);
for (const name of ["connect", "listen", "serve"]) Bun[name] = deny("Bun." + name);
globalThis.fetch = deny("fetch");
globalThis.WebSocket = class { constructor() { deny("WebSocket")(); } };
record("launch");
// Native settings imports eagerly load OMP's own dotenv, unlike setup itself.
// Observe that real side effect rather than mocking the inspector or its wiring.
process.on("exit", () => {
  if (process.env.SETUP_PTY_NATIVE_ENV_MARKER === "native-imported")
    appendFileSync(process.env.SETUP_PTY_IMPORT_AUDIT, JSON.stringify(process.argv) + "\\n");
});
const originalSpawn = Bun.spawn;
Bun.spawn = function (...args) {
  const command = Array.isArray(args[0]) ? args[0] : args[0]?.cmd;
  if (command?.[0] === ${JSON.stringify(path.join(repo, "gateway", "bin", `omp-gateway-${process.platform}-${process.arch}`))}) {
    return deny("unexpected-native-gateway-command")();
  }
  const child = originalSpawn.apply(Bun, args);
  if (process.argv.includes("doctor") && command) {
    record("doctor");
    const options = Array.isArray(args[0]) ? args[1] : args[0];
    record("probe", command, options?.env ?? process.env);
  }
  return child;
};
`);
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: path.join(root, "home"),
    TMPDIR: path.join(root, "tmp"), TERM: "dumb", LANG: "en_US.UTF-8", NO_COLOR: "1",
    PI_CODING_AGENT_DIR: path.join(root, "agent"),
    XDG_CONFIG_HOME: path.join(root, "xdg-config"), XDG_CACHE_HOME: path.join(root, "xdg-cache"),
    BUN_OPTIONS: `--preload=${guard}`, SETUP_PTY_AUDIT: audit,
    SETUP_PTY_IMPORT_AUDIT: importAudit,
    SETUP_PTY_VIOLATION: violation, SETUP_PTY_NAMES: JSON.stringify(trackedNames),
    ...(process.env.OMP_TEST_NATIVES_DIR ? { PI_NATIVES_DIR: process.env.OMP_TEST_NATIVES_DIR } : {}),
  };
  const selectedCommand = await (nativeCommandPreflight ??= nativeTestCommand());
  const selectedExecutable = Bun.which(selectedCommand[0]!, { PATH: env.PATH });
  if (!selectedExecutable) throw new Error("Selected native test executable is unavailable to the PTY fixture");
  const nativeCommand = [await fs.realpath(selectedExecutable), ...selectedCommand.slice(1)];
  // Fresh setup discovers a standalone CLI through PATH, not test-only argv.
  // A private alias also supports explicit installations not named "omp".
  const nativeBin = path.join(root, "native-bin");
  await fs.mkdir(nativeBin);
  await fs.symlink(nativeCommand[0]!, path.join(nativeBin, "omp"));
  env.PATH = [nativeBin, env.PATH].join(path.delimiter);
  const nativePaths = await setupNativePaths(root, env);
  const nativeOriginal = native === null ? "" : `\n${JSON.stringify(native, null, "\t")}\n\n`;
  await fs.mkdir(path.dirname(nativePaths.nativeConfig), { recursive: true });
  if (native !== null) await fs.writeFile(nativePaths.nativeConfig, nativeOriginal, { mode: 0o600 });
  const nativeEnv = path.join(root, "home", ".env");
  const nativeEnvBytes = "SETUP_PTY_NATIVE_ENV_MARKER=native-imported\n";
  await fs.writeFile(nativeEnv, nativeEnvBytes, { mode: 0o600 });
  const nativeAuth = path.join(path.dirname(nativePaths.nativeConfig), "auth.json");
  const nativeAuthBytes = '{"private":"pty-native-auth-must-stay-private"}\n';
  await fs.writeFile(nativeAuth, nativeAuthBytes, { mode: 0o600 });
  const nativeModels = path.join(path.dirname(nativePaths.nativeConfig), "models.yml");
  const nativeModelsBytes = "providers: {}\n# native model metadata must stay untouched\n";
  await fs.writeFile(nativeModels, nativeModelsBytes, { mode: 0o600 });
  const sessions: Terminal[] = [];
  const context: Fixture = {
    root, config, state, env, nativeCommand, ...nativePaths, nativeOriginal,
    terminal(command = ["bash", "-x", wrapper, "--config", config], tty = true) {
      const session = new Terminal(command, root, env, tty);
      sessions.push(session);
      return session;
    },
    async audit(): Promise<Audit[]> {
      const text = await fs.readFile(audit, "utf8");
      return text.trim().split("\n").map(line => JSON.parse(line));
    },
    async nativeSetupImports(): Promise<number> {
      if (!await exists(importAudit)) return 0;
      return (await fs.readFile(importAudit, "utf8")).trim().split("\n")
        .filter(line => (JSON.parse(line) as string[]).includes("setup")).length;
    },
    async inert(rejectedStart = false, memorySaved = false) {
      expect(await Bun.file(violation).exists()).toBe(false);
      expect(await exists(state)).toBe(false);
      if (!memorySaved) {
        if (native === null) expect(await exists(context.nativeConfig)).toBe(false);
        else expect(await fs.readFile(context.nativeConfig, "utf8")).toBe(nativeOriginal);
      }
      if (!memorySaved) {
        if (context.nativeDbOriginal === undefined) expect(await exists(context.nativeDb)).toBe(false);
        else expect(await fs.readFile(context.nativeDb, "utf8")).toBe(context.nativeDbOriginal);
      }
      expect(await fs.readFile(nativeEnv, "utf8")).toBe(nativeEnvBytes);
      expect(await fs.readFile(nativeAuth, "utf8")).toBe(nativeAuthBytes);
      expect(await fs.readFile(nativeModels, "utf8")).toBe(nativeModelsBytes);
      expect((await fs.stat(nativeAuth)).mode & 0o777).toBe(0o600);
      expect((await fs.stat(nativeModels)).mode & 0o777).toBe(0o600);
      expect(await exists(context.nativeMemories)).toBe(false);
      if (context.ambientEnv === undefined) expect(await exists(path.join(root, ".env"))).toBe(false);
      else expect(await fs.readFile(path.join(root, ".env"), "utf8")).toBe(context.ambientEnv);
      expect(await Bun.file(path.join(root, "config.local.json")).exists()).toBe(false);
      expect((await fs.readdir(root)).some(name => name.startsWith(".setup-"))).toBe(false);
      async function noSockets(directory: string): Promise<void> {
        // Recurse only through real directories: Bun's recursive readdir can follow symlinks.
        for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
          const target = path.join(directory, entry.name);
          expect(entry.isSocket(), target).toBe(false);
          if (entry.isDirectory()) await noSockets(target);
        }
      }
      await noSockets(root);
      for (const row of await context.audit()) {
        if (rejectedStart) {
          expect(row.phase).toBe("launch");
          expect(row.argv.slice(1)).toEqual([cli, "start", "--config", config]);
        } else {
          expect(row.argv).not.toContain("start");
        }
        expect(row.argv.some(arg => /(?:^|\/)gateway(?:-daemon)?\.[cm]?[jt]s$/.test(arg))).toBe(false);
      }
    },
    async cleanup() {
      try { for (const session of sessions) await session.close(); }
      finally { await fs.rm(root, { recursive: true, force: true }); }
    },
  };
  return context;
}

const hash = (value: string) => createHash("sha256").update(value).digest("hex");

async function doctor(context: Fixture, explicit: Record<string, string> = {}, expectedExit = 0) {
  const env = { ...context.env, ...explicit };
  const auditStart = (await context.audit()).length;
  const child = Bun.spawn([process.execPath, "--no-env-file", cli, "doctor", "--config", context.config], {
    cwd: context.root, env, stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  try {
    const [stdout, stderr, code] = await within(Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ]), "Explicit real doctor command did not exit");
    expect(stderr).toBe("");
    expect(code).toBe(expectedExit);
    const result = JSON.parse(stdout);
    expect(result.config).toBe(context.config);
    expect(result.messengersActivated).toBe(false);
    expect(Object.values(result.credentials).every(value => value === true)).toBe(true);
    const audit = (await context.audit()).slice(auditStart);
    const launch = audit.filter(row => row.phase === "launch" && row.argv.includes("doctor")).at(-1)!;
    expect(launch).toBeDefined();
    for (const name of trackedNames) {
      expect(launch.hashes[name]).toBe(env[name] === undefined ? null : hash(env[name]));
    }
    const observed = audit.filter(row => row.phase === "doctor").at(-1)!;
    expect(observed).toBeDefined();
    // The compiled CLI need not execute Bun preloads. Audit the actual child
    // environment and permit only metadata commands on the selected executable.
    const probes = audit.filter(row => row.phase === "probe" &&
      (row.argv[0] === context.nativeCommand[0] || row.argv[0] === path.join(context.root, "native-bin", "omp")));
    expect(probes.map(row => row.argv.slice(1))).toEqual([["--version"], ["--help"], ["ps", "--help"]]);
    for (const { argv: [executable] } of probes) expect(executable && await fs.realpath(executable)).toBe(context.nativeCommand[0]);
    for (const probe of probes) {
      for (const name of Object.keys(result.credentials)) expect(probe.hashes[name]).toBeNull();
    }
    const memoryChecks = audit.filter(row => row.phase === "probe" && row.argv.some(arg => arg.endsWith("/managed-memory-helper.ts")));
    expect(memoryChecks).toHaveLength(1);
    for (const name of Object.keys(result.credentials)) expect(memoryChecks[0]!.hashes[name]).toBeNull();
    return { stdout, result, observed };
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL");
    await child.exited;
  }
}

async function existingConfig(context: Fixture, nativeArgs: readonly string[] = []) {
  const value = {
    command: [...context.nativeCommand, ...nativeArgs], stateDir: context.state, headCwd: context.root,
    maxHosts: 4, maxSubagents: 8, idleMs: 300000,
    slack: { botTokenEnv: customName, appTokenEnv: unrelatedName, ownerId: "UOWNER123", teamId: "TTEAM123", allowedChannelIds: ["CCHANNEL123"] },
  };
  // Noncanonical formatting is intentional: the wizard must not rewrite valid JSON.
  const config = `\n${JSON.stringify(value, null, "\t")}\n\n`;
  const env = `${customName}=pty-original-telegram\n${unrelatedName}=pty-unrelated-must-not-load\n`;
  await fs.writeFile(context.config, config);
  await fs.writeFile(`${context.config}.env`, env, { mode: 0o600 });
  return { config, env };
}


ptyTest("real setup saves private credentials and SDK memory settings without starting a service", async () => {
  const context = await fixture();
  const marker = path.join(context.root, "must-not-execute");
  const secrets = { SLACK_BOT_TOKEN: "pty-slack-'single'-\"double\"-$HOME",
    SLACK_APP_TOKEN: `pty-slack-app-\\backslash-$(touch ${marker})=;#literal` };
  try {
    const terminal = context.terminal();
    await terminal.answer("Messengers (comma-separated discord,telegram,slack): ", "slack");
    await terminal.answer("slack owner user ID (required): ", "UOWNER123");
    await terminal.answer("Slack workspace/team ID (required): ", "TTEAM123");
    await terminal.answer("Slack allowed channel IDs (", "CCHANNEL123");
    await terminal.answer("Head workspace absolute directory [", context.root);
    await terminal.answer(`Use head workspace ${context.root}? [y/N]: `, "y");
    await terminal.answer("State directory (absolute path, required): ", context.state);
    for (const prompt of ["maxHosts [", "maxSubagents [", "idleMs ["]) await terminal.answer(prompt, "");
    for (const [name, value] of Object.entries(secrets)) await terminal.secret(name, value, false);
    await terminal.prompt(mnemopiSavePrompt);
    expect(terminal.transcript()).toContain(`selected OMP profile: ${path.dirname(context.nativeConfig)}`);
    expect(await exists(context.config)).toBe(false);
    expect(await fs.readFile(context.nativeConfig, "utf8")).toBe(context.nativeOriginal);
    await terminal.input("y\n");
    await terminal.finished(true);
    const configBytes = await fs.readFile(context.config, "utf8");
    expect(JSON.parse(configBytes)).toMatchObject({ headCwd: context.root, stateDir: context.state,
      slack: { botTokenEnv: "SLACK_BOT_TOKEN", appTokenEnv: "SLACK_APP_TOKEN", ownerId: "UOWNER123", teamId: "TTEAM123" } });
    expect(YAML.parse(await fs.readFile(context.nativeConfig, "utf8"))).toEqual({
      ...(YAML.parse(context.nativeOriginal) as Record<string, unknown>), memory: { backend: "mnemopi" },
    });
    const credentialBytes = await fs.readFile(`${context.config}.env`, "utf8");
    expect(parseEnv(credentialBytes)).toEqual(secrets);
    expect((await fs.stat(`${context.config}.env`)).mode & 0o777).toBe(0o600);
    const nativeDb = await fs.readFile(context.nativeDb);
    const proof = await doctor(context);
    expect(proof.result.memory).toMatchObject({ status: "enabled", source: "global", backend: "mnemopi" });
    expect(proof.result.platforms).toEqual(["slack"]);
    expect(await fs.readFile(context.config, "utf8")).toBe(configBytes);
    expect(await fs.readFile(`${context.config}.env`, "utf8")).toBe(credentialBytes);
    expect(await fs.readFile(context.nativeDb)).toEqual(nativeDb);
    for (const secret of Object.values(secrets)) {
      expect(terminal.transcript()).not.toContain(secret);
      expect(proof.stdout).not.toContain(secret);
    }
    expect(await exists(marker)).toBe(false);
    await context.inert(false, true);
  } finally { await context.cleanup(); }
}, 90_000);

ptyTest("existing setup saves only the explicitly consented native profile's backend", async () => {
  const context = await fixture({});
  try {
    const profile = path.join(context.env.HOME!, ".omp/profiles/setup-memory/agent");
    const profileConfig = path.join(profile, "config.yml");
    await fs.mkdir(profile, { recursive: true });
    await fs.writeFile(profileConfig, '{"memory":{"backend":"off"},"mnemopi":{"bank":"preserve-bank"}}\n');
    const original = await existingConfig(context, ["--profile=setup-memory"]);
    const terminal = context.terminal();
    await terminal.secret(customName, "pty-refreshed-without-judge-inspection", true);
    await terminal.secret(unrelatedName, "", true);
    await terminal.answer("Replace existing credential values? [y/N]: ", "yes");
    await terminal.prompt(mnemopiSavePrompt);
    expect(terminal.transcript()).toContain(`selected OMP profile: ${profile}`);
    expect(YAML.parse(await fs.readFile(profileConfig, "utf8"))).toEqual({
      memory: { backend: "off" }, mnemopi: { bank: "preserve-bank" },
    });
    await terminal.input("yes\n");
    await terminal.finished(true);
    expect(terminal.transcript()).toContain("Saved configuration:");
    expect(terminal.transcript()).not.toContain(judgeRecommendation);
    expect(terminal.transcript()).not.toContain(judgeUnknown);
    expect(terminal.transcript()).not.toContain("pty-refreshed-without-judge-inspection");
    expect(await context.nativeSetupImports()).toBe(0);
    expect(YAML.parse(await fs.readFile(profileConfig, "utf8"))).toEqual({
      memory: { backend: "mnemopi" }, mnemopi: { bank: "preserve-bank" },
    });
    expect(await exists(path.join(profile, "agent.db"))).toBe(true);
    expect(await fs.readFile(context.config, "utf8")).toBe(original.config);
    expect(parseEnv(await fs.readFile(`${context.config}.env`, "utf8"))).toEqual({
      [customName]: "pty-refreshed-without-judge-inspection", [unrelatedName]: "pty-unrelated-must-not-load",
    });
    await context.inert();
  } finally { await context.cleanup(); }
}, 90_000);
