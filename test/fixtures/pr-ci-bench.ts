import { deepStrictEqual, strictEqual } from "node:assert";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { dlopen, suffix } from "bun:ffi";
import type { readPrSnapshot as ReadPrSnapshot } from "../../src/pr/pr-github";

const checkout = resolve(import.meta.dir, "../..");
const head = "a".repeat(40);
const previous = "b".repeat(40);
const root = "repos/owner/repo";
const pull = `${root}/pulls/7`;
const checks = `${root}/commits/${head}/check-runs?per_page=100&filter=latest`;
const statuses = `${root}/commits/${head}/statuses?per_page=100`;
const compare = `${root}/compare/${previous}...${head}?per_page=100`;
const metadata = JSON.stringify([{ head: { sha: head }, state: "open", merged: false, merge_commit_sha: null }]);
const header = "api --hostname github.com --method GET --paginate --slurp --header Accept: application/vnd.github+json";
const beforeCi = [pull, "user", `${root}/issues/7/comments?per_page=100`, `${pull}/comments?per_page=100`,
  `${pull}/reviews?per_page=100`, `${root}/issues/7/timeline?per_page=100`];

const check = (id: number, conclusion: unknown = "success", extra = true) => ({
  id, head_sha: head, status: "completed", conclusion, started_at: "2026-11-17T00:00:00Z",
  completed_at: "2026-11-17T01:00:00Z", name: "Ｂuild \u202e private@example.invalid 🚀",
  html_url: `https://github.com/owner/repo/actions/runs/${id}?secret=private#results`,
  ...(extra ? { node_id: `CR_${id}`, external_id: "build-linux", details_url: "https://ci.example.invalid/build",
    url: `https://api.github.com/repos/owner/repo/check-runs/${id}`, check_suite: { id: 12 },
    output: { title: "linux build", summary: "All checks passed.\n".repeat(6), text: null, annotations_count: 0,
      annotations_url: `https://api.github.com/repos/owner/repo/check-runs/${id}/annotations` },
    app: { id: 123, slug: "github-actions", owner: { login: "github", id: 9, type: "Organization",
      avatar_url: "https://avatars.githubusercontent.com/u/9", html_url: "https://github.com/github" },
      name: "GitHub Actions", description: "Automate your workflow from idea to production",
      external_url: "https://help.github.com/en/actions", html_url: "https://github.com/apps/github-actions",
      permissions: { checks: "write", contents: "write", statuses: "write" }, events: ["check_run", "check_suite"] },
    pull_requests: [{ url: `https://api.github.com/repos/owner/repo/pulls/7`, id: 20, number: 7 }] } : {}),
});
const status = (id: number, state = "success", context = `build/${id % 19}`, extra = true) => ({
  id, context, state, created_at: "2026-11-17T00:00:00Z", target_url: "https://ci.example.invalid/log?secret=hidden#private%20text",
  ...(extra ? { description: "linux check", updated_at: "2026-11-17T01:00:00Z", node_id: `SC_${id}`,
    url: `https://api.github.com/repos/owner/repo/statuses/${head}`, creator: { id: 42, login: "ci-bot[bot]",
      node_id: "U_42", avatar_url: "https://avatars.githubusercontent.com/u/42", type: "Bot",
      html_url: "https://github.com/apps/ci-bot" } } : {}),
});

function pages<T>(rows: T[]): T[][] {
  if (!rows.length) return [[]];
  const output = [];
  for (let i = 0; i < rows.length; i += 100) output.push(rows.slice(i, i + 100));
  return output;
}

function checkPages(rows: unknown[], total = rows.length): string {
  return JSON.stringify(pages(rows).map(check_runs => ({ total_count: total, check_runs })));
}

type Case = { name: string; first: string; status: string; second?: string; statusExit?: boolean; secondExit?: boolean;
  final?: string; previousHead?: string; sequence: string[]; outcome?: string; reason?: string };

function benchmarkCase(name: string, count: number, histories: number, extra = true): Case {
  const rows = Array.from({ length: count }, (_, i) => check(count - i, i % 23 === 0 ? "neutral" : "success", extra));
  return { name, first: checkPages(rows), second: checkPages(rows.toReversed()),
    status: JSON.stringify(pages(Array.from({ length: histories }, (_, i) => status(histories - i, i < 19 ? "success" : "error", undefined, extra)))),
    sequence: [checks, statuses, checks, pull], outcome: "passed_with_skips" };
}

