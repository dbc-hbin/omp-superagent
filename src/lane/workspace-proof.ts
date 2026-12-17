import { lstatSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, resolve, sep } from "node:path";
import { Value } from "@sinclair/typebox/value";
import { githubOrigin } from "../worker/worker-repository";
import { repository, type WorkspaceCheck, type WorkspaceProof } from "./completion-schema";
import { fileEvidence } from "./file-evidence";

function unavailable(): never { throw new Error("Cannot establish workspace proof"); }

function accessibleRoot(cwd: string, privatePaths: readonly string[]) {
  if (!isAbsolute(cwd) || cwd === sep || realpathSync(cwd) !== cwd) unavailable();
  const excluded = privatePaths.map(path => {
    if (!isAbsolute(path)) unavailable();
    const stat = statSync(path, { bigint: true, throwIfNoEntry: false });
    return { path: stat ? realpathSync(path) : resolve(path), stat };
  });
  return (path: string) => {
    if (excluded.some(item => path === item.path || path.startsWith(item.path + sep))) unavailable();
    const entry = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (!entry) return;
    if (entry.isSymbolicLink() || realpathSync(path) !== path || excluded.some(({ stat }) =>
      stat && entry.dev === stat.dev && entry.ino === stat.ino)) unavailable();
    return entry;
  };
}

/** Only call after validating the workspace check schema, on the machine that owns this cwd. */
export async function proveWorkspace(check: WorkspaceCheck, cwd: string, privatePaths: readonly string[],
  enrolledRepoId?: string): Promise<WorkspaceProof> {
  const inspect = accessibleRoot(cwd, privatePaths);
  const root = inspect(cwd);
  if (!root?.isDirectory()) unavailable();
  if (check.kind === "git_remote_contains") {
    // Never let Git contact a URL from checkout config. Project only an unambiguous github.com
    // origin, then have HEAD perform fixed-host GitHub API reads with the existing PR reader.
    const repo = await githubOrigin(cwd, enrolledRepoId);
    if (!Value.Check(repository, repo)) unavailable();
    return { status: "origin", repo };
  }
  const parts = check.path.split("/");
  if (parts.length > 64 || /[\p{Cc}\p{Cf}]/u.test(check.path)) unavailable();
  const ancestors = [{ path: cwd, stat: root }];
  let path = cwd;
  for (const part of parts.slice(0, -1)) {
    path = join(path, part);
    const stat = inspect(path);
    if (!stat) return { status: "missing" };
    if (!stat.isDirectory()) unavailable();
    ancestors.push({ path, stat });
  }
  const leaf = join(cwd, check.path);
  const expected = inspect(leaf);
  if (!expected) return { status: "missing" };
  if (!expected.isFile() || expected.nlink !== 1n) unavailable();
  const matches = check.kind === "artifact_exists" ? expected.size > 0n
    : fileEvidence(check.path, cwd, { expected, deadline: performance.now() + 5_000 }).fingerprint === check.sha256;
  for (const { path, stat } of [...ancestors, { path: leaf, stat: expected }]) {
    const actual = inspect(path);
    if (actual?.dev !== stat.dev || actual.ino !== stat.ino || actual.ctimeNs !== stat.ctimeNs) unavailable();
  }
  return { status: matches ? "matched" : "mismatched" };
}
