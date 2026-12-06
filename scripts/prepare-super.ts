#!/usr/bin/env bun
import { resolve } from "node:path";
import { managedUlwLatestIdentity, managedUlwStatus, updateManagedUlw, type ManagedUlwOptions } from "../src/omp/managed-super";

const options: ManagedUlwOptions = {};
let mode: "install" | "latest" | "status" | "release" = "install";
for (let index = 2; index < process.argv.length; index++) {
  const arg = process.argv[index];
  if ((arg === "--status" || arg === "--release") && mode === "install") mode = arg === "--status" ? "status" : "release";
  else if (arg === "--latest" && mode === "install") mode = "latest";
  else if (arg === "--manifest" || arg === "--root") {
    const value = process.argv[++index];
    if (!value || value.startsWith("--")) throw new Error(`${arg} requires a path`);
    if (arg === "--manifest") options.manifestPath = resolve(value);
    else options.root = resolve(value);
  } else throw new Error(`Unknown argument: ${arg}`);
}
// CI may lock a preparation, but the running Gateway always follows latest.
const result = mode === "release" ? await managedUlwLatestIdentity(options.manifestPath)
  : mode === "status" ? managedUlwStatus(options)
    : mode === "latest" ? await updateManagedUlw(options)
      : await updateManagedUlw({ ...options, releaseTag: process.env.OMP_SUPERAGENT_SUPERKIT_TEST_TAG,
        releaseSha256: process.env.OMP_SUPERAGENT_SUPERKIT_TEST_SHA256 });
console.log(JSON.stringify(result, null, 2));
