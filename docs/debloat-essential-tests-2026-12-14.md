# Essential tests and CI reduction

Date: 2026-12-14 (Asia/Seoul). Baseline: `0fd9cb13d2ee2623593c54ab3538017a9e658c50`.
Branch: `debloat/moonshot-20261213`.

## Result

The patch physically removes redundant suites, retired test implementations and their
unused fixtures. Application TypeScript is unchanged. In the 20 changed Rust files
containing both application and test code, production tokens match the baseline after
excluding test items, comments and whitespace.

| Measure | Before this patch | After |
|---|---:|---:|
| Source under `test/` | 65,098 lines | 4,858 lines |
| Rust test source, including fixtures/examples | 23,908 lines | 12,297 lines |
| Runtime suite | 20,785 lines | 795 lines / 14 tests |
| Authored source | 169,264 lines / 575 files | 97,279 lines / 427 files |
| Bun tests executed | 2,903 | 56 |
| Rust tests executed | 403 | 156 |
| Skipped or ignored tests in the full gate | 17 | 0 |
| Ordinary PR/main CI runner jobs | 12 | 1 |

This patch removes **71,985 authored-source lines (42.53%)**. Relative to the original
`9b831e82b1d773530657f7dc40eecb1fc2b2e719` baseline of 189,384 lines, the cumulative
reduction is **92,105 lines (48.63%)**. The original 50% goal remains **2,587 lines away**.

The source metric counts tracked/unignored authored `.ts`, `.rs`, `.py`, `.mjs`,
`.sh` and `.sql` files; it excludes dependencies, lockfiles, documents and generated
outputs. Inline Rust tests are included. Source outside `test/` is not a production-only
measure. Exact snapshots, hashes and commands are in
[essential-verification.json](debloat-2026-12-14/essential-verification.json).

## Essential behavior retained

- Original-source authorization, conversation isolation and one final reply.
- Durable input/output receipts, uncertain-effect holds and duplicate suppression.
- Native approval reconnect, stop/resume, writer ownership and session continuation.
- Model changes in the existing native session without modifying global selection.
- Minimal worker memory transfer, destination forget, retry, idle reconnect and SSH cold reopen.
- Workspace/file isolation, group authorization, scheduled admission and release integrity.
- Actual Discord, Slack and Telegram SDK consumers, voice consent/stop and audio transport.

The native runtime scenario also finishes an original request while the controller is
detached. Reopening the controller must produce exactly the interruption notice and one
source-bound recovered answer, with one original prompt in the native journal.

The retired Bun Gateway oracle, duplicate Cargo re-entry wrappers, broad registration/
setup/PR/formatting/performance matrices and unused test-only examples are deleted.
The reduced scope deliberately omits those historical permutations. Tests that exercise
distinct retained consumers remain; no full-gate filter or ignored legacy suite hides them.

## CI and developer entry point

`bun run test` is the single complete gate. It selects the latest stable stock OMP and
Superkit, checks CLI integrity and exact SDK-version agreement, then runs typechecking,
both Rust suites once and the Bun core suite with native/PTY checks enabled.

Normal PRs, main pushes and manual branch runs use one Ubuntu job. Weekly duplication is
removed. Tags additionally build and smoke-test both native binaries on all four supported
platforms, assemble the distributions and perform one Linux npm installation check.
GitHub/npm publication conditions and artifact verification are preserved.
The workflow is 288 lines, down from 342; the old test aliases and operator prebuild are gone.

## Verification

The final unfiltered `bun run test` completed with exit 0 on macOS ARM64, using Bun 1.4.4,
[stock OMP 19.6.0](https://github.com/can1357/oh-my-pi/releases/tag/v19.6.0) and
[Superkit 0.7.0](https://github.com/dbc-hbin/omp-superkit/releases/tag/v0.7.0).

| Check | Final result |
|---|---|
| TypeScript | Pass |
| Host owner | 22 passed, 0 failed, 0 ignored |
| Gateway | 134 passed, 0 failed, 0 ignored |
| Bun | 56 passed, 0 failed, 0 skipped; 2,277 assertions across 17 files |
| Workflow | actionlint 1.7.12 passed; official tool archive checksum verified |
| Whitespace | `git diff --check` passed |

The Bun suite took 22.15 seconds; the complete latest-release gate took 68.10 seconds in
this run. These are observations of the reduced test workload, not application benchmarks.
The authored-source hash was unchanged across the final gate:
`5c8dfb7abf0bf71353ee39d31600b514e261dc6123ac78718fdb362554bd6dbe`.

Earlier integration attempts exposed fixture wiring issues after replacing the Bun oracle:
the serialized Gateway config path, its private agent directory and the expected
interruption/recovery output sequence. Those were corrected without changing application
behavior. A subsequent typecheck caught a nullable expected message ID; the fixture now
asserts the exact original ID. The final gate includes all corrections.

The edited GitHub Actions workflow and four-platform release packaging have not been
executed remotely. The actual OMP/SDK and local SSH/transport fixtures do not establish
live messenger-account, paid-provider, tailnet or reboot behavior.
