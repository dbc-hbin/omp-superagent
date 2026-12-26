import { execFile } from "node:child_process";
import { isRetryableStatus } from "@oh-my-pi/pi-utils/fetch-retry";
import { type Static, Type, type TSchema } from "@sinclair/typebox/type";
import { Value } from "@sinclair/typebox/value";
import type { Lane } from "../contracts";
import { parsePrRef, readGitHubApi, readPrSnapshot } from "../pr/pr-github";
import { metadataSchema, pages, parseWire, PrReadError, sha } from "../pr/pr-github-schema";
import { lookupWorker, workerRef, workerVerify } from "../worker/worker-wire";
import { checkSchema, type CompletionCheck, type WorkspaceCheck } from "./completion-schema";
import type { LaneEvidence } from "./lane-report";
import { proveWorkspace } from "./workspace-proof";

export { checkSchema, type CompletionCheck };
export type CheckResult =
  | { state: "passed"; evidence: string; origin?: string }
  | { state: "failed" | "pending"; reason: string }
  | { state: "unknown"; reason: string; retryable?: true };

export interface CompletionContext {
  readonly lane: Pick<Lane, "id" | "cwd" | "remote" | "generation" | "sessionId">;
  readonly stateDir: string;
  readonly privatePaths: readonly string[];
  /** Only verified native report evidence from this session and generation, never report prose. */
  readonly evidence: readonly LaneEvidence[];
  /** Repository attested by the worker at closure, not a URL supplied by HEAD. */
  readonly acceptedOrigin?: string;
  readonly signal?: AbortSignal;
}

const passed = (evidence: string): CheckResult => ({ state: "passed", evidence });
const failed = (reason: string): CheckResult => ({ state: "failed", reason });
const pending = (reason: string): CheckResult => ({ state: "pending", reason });
const unknown = (reason: string): CheckResult => ({ state: "unknown", reason });
const unavailable = (reason: string): CheckResult => ({ state: "unknown", reason, retryable: true });

async function github<T extends TSchema>(endpoint: string, schema: T, signal: AbortSignal): Promise<Static<T>> {
  const rows = await readGitHubApi(endpoint, pages(schema), signal);
  if (rows.length !== 1 || !rows[0]) throw new Error("Expected a single GitHub resource");
  return rows[0];
}

const branchSchema = Type.Object({ name: Type.String(), commit: Type.Object({ sha }) });
const comparisonSchema = Type.Object({
  status: Type.Union([Type.Literal("ahead"), Type.Literal("behind"), Type.Literal("diverged"), Type.Literal("identical")]),
  base_commit: Type.Object({ sha }), merge_base_commit: Type.Object({ sha }),
});

async function remoteContains(repo: string, branch: string, expected: string, signal: AbortSignal): Promise<CheckResult> {
  const root = "repos/" + repo;
  const tip = async () => {
    const value = await github(root + "/branches/" + encodeURIComponent(branch), branchSchema, signal);
    if (value.name !== branch) throw new Error("Origin branch moved");
    return value.commit.sha;
  };
  const head = await tip();
  if (head !== expected) {
    const result = await github(root + "/compare/" + expected + "..." + head, comparisonSchema, signal);
    if (result.base_commit.sha !== expected) return unknown("Inconsistent GitHub comparison");
    if (await tip() !== head) return unavailable("Origin changed during verification");
    if (result.status === "behind" || result.status === "diverged") return failed("Origin branch does not contain the commit");
    if (result.status !== "ahead" || result.merge_base_commit.sha !== expected) return unknown("Inconsistent GitHub comparison");
  }
  return { state: "passed", evidence: repo + " origin/" + branch + " at " + head + " contains " + expected, origin: repo };
}

async function workspace(check: WorkspaceCheck, context: CompletionContext, signal: AbortSignal): Promise<CheckResult> {
  const { lane, privatePaths, stateDir } = context;
  if (check.kind === "git_remote_contains" && context.acceptedOrigin)
    return remoteContains(context.acceptedOrigin, check.branch, check.sha, signal);
  let proof;
  if (lane.remote) {
    if (!lane.sessionId) return unknown("No verified worker session");
    proof = await workerVerify(await lookupWorker(stateDir, lane.remote), workerRef(lane), lane.sessionId, check, signal);
  } else {
    proof = await proveWorkspace(check, lane.cwd, [stateDir, ...privatePaths]);
  }
  if (check.kind === "git_remote_contains") return proof.status === "origin"
    ? remoteContains(proof.repo, check.branch, check.sha, signal) : unknown("Unverified GitHub origin");
  switch (proof.status) {
    case "origin": return unknown("Unexpected worker proof");
    case "missing": return pending("Workspace file not present");
    case "mismatched": return failed(check.kind === "artifact_exists" ? "Artifact is empty" : "File SHA-256 mismatch");
    case "matched": return passed(check.kind === "artifact_exists" ? "Nonempty regular workspace file" : "SHA-256 " + check.sha256);
  }
}