function createFixture(directory: string, scenario: Case) {
  mkdirSync(directory);
  const replies = new Map<string, [string, string?]>([
    [pull, [metadata, scenario.final ?? metadata]], ["user", ['[{"login":"Me"}]']],
    ...beforeCi.slice(2).map((endpoint): [string, [string]] => [endpoint, ["[[]]"]]),
    [checks, [scenario.first, scenario.second ?? scenario.first]], [statuses, [scenario.status]],
    [compare, [JSON.stringify([{ total_commits: 1, status: "ahead", base_commit: { sha: previous },
      merge_base_commit: { sha: previous }, commits: [{ sha: head, author: null, committer: null }] }])]],
  ]);
  const script = [...replies].map(([endpoint, outputs], index) => {
    const basename = `${directory}/endpoint${index}`;
    for (const [read, body] of outputs.entries()) writeFileSync(`${basename}.${read}`, body!);
    const failure = endpoint === statuses && scenario.statusExit ? "exit 23; " : "";
    const laterFailure = endpoint === checks && scenario.secondExit ? "exit 23; " : "";
    const next = outputs.length === 2
      ? `if [ -e '${basename}.seen' ]; then ${laterFailure}exec /bin/cat '${basename}.1'; fi; : > '${basename}.seen'; ` : "";
    return `'${endpoint}') ${failure}${next}exec /bin/cat '${basename}.0' ;;`;
  });
  writeFileSync(join(directory, "gh"), `#!/bin/sh
printf '%s\n' "$*" >> '${directory}/calls'
[ "$#" = 10 ] && [ "$1 $2 $3 $4 $5 $6 $7 $8 $9" = '${header}' ] || exit 91
case "\${10}" in
${script.join("\n")}
*) exit 92 ;;
esac
`, { mode: 0o700 });
}

async function worker(module: string, previousHead?: string) {
  // Each clean process loads the caller selected by the differential fixture.
  const { readPrSnapshot } = await import(module) as { readPrSnapshot: typeof ReadPrSnapshot };
  const start = performance.now();
  let result: unknown;
  try {
    result = await readPrSnapshot({ owner: "owner", repo: "repo", number: 7 }, { signal: new AbortController().signal, previousHead });
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    result = { ...error, name: error.name, message: error.message };
  }
  const ms = performance.now() - start;
  console.log(JSON.stringify({ result, ms }));
}

