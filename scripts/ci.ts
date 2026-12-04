#!/usr/bin/env bun
import { mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { activeManagedUlw, MANAGED_ULW_FIXTURE_ROOT_ENV, validateManagedUlwPackage } from "../src/omp/managed-super";
import { nativeTestCommand, nativeTestUlwPackage } from "../test/fixtures/native-command";

const root = resolve(import.meta.dir, "..");
const selectedPackage = nativeTestUlwPackage();
const selectedRoot = process.env[MANAGED_ULW_FIXTURE_ROOT_ENV];
const install = selectedRoot === undefined ? {} : { root: selectedRoot };
const ulw = selectedPackage === undefined ? activeManagedUlw(install) : validateManagedUlwPackage(selectedPackage);
if (selectedPackage !== undefined && process.env.OMP_SUPERAGENT_WORKER_SSH_TEST === "1" && activeManagedUlw(install) !== ulw)
  throw new Error("SSH worker proof and native OMP tests must use the same active Superkit installation");

const explicitCache = process.env.OMP_TEST_NATIVES_DIR;
await using temporaryCache = explicitCache ? undefined : await mkdtempDisposable(join(tmpdir(), "omp-sa-natives-"));
const nativesDir = explicitCache || temporaryCache!.path;
const command = await nativeTestCommand({ ...process.env, OMP_TEST_NATIVES_DIR: nativesDir });
const env = {
  ...process.env,
  CI: "true",
  PATH: [dirname(process.execPath), process.env.PATH].filter(Boolean).join(delimiter),
  OMP_SUPERAGENT_NATIVE_TEST: "1",
  OMP_SUPERAGENT_SETUP_PTY_TEST: "1",
  OMP_SUPERAGENT_GATEWAY_DIFFERENTIAL: "1",
  OMP_TEST_COMMAND: JSON.stringify(command),
  OMP_TEST_NATIVES_DIR: nativesDir,
  OMP_TEST_ULW_PACKAGE: ulw,
};
console.log(`CI: Bun ${Bun.version}; ULW ${ulw}`);
const bun = [process.execPath, "--no-env-file"];
const commands = [
  [...bun, "run", "check"],
  ["cargo", "test", "--locked", "--manifest-path", "host-owner/Cargo.toml"],
  // Cargo's default test targets build the Gateway examples used by the Bun fixtures.
  ["cargo", "test", "--locked", "--manifest-path", "gateway/Cargo.toml"],
  [...bun, "run", "test:suite"],
];
for (const command of commands) {
  const child = Bun.spawn(command, {
    cwd: root,
    env,
    stdin: "ignore", stdout: "inherit", stderr: "inherit",
  });
  const code = await child.exited;
  if (code !== 0) { process.exitCode = code; break; }
}
