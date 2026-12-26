#!/usr/bin/env bun
import { availableParallelism } from "node:os";
import { delimiter, dirname, resolve } from "node:path";
import { activeManagedSuperkit, MANAGED_SUPERKIT_FIXTURE_ROOT_ENV, validateManagedSuperkitPackage } from "../src/omp/managed-super";
import { nativeTestSuperkitPackage, preflightNativeTests } from "../test/fixtures/native-command";

const root = resolve(import.meta.dir, "..");
const selectedPackage = nativeTestSuperkitPackage();
const selectedRoot = process.env[MANAGED_SUPERKIT_FIXTURE_ROOT_ENV];
const install = selectedRoot === undefined ? {} : { root: selectedRoot };
const superkit = selectedPackage === undefined ? activeManagedSuperkit(install) : validateManagedSuperkitPackage(selectedPackage);
if (selectedPackage !== undefined && activeManagedSuperkit(install) !== superkit)
  throw new Error("SSH worker proof and native OMP tests must use the same active Superkit installation");

const { command, identity } = await preflightNativeTests(process.env);
const cpus = availableParallelism();
const env = {
  ...process.env,
  // Recovery tests mostly await independent loopback services and SDK timers.
  RUST_TEST_THREADS: process.env.RUST_TEST_THREADS ?? String(Math.min(32, Math.max(6, 2 * cpus))),
  CI: "true",
  PATH: [dirname(process.execPath), process.env.PATH].filter(Boolean).join(delimiter),
  OMP_SUPERAGENT_NATIVE_TEST: "1",
  OMP_SUPERAGENT_SETUP_PTY_TEST: "1",
  OMP_TEST_COMMAND: JSON.stringify(command),
  OMP_TEST_PREFLIGHT: identity,
  OMP_TEST_SUPERKIT_PACKAGE: superkit,
};
console.log(`CI: Bun ${Bun.version}; Superkit ${superkit}`);
const timings = process.env.OMP_CI_TIMINGS;
const workers = Math.min(5, 1 + Math.floor(Math.log2(Math.max(2, cpus))));
const bun = [process.execPath, "--no-env-file", "test", `--parallel=${workers}`,
  ...(timings ? [`--timings=${timings}`, "--update-timings"] : []), "test"];
const gateway = ["cargo", "test", "--locked", "--manifest-path", "gateway/Cargo.toml"];
async function run(argv: string[]) {
  return Bun.spawn(argv, {
    cwd: root, env, stdin: "ignore", stdout: "inherit", stderr: "inherit",
  }).exited;
}

// Let every suite finish fixture cleanup before the shell tears down the group.
async function settle(...jobs: Promise<number>[]) {
  const results = await Promise.allSettled(jobs);
  let failure = 0;
  for (const result of results) {
    if (result.status === "rejected") throw result.reason;
    failure ||= result.value;
  }
  return failure;
}

async function gatewaySuites() {
  // The CI build already produced the examples with --all-targets. Release and
  // installed builds stage binaries only, so their Bun fixtures still need this.
  if (process.env.OMP_CI_TEST_PROFILE !== "1") {
    const code = await run([...gateway, "--no-run"]);
    if (code) return code;
  }
  return settle(run(gateway), run(bun));
}

process.exitCode = await settle(
  run(["cargo", "test", "--locked", "--manifest-path", "host-owner/Cargo.toml"]),
  gatewaySuites(),
);
