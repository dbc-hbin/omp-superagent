import { isAbsolute } from "node:path";
import { discoverInstalledOmp, inspectInstalledOmp, resolveOmpCommand } from "../../src/omp/installed-omp";

export function nativeTestUlwPackage(environment: NodeJS.ProcessEnv = process.env): string | undefined {
  if (environment.OMP_TEST_ULW_EXTENSION !== undefined)
    throw new TypeError("OMP_TEST_ULW_EXTENSION is retired; use OMP_TEST_ULW_PACKAGE instead");
  const path = environment.OMP_TEST_ULW_PACKAGE;
  if (path !== undefined && !isAbsolute(path))
    throw new TypeError("OMP_TEST_ULW_PACKAGE must be an absolute package directory");
  return path;
}

export function nativeTestSuperkitBehaviorPackage(environment: NodeJS.ProcessEnv = process.env): string | undefined {
  const selected = nativeTestUlwPackage(environment);
  const fixture = environment.OMP_TEST_SUPERKIT_BEHAVIOR_PACKAGE;
  if (fixture !== undefined && !isAbsolute(fixture))
    throw new TypeError("OMP_TEST_SUPERKIT_BEHAVIOR_PACKAGE must be an absolute package directory");
  return fixture ?? selected;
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

/** Shared opt-in harness preflight; metadata inspection never opens a provider session. */
export async function nativeTestCommand(environment: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  const command = nativeTestArgv(environment);
  const cache = environment.OMP_TEST_NATIVES_DIR;
  if (cache && !isAbsolute(cache)) throw new Error("OMP_TEST_NATIVES_DIR must be absolute");
  const omp = await inspectInstalledOmp(command, [], cache ? { ...environment, PI_NATIVES_DIR: cache } : environment);
  console.log(`Native tests: Bun ${Bun.version}; installed OMP ${omp.version} (${command[0]})`);
  return command;
}
