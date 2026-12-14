# Responsibility boundaries and implementation simplification — 2026-12-14

Baseline: `0c36436b8e7aa5962e322e7996e6c654ff003674`.
Worktree: `debloat/moonshot-20261213`.

## Outcome

Nine concrete modules now separate tool registration, command parsing, native status formatting, ordered history, database initialization, immutable input identity, static PR isolation, native process lifecycle, and repair preparation. Execution custody and dispatch remain together; the split adds no generic controller context or alternate execution engine.

The pass removes redundant state and implementation branches. Total authored source is **97,279 → 97,337 lines (+58)**: the existing test directory adds 50 lines for one history recovery case; the rest adds 8 lines, including inline Rust tests and module boundaries. This is chiefly a responsibility refactor, not a net line reduction. Against the original 189,384-line baseline, cumulative reduction is **48.60%**, with **2,645 lines** remaining to the original 50% target.

## File responsibilities

| Existing file | Before → after | Extracted responsibility |
| --- | ---: | --- |
| [Controller](../src/runtime/controller.ts) | 10,121 → 9,768 | [Ordered messenger history](../src/runtime/messenger-history.ts), [HEAD commands](../src/runtime/head-commands.ts), [native status](../src/runtime/native-status.ts) |
| [HEAD extension](../src/extension.ts) | 588 → 229 | [Tool schemas and SDK registration](../src/head-tools.ts); lifecycle and authority hooks remain in the extension |
| [Host extension](../src/host-extension.ts) | 1,117 → 1,035 | [Static PR provider and tool isolation](../src/pr/native-review.ts) |
| [Store](../src/storage/store.ts) | 2,578 → 2,278 | [Schema and compatibility migrations](../src/storage/migrations.ts), [immutable inbound reconciliation](../src/storage/inbound.ts) |
| [Rust RPC owner](../host-owner/src/owner.rs) | 1,561 → 847 | [Native launch, activation, reap proof and socket cleanup](../host-owner/src/owner/lifecycle.rs) |
| [Repair session](../gateway/src/lifecycle/repair_session.rs) | 1,027 → 713 | [Private profile preparation, retirement and startup errors](../gateway/src/lifecycle/repair_launch.rs) |

## Actual simplifications

- Removed standalone controller catch-up, local retry state/timers, revision and scan-queue state, and the startup-history capability toggle. Production already uses Gateway's ordered delivery chain. Numeric history gaps and approval-only reconnects remain distinct.
- Removed inventory request coalescing and waiter fanout. Each read delegates directly to the existing native SDK helper, retaining 64 outstanding requests, 8 concurrent calls, cancellation and timeout bounds.
- Removed the recovery-query accelerator's second ID snapshot, UTF/NUL eligibility branch and 64 KiB cutoff. The existing streaming iterator with exact decoded-ID equality now handles every case.
- Removed the deferred queue's reconciliation strategy callback. Ordinary and deferred intake share the concrete inbound identity implementation directly.
- Replaced three repair startup error types with one typed enum, preserving their English errors, Korean operator notices and separate unreaped-process hold.
- Removed the unused `simdutf8` Host dependency and its exact lockfile entries.
- Simplified the tool execution wrapper to await its handler directly; tool schemas and registration payloads are preserved apart from an equivalent property order.

History distinguishes optimization from required ownership behavior. `f7def47` introduced the removed query accelerator; `151cfd4` introduced inventory coalescing. `94b6072` introduced durable ordered recovery, whose pins and pending sequence remain. `138d135` retirement migrations, `b69eecf` worker reap proof, and `8d97eed` repair isolation remain intact.

Slack send reconciliation remains: SDK transport reconnects do not establish whether a prior mutation took effect, and the mutation client intentionally disables retries. Stored receipts, uncertain-effect holds, original-source authority and minimal worker memory retain their existing behavior.

## Verification

The single existing full entry point, `bun run test`, completed with exit 0 on macOS arm64. It resolved stock OMP **19.6.0** and Superkit **0.7.0**, checked CLI integrity and SDK agreement, and built the changed native binaries. Superkit revision: `6d50692dccf662c62f3fdfb14d3719140692a1b5`.

| Check | Result |
| --- | --- |
| TypeScript | Passed |
| Rust Host owner | 22 passed, 0 failed, 0 ignored |
| Rust Gateway | 134 passed, 0 failed, 0 ignored |
| Bun essentials | 57 passed, 0 failed; 2,291 assertions across 17 files |
| Patch whitespace | Passed |

Existing native scenarios cover original-route replies, topic isolation, model changes, controller detach/recovery without prompt replay, Gateway restart, native session writer ownership, worker memory and SSH reopen. The one added history test verifies message-ID order, pinned failed reads, retrying only unfinished routes and no duplicate recovery delivery. The number of test files and CI workflows is unchanged.

Focused Store and runtime suites passed before integration. Both Rust crates passed `cargo check --tests --locked --offline` without warnings. Tool definitions, PR guard blocks and the moved owner lifecycle were compared against the baseline; the native extension still authenticates its own original file path.

An optional unused-local compiler audit returned four existing diagnostics: an unused type import, an unused loop binding, the intentionally scope-disposed `using abortListener`, and an unused fixture binding. It was not added as a gate and identified no removable runtime machinery. The configured typecheck and complete essential gate passed.

Full gate log: `/tmp/omp-responsibility-essential-gate.log`.
No live messenger accounts or paid model providers were exercised. No installed service was replaced.

## Counting and decisions

Counting retains the prior definition: physical lines in authored `.mjs/.py/.rs/.sh/.sql/.ts` files, excluding dependencies, generated outputs, documentation and lockfiles. The source hash covers sorted path plus file-content hashes and includes all new modules.

- Baseline source hash: `5c8dfb7abf0bf71353ee39d31600b514e261dc6123ac78718fdb362554bd6dbe`.
- Full-gate source hash: `53997c0312e22706978f07ce334b08c49769fc2758c382d5b136252a6493cbed`.
- Final source hash: `9402e6823f2bb209d7f3628f5b3b5bc5eb3ca3642adf4cc79e9f8c677b585249`. The only subsequent source edit removed one trailing blank line in `migrations.ts` after the staged whitespace check; no executable content changed.
- Authored source files: **427 → 436**.

Applied `principle-subtract-before-you-add`: remove duplicate recovery and acceleration state before extracting concrete responsibilities. Dispatch construction was kept with its authority-derived inputs instead of introducing a large context object. The simpler inventory and recovery paths can perform more read-only work; this pass makes no runtime speedup claim.
