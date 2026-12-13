import { isAbsolute, resolve } from "node:path";

const executables = new Map<string, Promise<string>>();

export async function buildNativeExample(name: string): Promise<string> {
  const build = await Bun.$`cargo build --locked --manifest-path gateway/Cargo.toml --example ${name} --message-format=json-render-diagnostics`
    .cwd(resolve(import.meta.dir, "../..")).quiet().nothrow();
  if (build.exitCode !== 0) throw new Error(build.stderr.toString());
  for (const line of build.text().trim().split("\n")) {
    const artifact = JSON.parse(line);
    if (artifact.reason === "compiler-artifact" && artifact.target.name === name
      && artifact.target.kind.includes("example") && typeof artifact.executable === "string"
      && isAbsolute(artifact.executable)) return artifact.executable;
  }
  throw new Error(`Cargo did not report the ${name} example executable`);
}

export function nativeExample(name: string): Promise<string> {
  const variable = `OMP_TEST_${name.toUpperCase().replaceAll("-", "_")}_BIN`;
  const prebuilt = process.env[variable];
  if (prebuilt !== undefined) {
    if (!isAbsolute(prebuilt)) throw new Error(`${variable} must be an absolute path`);
    return Promise.resolve(prebuilt);
  }
  const existing = executables.get(name);
  if (existing) return existing;
  const built = buildNativeExample(name);
  executables.set(name, built);
  return built;
}

export function nativeExampleRequest<T>(executable: string, request: unknown): T {
  const result = Bun.spawnSync([executable], {
    stdin: Buffer.from(JSON.stringify(request)),
    stdout: "pipe", stderr: "pipe", maxBuffer: 64 * 1024 * 1024,
    env: { PATH: "/usr/bin:/bin" },
  });
  if (result.exitCode !== 0) throw new Error("Native contract failed: " + result.stderr.toString());
  return JSON.parse(result.stdout.toString()) as T;
}

/** A Bun contract gate must execute real native assertions, never a zero-test match. */
export async function nativeTests(filter: string, exact = false): Promise<number> {
  const env = Object.fromEntries(["PATH", "HOME", "TMPDIR", "CARGO_HOME", "CARGO_TARGET_DIR", "RUSTUP_HOME", "SDKROOT", "DEVELOPER_DIR"]
    .flatMap(key => process.env[key] === undefined ? [] : [[key, process.env[key]!]]));
  const run = await Bun.$`cargo test --offline --locked --manifest-path gateway/Cargo.toml --lib ${filter} -- ${exact ? ["--exact"] : []}`
    .cwd(resolve(import.meta.dir, "../..")).env(env).quiet().nothrow();
  const output = run.text();
  const passed = /test result: ok\. (\d+) passed; 0 failed;/.exec(output)?.[1];
  if (run.exitCode !== 0 || !passed || Number(passed) === 0 || exact && !output.includes(`test ${filter} ... ok`))
    throw new Error(`Native contract ${filter} did not pass:\n${output}\n${run.stderr.toString()}`);
  return Number(passed);
}