// readPrSnapshot verifies complete, stable observed CI. Separately ask GitHub for the
// required subset: a passing optional check cannot prove a missing required check.
async function requiredChecks(repo: string, number: number, signal: AbortSignal) {
  const { promise, resolve, reject } = Promise.withResolvers<{ output: string; success: boolean }>();
  execFile("gh", ["pr", "checks", String(number), "--repo", "github.com/" + repo, "--required", "--json", "bucket"],
    { encoding: "utf8", signal, timeout: 15_000, maxBuffer: 1024 * 1024 }, (error, stdout) => {
      if (error && error.code !== 8 && (error.code !== 1 || !stdout.trim())) reject(new PrReadError("request"));
      else resolve({ output: stdout, success: !error });
    });
  const { output, success } = await promise;
  const rows = parseWire(Type.Array(Type.Object({ bucket: Type.Union([Type.Literal("pass"), Type.Literal("fail"),
    Type.Literal("pending"), Type.Literal("skipping"), Type.Literal("cancel")]) })), output);
  if (!success && rows.every(row => row.bucket === "pass" || row.bucket === "skipping"))
    throw new Error("No confirmed required-check response");
  return rows;
}

const issueSchema = Type.Object({ number: Type.Integer(), state: Type.Union([Type.Literal("open"), Type.Literal("closed")]) });
async function githubCheck(check: Extract<CompletionCheck, { repo: string }>, signal: AbortSignal): Promise<CheckResult> {
  const target = check.repo + "#" + check.number;
  const ref = parsePrRef(target);
  const root = "repos/" + ref.owner + "/" + ref.repo;
  if (check.kind === "github_issue_closed") {
    const issue = await github(root + "/issues/" + check.number, issueSchema, signal);
    if (issue.number !== check.number || "pull_request" in issue) return failed("Target is not the requested issue");
    return issue.state === "closed" ? passed(target + " closed") : pending("Issue is open");
  }
  const endpoint = root + "/pulls/" + check.number;
  if (check.kind === "github_merged") {
    const pr = await github(endpoint, metadataSchema, signal);
    if (pr.merged) return pr.state === "closed" && pr.merge_commit_sha
      ? passed(target + " merged: " + pr.merge_commit_sha) : unknown("Missing merge evidence");
    return pr.state === "open" ? pending("Pull request is open") : failed("Pull request closed without merge");
  }
  const snapshot = await readPrSnapshot(ref, { signal });
  if (snapshot.head !== check.sha) return failed("Pull request head differs from the requested SHA");
  const { ci } = snapshot;
  if (ci.outcome === "failed") return failed("CI failed at " + check.sha);
  if (!("key" in ci)) return pending("CI " + ci.outcome + " at " + check.sha);
  const required = await requiredChecks(check.repo, check.number, signal);
  if ((await github(endpoint, metadataSchema, signal)).head.sha !== check.sha) return unavailable("Pull request head changed");
  if (required.some(row => row.bucket === "fail" || row.bucket === "cancel")) return failed("Required CI did not pass");
  if (!required.length || required.some(row => row.bucket === "pending" || row.bucket === "skipping"))
    return pending("Required checks not all confirmed passing");
  return passed(target + " " + ci.key + " (required: " + required.length + ", skipped: " + ci.skipped + ")");
}

const packageSchema = Type.Object({ name: Type.String(), version: Type.String() });
async function npmPublished(name: string, version: string, signal: AbortSignal): Promise<CheckResult> {
  const response = await fetch("https://registry.npmjs.org/" + encodeURIComponent(name) + "/" + version,
    { signal, redirect: "error", credentials: "omit" });
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel();
    if (response.status === 404) return pending("Exact npm version not visible");
    if (isRetryableStatus(response.status)) return unavailable("npm registry unavailable");
    return unknown("npm registry unavailable");
  }
  // Iterator close must surface a concurrent transport error so the observation stays retryable.
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > 1024 * 1024) return unknown("npm metadata too large");
    chunks.push(chunk);
  }
  const value = parseWire(packageSchema, new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
  return value.name === name && value.version === version ? passed(name + "@" + version) : failed("Registry package or version mismatch");
}

async function observe(check: CompletionCheck, context: CompletionContext, signal: AbortSignal): Promise<CheckResult> {
  switch (check.kind) {
    case "github_ci": case "github_issue_closed": case "github_merged": return githubCheck(check, signal);
    case "git_remote_contains": case "file_sha256": case "artifact_exists": return workspace(check, context, signal);
    case "npm_published": return npmPublished(check.package, check.version, signal);
    case "native_tool_success": {
      if (!context.lane.sessionId) return unknown("Native session not verified");
      const result = context.evidence.find(item => item.kind === "tool" && item.ref === check.toolCallId && /^[a-f0-9]{64}$/.test(item.fingerprint));
      return result ? passed("Native tool result SHA-256 " + result.fingerprint) : pending("No matching successful native tool evidence");
    }
  }
}

/** No retries or state transitions here: the controller owns the check generation and lifecycle. */
export async function runCompletionCheck(check: CompletionCheck, context: CompletionContext): Promise<CheckResult> {
  if (!Value.Check(checkSchema, check)) return unknown("Invalid completion check");
  const timeout = AbortSignal.timeout(30_000);
  const signal = context.signal ? AbortSignal.any([timeout, context.signal]) : timeout;
  try {
    signal.throwIfAborted();
    const result = await observe(check, context, signal);
    signal.throwIfAborted();
    return result;
  } catch (error) {
    // Never surface subprocess output, private paths, credential-bearing URLs or remote error text.
    if (signal.aborted) return signal.reason?.name === "TimeoutError"
      ? unavailable("Verification timed out") : unknown("Verification interrupted");
    if (error instanceof PrReadError && ["request", "changed", "ci-changed"].includes(error.reason))
      return unavailable("GitHub observation unavailable");
    if (check.kind === "npm_published" && !(error instanceof PrReadError)) return unavailable("npm registry unavailable");
    return unknown("Evidence unavailable or unsafe");
  }
}
