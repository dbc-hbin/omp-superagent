import { expect, test } from "bun:test";
import { execFile, execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { promisify } from "node:util";
import { loadConfig } from "../src/config/config";
import { activeManagedSuperkit, MANAGED_SUPERKIT_FIXTURE_ROOT_ENV, validateManagedSuperkitPackage } from "../src/omp/managed-super";
import { nativeTestArgv, nativeTestSuperkitPackage } from "./fixtures/native-command";
import { nativeDisabledProviders } from "./fixtures/native-extension";
import { offlineMnemopi } from "./fixtures/native-memory";
import { within } from "./fixtures/native-subprocess";
import { verifyNativeWorkerMemory } from "./fixtures/native-worker-memory-proof";
import { memoryFixture } from "./fixtures/native-worker-memory-provider";

const nativeTest = process.env.OMP_SUPERAGENT_NATIVE_TEST === "1" ? test : test.skip;

nativeTest("direct SSH imports native memory notes once across cold reopen and a changed Git revision", async () => {
  const managedRoot = process.env[MANAGED_SUPERKIT_FIXTURE_ROOT_ENV];
  const managedSuperkitPath = activeManagedSuperkit(managedRoot === undefined ? {} : { root: managedRoot });
  const selected = nativeTestSuperkitPackage();
  if (selected) expect(managedSuperkitPath).toBe(validateManagedSuperkitPackage(selected));
  const root = await mkdtemp(join(await realpath("/tmp"), "owm-"));
  const target = join(root, "worker"), head = join(root, "head"), bin = join(root, "bin");
  const repo = resolve(import.meta.dir, ".."), cli = join(repo, "src/cli.ts");
  const ssh = Bun.which("ssh");
  const omp = nativeTestArgv()[0];
  if (!ssh || !omp) throw new Error("OpenSSH and standalone stock OMP are required");
  const path = [dirname(omp), dirname(process.execPath), "/usr/bin", "/bin", "/usr/sbin"].join(":");
  const env = (home: string) => ({ HOME: home, PATH: path, LC_ALL: "C", GIT_CONFIG_NOSYSTEM: "1",
    ...(managedRoot === undefined ? {} : { [MANAGED_SUPERKIT_FIXTURE_ROOT_ENV]: managedRoot }) });
  const run = ([file, ...args]: string[], home: string) => execFileSync(file, args,
    { env: env(home), cwd: home, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 40_000 });
  const git = (cwd: string, ...args: string[]) =>
    run(["git", "-C", cwd, "-c", "core.hooksPath=/dev/null", ...args], root);
  await Promise.all([target, head, bin].map(dir => mkdir(dir, { mode: 0o700 })));
  const workerRoot = join(target, "project"), headRoot = join(head, "project");
  for (const [cwd, tag] of [[workerRoot, "Worker revision"], [headRoot, "HEAD revision"]] as const) {
    await mkdir(join(cwd, "docs"), { mode: 0o700, recursive: true });
    git(cwd, "init", "-q");
    git(cwd, "remote", "add", "origin", "https://example.invalid/worker/project-facts.git");
    await writeFile(join(cwd, "docs", "notes.txt"), tag + "\n");
    git(cwd, "add", "docs/notes.txt");
    git(cwd, "-c", "user.name=Memory fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", tag);
  }
  expect(git(workerRoot, "rev-parse", "HEAD")).not.toBe(git(headRoot, "rev-parse", "HEAD"));
  const agent = join(target, ".omp", "agent");
  await Promise.all([mkdir(agent, { recursive: true, mode: 0o700 }),
    mkdir(join(target, memoryFixture.directory), { mode: 0o700 })]);
  await writeFile(join(agent, "config.yml"), JSON.stringify({ ...offlineMnemopi,
    mnemopi: { ...offlineMnemopi.mnemopi, scoping: "per-project" },
    extensions: [join(repo, "test/fixtures/native-extension.ts")],
    autolearn: { enabled: true, autoContinue: false }, models: { offline: true },
    disabledProviders: nativeDisabledProviders,
    modelRoles: { default: `${memoryFixture.model.provider}/${memoryFixture.model.id}` } }), { mode: 0o600 });

  const hostKey = join(root, "hostkey"), clientKey = join(root, "client");
  for (const key of [hostKey, clientKey]) run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", key], head);
  await mkdir(join(target, ".ssh"), { mode: 0o700 });
  await writeFile(join(target, ".ssh", "authorized_keys"), await readFile(`${clientKey}.pub`), { mode: 0o600 });
  const reservation = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = reservation.port;
  reservation.stop(true);
  const known = join(root, "known_hosts");
  await writeFile(known, `[127.0.0.1]:${port} ${await readFile(`${hostKey}.pub`, "utf8")}`, { mode: 0o600 });
  const serverConfig = join(root, "sshd_config");
  await writeFile(serverConfig, [
    `Port ${port}`, "ListenAddress 127.0.0.1", `HostKey ${hostKey}`, `PidFile ${root}/pid`,
    `AuthorizedKeysFile ${target}/.ssh/authorized_keys`, "StrictModes no", "UsePAM no",
    "KbdInteractiveAuthentication no", "PasswordAuthentication no", "AuthenticationMethods publickey",
    `AllowUsers ${userInfo().username}`, "DisableForwarding yes", "PermitTTY no",
    `SetEnv "HOME=${target}" "PATH=${path}"${managedRoot === undefined ? "" : ` "${MANAGED_SUPERKIT_FIXTURE_ROOT_ENV}=${managedRoot}"`}`,
  ].join("\n") + "\n");
  const clientConfig = join(root, "ssh_config");
  await writeFile(clientConfig, [
    "Host memory-fixture", "  HostName 127.0.0.1", `  Port ${port}`, `  User ${userInfo().username}`,
    `  IdentityFile ${clientKey}`, "  IdentitiesOnly yes", "  IdentityAgent none",
    "  NoHostAuthenticationForLocalhost yes",
    `  UserKnownHostsFile ${known}`, "  GlobalKnownHostsFile /dev/null", "  UpdateHostKeys no",
  ].join("\n") + "\n", { mode: 0o600 });
  await writeFile(join(bin, "ssh"), `#!/bin/sh\nexec "${ssh}" -F "${clientConfig}" "$@"\n`, { mode: 0o700 });
  const server = Bun.spawn([Bun.which("sshd") ?? "/usr/sbin/sshd", "-D", "-e", "-f", serverConfig],
    { env: { HOME: target, PATH: path }, stdin: "ignore", stdout: "ignore", stderr: "pipe" });
  const logs = createInterface({ input: Readable.fromWeb(server.stderr) });
  const ready = Promise.withResolvers<void>();
  logs.on("line", line => { if (line.includes("Server listening on 127.0.0.1")) ready.resolve(); });
  void server.exited.then(code => ready.reject(new Error(`Fixture sshd exited: ${code}`)));
  const configPath = join(head, "config.local.json");
  await writeFile(configPath, JSON.stringify({ stateDir: head, headCwd: join(headRoot, "docs"), command: [omp],
    maxHosts: 2, maxSubagents: 2, idleMs: 3_600_000, remoteMemorySync: true,
    discord: { tokenEnv: "UNUSED_SSH_TEST_TOKEN", ownerId: "1", allowedGuildIds: ["3"], allowedChannelIds: ["4"] } }), { mode: 0o600 });
  const oldPath = process.env.PATH;
  let succeeded = false;
  try {
    await within(ready.promise, 25_000, "loopback sshd");
    process.env.PATH = `${bin}:${path}`;
    await verifyNativeWorkerMemory(await loadConfig(configPath), {
      workerHome: target, workerCwd: join(workerRoot, "docs"),
      async enrollWorker() {
        // Keep the Gateway's cancellation watcher responsive during SSH enrollment.
        const worker = async (home: string, args: string[], search = path) => {
          const { stdout } = await promisify(execFile)(process.execPath, ["--no-env-file", cli, "worker", ...args],
            { env: { ...env(home), PATH: search }, cwd: home, encoding: "utf8", timeout: 40_000 });
          return JSON.parse(stdout);
        };
        expect(await worker(target, ["init", "--direct", "--allow-paths", "--capacity", "2", "--native-profile"]))
          .toMatchObject({ status: "initialized", nativeProfile: true });
        const verified = await worker(head, ["add", "memory-fixture", "--direct", "--remote-command",
          `${process.execPath} --no-env-file ${cli}`, "--config", configPath], `${bin}:${path}`);
        expect(verified).toMatchObject({ status: "verified", description: { transport: "direct" } });
        return verified.description.workerId;
      },
      managedSuperkitPath, directory: "~/project/docs",
      betweenGenerations: () => { git(workerRoot, "-c", "user.name=Memory fixture", "-c", "user.email=fixture@example.invalid",
        "commit", "--allow-empty", "-qm", "Another revision before reopen"); },
    });
    succeeded = true;
  } finally {
    if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath;
    server.kill(); await server.exited;
    logs.close();
    if (succeeded) await rm(root, { recursive: true });
    else console.error(`Private native memory fixture retained: ${root}`);
  }
}, 120_000);
