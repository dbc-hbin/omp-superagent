#!/usr/bin/env bun
import { JSONC } from "bun";

// This check must run in a clean checkout, before dependency installation or Rust setup.
const [tag, mode, ...extra] = process.argv.slice(2);
if (!tag || !/^v[0-9]+[.][0-9]+[.][0-9]+$/.test(tag) || (mode !== undefined && mode !== "--update") || extra.length) {
  console.error("Usage: bun scripts/omp-sdk.ts vMAJOR.MINOR.PATCH [--update]");
  process.exit(2);
}
const version = tag.slice(1);
const { dependencies } = await Bun.file("package.json").json();
const sdk = Object.keys(dependencies).filter(name => name.startsWith("@oh-my-pi/"));
if (!sdk.length) throw new Error("Missing OMP SDK dependencies");

type Lockfile = {
  workspaces: { "": { dependencies: Record<string, string> } };
  packages: Record<string, [string, ...unknown[]]>;
};
async function mismatches() {
  const { dependencies } = await Bun.file("package.json").json();
  const lock = JSONC.parse(await Bun.file("bun.lock").text()) as Lockfile;
  return sdk.filter(name => dependencies[name] !== version || lock.workspaces[""].dependencies[name] !== version
    || lock.packages[name]?.[0] !== `${name}@${version}`);
}

let stale = await mismatches();
if (stale.length && mode === "--update") {
  const child = Bun.spawn([process.execPath, "add", "--exact", "--ignore-scripts", "--lockfile-only",
    ...sdk.map(name => `${name}@${version}`)], { stdout: "inherit", stderr: "inherit" });
  const code = await child.exited;
  if (code !== 0) process.exit(code);
  stale = await mismatches();
}
if (stale.length) {
  console.error(`Selected OMP ${tag} requires matching SDK dependencies and lockfile: ${stale.join(", ")}`);
  console.error(`Update with: bun scripts/omp-sdk.ts ${tag} --update`);
  process.exit(2);
}
