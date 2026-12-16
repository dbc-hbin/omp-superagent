#!/usr/bin/env bun
import { resolve } from "node:path";
import { managedAgyOptions, managedSuperkitLatestIdentity, managedSuperkitStatus, updateManagedSuperkit, type ManagedSuperkitOptions } from "../src/omp/managed-super";

const options: ManagedSuperkitOptions = {};
let agy = false;
let mode: "install" | "latest" | "status" | "release" = "install";
for (let index = 2; index < process.argv.length; index++) {
  const arg = process.argv[index];
  if (arg === "--agy" && !agy) agy = true;
  else if ((arg === "--status" || arg === "--release") && mode === "install") mode = arg === "--status" ? "status" : "release";
  else if (arg === "--latest" && mode === "install") mode = "latest";
  else if (arg === "--manifest" || arg === "--root") {
    const value = process.argv[++index];
    if (!value || value.startsWith("--")) throw new Error(`${arg} requires a path`);
    if (arg === "--manifest") options.manifestPath = resolve(value);
    else options.root = resolve(value);
  } else throw new Error(`Unknown argument: ${arg}`);
}
if (agy && options.manifestPath) throw new Error("--agy uses the official AGY Superkit manifest");
const selected = agy ? managedAgyOptions(options.root) : options;
if (mode === "release" || mode === "status") {
  const result = mode === "release" ? await managedSuperkitLatestIdentity(selected.manifestPath) : managedSuperkitStatus(selected);
  console.log(JSON.stringify(result, null, 2));
} else {
  // CI pins only OMP. The Gateway's --latest check follows both stable releases.
  const install = mode === "install" && !agy ? { ...options, releaseTag: process.env.OMP_SUPERAGENT_SUPERKIT_TEST_TAG,
    releaseSha256: process.env.OMP_SUPERAGENT_SUPERKIT_TEST_SHA256 } : selected;
  const both = !agy && !options.manifestPath && Bun.which("agy");
  const shutdown = new AbortController();
  const cancel = () => shutdown.abort();
  if (mode === "latest") process.on("SIGTERM", cancel);
  try {
    const [primary, secondary] = await Promise.allSettled([
      updateManagedSuperkit(install, shutdown.signal),
      both && updateManagedSuperkit(managedAgyOptions(options.root), shutdown.signal),
    ]);
    if (secondary.status === "rejected") console.error("AGY Superkit:", secondary.reason.message);
    if (primary.status === "rejected") throw primary.reason;
    console.log(JSON.stringify(primary.value, null, 2));
  } finally {
    if (mode === "latest") process.off("SIGTERM", cancel);
  }
}
