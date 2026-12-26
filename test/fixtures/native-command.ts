import { statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { discoverInstalledOmp, inspectInstalledOmp, resolveOmpCommand } from "../../src/omp/installed-omp";

export function nativeTestSuperkitPackage(environment: NodeJS.ProcessEnv = process.env): string | undefined {
  const path = environment.OMP_TEST_SUPERKIT_PACKAGE;
  if (path !== undefined && !isAbsolute(path))
    throw new TypeError("OMP_TEST_SUPERKIT_PACKAGE must be an absolute package directory");
  return path;
}

export function nativeTestArgv(environment: NodeJS.ProcessEnv = process.env): string[] {
  if (environment.OMP_TEST_COMMAND === undefined) {
    return [discoverInstalledOmp(environment.PATH ?? "")];
  }
  const parsed: unknown = JSON.parse(environment.OMP_TEST_COMMAND);
  if (!Array.isArray(parsed) || !parsed.length ||
    !parsed.every((arg: unknown): arg is string => typeof arg === "string" && arg.length > 0)) {
    throw new Error("OMP_TEST_COMMAND must be a nonempty JSON array of argv strings");
  }
  return resolveOmpCommand(parsed, environment.PATH ?? "");
}

/** The CI parent always inspects the CLI. Workers reuse only that exact invocation and file. */
export async function preflightNativeTests(environment: NodeJS.ProcessEnv, verified?: string) {
  const command = nativeTestArgv(environment);
  const cache = environment.OMP_TEST_NATIVES_DIR;
  if (cache && !isAbsolute(cache)) throw new Error("OMP_TEST_NATIVES_DIR must be absolute");
  let identity: string | undefined;
  if (cache && environment.OMP_TEST_EXPECTED_VERSION && isAbsolute(command[0])) {
    const file = statSync(command[0], { bigint: true });
    identity = JSON.stringify([command, cache, environment.OMP_TEST_EXPECTED_VERSION,
      `${file.dev}:${file.ino}:${file.size}:${file.mtimeNs}:${file.ctimeNs}`]);
    if (verified === identity) return { command, identity };
  }
  const omp = await inspectInstalledOmp(command, [], cache ? { ...environment, PI_NATIVES_DIR: cache } : environment);
  if (environment.OMP_TEST_EXPECTED_VERSION && omp.version !== environment.OMP_TEST_EXPECTED_VERSION)
    throw new Error(`Selected OMP ${omp.version} does not match required release ${environment.OMP_TEST_EXPECTED_VERSION}`);
  console.log(`Native tests: Bun ${Bun.version}; installed OMP ${omp.version} (${command[0]})`);
  return { command, identity };
}

export async function nativeTestCommand(environment: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  return (await preflightNativeTests(environment, environment.OMP_TEST_PREFLIGHT)).command;
}