function main(artifact: string, baselineRef: string) {
  const scratch = join(checkout, "host-owner/target");
  mkdirSync(scratch, { recursive: true });
  const tmp = mkdtempSync(join(scratch, ".pr-ci-"));
  try {
    const appPath = (variant: string, file: string) => join(tmp, variant, "src", "pr", file);
    const variants = ["original", "native", "without-artifact"];
    for (const variant of variants) {
      mkdirSync(appPath(variant, ""), { recursive: true });
      mkdirSync(join(tmp, variant, "src", "omp"));
      copyFileSync(join(checkout, "src/omp/head-core.ts"), join(tmp, variant, "src/omp/head-core.ts"));
      for (const file of ["pr-github.ts", "pr-github-schema.ts"]) {
        if (variant === "original") writeFileSync(appPath(variant, file),
          execFileSync("git", ["show", `${baselineRef}:src/pr/${file}`], { cwd: checkout }));
        else copyFileSync(join(checkout, "src/pr", file), appPath(variant, file));
      }
    }
    const bin = join(tmp, "native/host-owner/bin");
    mkdirSync(bin, { recursive: true });
    const library = join(bin, `omp-head-core-${process.platform}-${process.arch}.${suffix}`);
    copyFileSync(artifact, library);
    // Only worker processes map the disposable library. They exit before cleanup.
    const probe = dlopen(artifact, { omp_head_pr_ci_inplace_v1: { args: ["ptr", "u32", "ptr", "u32"], returns: "u32" } });

    const small = benchmarkCase("small", 4, 10);
    const medium = benchmarkCase("medium", 100, 150);
    const large = benchmarkCase("large", 1500, 6000);
    const dense = benchmarkCase("dense", 1500, 6000, false);
    for (const scenario of [medium, large, dense]) {
      for (const [raw, isCheck] of [[scenario.first, true], [scenario.status, false]] as const) {
        const input = Buffer.from(raw);
        const sha = isCheck ? Buffer.from(head) : null;
        const size = probe.symbols.omp_head_pr_ci_inplace_v1(input, input.length, sha, sha?.length ?? 0);
        if (size === 0 || size > input.length) throw new Error(`No native projection for ${scenario.name}`);
      }
    }
    probe.close();

    const padded = "x".repeat(70_000);
    const good = checkPages([{ ...check(7), ignored: padded }]);
    const checkRaw = (body: string) => `[ { "total_count": 1, "check_runs": [${body}], "ignored": "${padded}" } ]`;
    const statusRaw = (body: string) => `[[${body}]]`;
    const defaults = { first: good, status: "[[]]", sequence: [checks, statuses, checks, pull], outcome: "passed" };
    const rejectsCheck = (name: string, first: string): Case => ({ name, first, status: "[[]]", statusExit: true, sequence: [checks], reason: "response" });
    const rejectsStatus = (name: string, body: string): Case => ({ name, first: good, status: body, sequence: [checks, statuses], reason: "response" });
    const cases: Case[] = [small, medium, large, dense,
      { ...defaults, name: "failed-winner-order-sanitizers", outcome: "failed", sequence: [checks, statuses, pull],
        first: checkPages([{ ...check(100, "cancelled"), name: "x".repeat(255) + "🚀", ignored: padded },
          { ...check(9, "failure"), html_url: "https://user:secret@ci.example.invalid/run" }]),
        status: JSON.stringify([[{ ...status(52, "failure", "Ｂuild\u202e private@example.invalid"), ignored: padded }, status(6, "error", "smoke")],
          [status(53, "failure", "Ｂuild\u202e private@example.invalid"), status(6, "success", "smoke")]]) },
      { ...defaults, name: "same-attempt-permuted-metadata-unknown-compare", previousHead: previous,
        second: checkPages([{ ...check(7), name: "new name", html_url: null, ignored: padded }]),
        sequence: [checks, statuses, checks, compare, pull] },
      { ...defaults, name: "duplicate-last-property", first: checkRaw(JSON.stringify(check(7)).replace('"id":7', '"id":11,"id":7')) },
      { ...defaults, name: "alternative-valid-id-spelling", first: checkRaw(JSON.stringify(check(7)).replace('"id":7', '"id":7e0')) },
      { ...defaults, name: "lone-surrogate-in-attempt", first: checkRaw(JSON.stringify({ ...check(7), started_at: "\ud800" })) },
      { ...defaults, name: "unrelated-json-number-outside-double", first: checkRaw(JSON.stringify(check(7)).replace('{"id":7', '{"number":1e999,"id":7')) },
      { ...defaults, name: "unicode-equivalent-status-map-keys", status: JSON.stringify([[{ ...status(3, "error", "é"), ignored: padded },
        status(2, "error", "e\u0301"), status(4, "success", "é")]]), outcome: "failed", sequence: [checks, statuses, pull] },
      { ...defaults, name: "empty-completion-is-pending", first: checkRaw(JSON.stringify({ ...check(7), completed_at: "" })),
        sequence: [checks, statuses, pull], outcome: "pending" },
      rejectsCheck("check-total-mismatch-precedes-status-request", checkPages([{ ...check(7), ignored: padded }], 2)),
      rejectsCheck("duplicate-ids-across-pages", `[${good.slice(1, -1)},${good.slice(1, -1)}]`.replaceAll('"total_count":1', '"total_count":2')),
      rejectsCheck("different-head", checkRaw(JSON.stringify({ ...check(7), head_sha: previous }))),
      rejectsCheck("invalid-state-enum-object", checkRaw(JSON.stringify({ ...check(7), status: { completed: null } }))),
      rejectsCheck("missing-nullable", checkRaw(JSON.stringify({ ...check(7), conclusion: undefined }))),
      rejectsCheck("array-check-row", checkRaw(JSON.stringify(Object.values(check(7, "success", false))))),
      rejectsCheck("non-safe-id", checkRaw(JSON.stringify(check(Number.MAX_SAFE_INTEGER + 1)))),
      rejectsCheck("invalid-escape-in-ignored-field", checkRaw(JSON.stringify(check(7)).replace('{"id":7', '{"ignored":"\\x","id":7'))),
      rejectsStatus("invalid-older-status-still-rejected", JSON.stringify([[{ ...status(5), ignored: padded }, { ...status(1), target_url: undefined }]])),
      rejectsStatus("invalid-status-state", statusRaw(JSON.stringify({ ...status(1, "unknown"), ignored: padded }))),
      { ...defaults, name: "invalid-second-read-precedes-final-metadata", second: `[${padded}`, sequence: [checks, statuses, checks], reason: "response" },
      { ...defaults, name: "second-request-failure", secondExit: true, sequence: [checks, statuses, checks], reason: "request" },
      { ...defaults, name: "changed-attempt-precedes-final-metadata", second: checkRaw(JSON.stringify({ ...check(7), started_at: "new attempt" })),
        final: "[", sequence: [checks, statuses, checks], reason: "ci-changed" },
      { ...defaults, name: "successful-confirmation-precedes-metadata-error", final: "[", reason: "response" },
    ];

    function run(variant: string, scenario: Case) {
      const directory = join(tmp, scenario.name);
      const measure = process.platform === "darwin" ? ["-l"] : ["-f", "%M  maximum resident set size"];
      const child = Bun.spawnSync(["/usr/bin/time", ...measure, process.execPath, "--no-env-file", import.meta.path, "worker",
        appPath(variant, "pr-github.ts"), ...(scenario.previousHead ? [scenario.previousHead] : [])], {
        env: { PATH: directory }, cwd: checkout, stdin: "ignore", stdout: "pipe", stderr: "pipe",
      });
      strictEqual(child.exitCode, 0, child.stderr.toString());
      const receipt = child.stderr.toString().match(/^\s*(\d+)  maximum resident set size\s*$/m);
      if (!receipt) throw new Error(`Missing time high-water RSS: ${child.stderr}`);
      const output = { ...JSON.parse(child.stdout.toString()), rss: Number(receipt[1]) / (process.platform === "darwin" ? 1024 : 1) };
      deepStrictEqual(readFileSync(join(directory, "calls"), "utf8").trimEnd().split("\n"),
        [...beforeCi, ...scenario.sequence].map(endpoint => `${header} ${endpoint}`), `${variant}: ${scenario.name} command sequence`);
      for (const file of readdirSync(directory)) {
        if (file === "calls" || file.endsWith(".seen")) rmSync(join(directory, file));
      }
      if (scenario.reason) strictEqual(output.result.reason, scenario.reason, scenario.name);
      else strictEqual(output.result.ci.outcome, scenario.outcome, scenario.name);
      return output;
    }

    for (const scenario of cases) {
      createFixture(join(tmp, scenario.name), scenario);
      const baseline = run("original", scenario);
      deepStrictEqual(run("native", scenario).result, baseline.result, scenario.name);
    }
    console.log(`${cases.length} original/native snapshots, errors and complete command sequences match.`);

    for (const scenario of [small, medium, large, dense]) {
      const observations = Object.fromEntries(variants.map(variant => [variant, [] as { ms: number; rss: number }[]]));
      for (let i = 0; i < 7; ++i) {
        for (let j = 0; j < variants.length; ++j) {
          const variant = variants[(i + j) % variants.length]!;
          const { ms, rss } = run(variant, scenario);
          observations[variant]!.push({ ms, rss });
        }
      }
      const median = (ordered: number[]) => ordered.sort((a, b) => a - b)[Math.floor(ordered.length / 2)]!;
      const results = Object.fromEntries(Object.entries(observations).map(([variant, samples]) => [variant, {
        medianMs: +median(samples.map(sample => sample.ms)).toFixed(2),
        medianPeakKiB: median(samples.map(sample => sample.rss)),
        maxPeakKiB: Math.max(...samples.map(sample => sample.rss)),
      }]));
      console.log(JSON.stringify({ case: scenario.name, bytes: Buffer.byteLength(scenario.first) + Buffer.byteLength(scenario.status)
        + Buffer.byteLength(scenario.second!), results }));
    }
  } finally {
    rmSync(tmp, { recursive: true });
  }
}

if (process.argv[2] === "worker") await worker(process.argv[3]!, process.argv[4]);
else {
  const [, , artifact, baseline] = process.argv;
  if (!artifact || !baseline || !/^[0-9a-f]{40}$/.test(baseline)) throw new Error("Usage: bun pr-ci-bench.ts ARTIFACT ORIGINAL_COMMIT_SHA");
  main(resolve(artifact), baseline);
}
