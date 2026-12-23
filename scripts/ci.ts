#!/usr/bin/env bun
import { mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { activeManagedSuperkit, MANAGED_SUPERKIT_FIXTURE_ROOT_ENV, validateManagedSuperkitPackage } from "../src/omp/managed-super";
import { nativeTestCommand, nativeTestSuperkitPackage } from "../test/fixtures/native-command";

const root = resolve(import.meta.dir, "..");
const selectedPackage = nativeTestSuperkitPackage();
const selectedRoot = process.env[MANAGED_SUPERKIT_FIXTURE_ROOT_ENV];
const install = selectedRoot === undefined ? {} : { root: selectedRoot };
const superkit = selectedPackage === undefined ? activeManagedSuperkit(install) : validateManagedSuperkitPackage(selectedPackage);
if (selectedPackage !== undefined && activeManagedSuperkit(install) !== superkit)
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
  OMP_TEST_COMMAND: JSON.stringify(command),
  OMP_TEST_NATIVES_DIR: nativesDir,
  OMP_TEST_SUPERKIT_PACKAGE: superkit,
};
console.log(`CI: Bun ${Bun.version}; Superkit ${superkit}`);
const bun = [process.execPath, "--no-env-file"];
const gateway = ["cargo", "test", "--locked", "--manifest-path", "gateway/Cargo.toml"];
function run(argv: string[]) {
  return Bun.spawn(argv, {
    cwd: root, env, stdin: "ignore", stdout: "inherit", stderr: "inherit",
  }).exited;
}

// Cargo's default test targets include the Gateway examples used by the Bun fixtures.
const failure = await run([...bun, "run", "check"])
  || await run(["cargo", "test", "--locked", "--manifest-path", "host-owner/Cargo.toml"])
  || await run([...gateway, "--no-run"]);
if (failure) process.exitCode = failure;
else {
  const [rust, tests] = await Promise.all([run(gateway), run([...bun, "test", "--parallel=2", "test"])]);
  process.exitCode = rust || tests;
}
