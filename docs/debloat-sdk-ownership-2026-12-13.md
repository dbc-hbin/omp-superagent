# Delegate native execution and recovery to the OMP SDK

Date: 2026-12-13 (Asia/Seoul). Worktree: `/Users/hanbinnoh/Documents/omp-superagent-debloat`.
Branch: `debloat/moonshot-20261213`.
Phase baseline: `6742fde9f3bcb8d73ed03223f8ff9a715f67b16d`.

## Result

The reviewed SDK substitutions are implemented. Superagent no longer maintains
a second persisted RPC execution ledger or asks a separate recovery model to
decide whether the original HEAD request finished. It reads the original OMP
session through public SDK APIs and retains only the messenger/source/effect
decisions that OMP does not own.

This phase removes **1,957 net source lines**: **177,739 -> 175,782**.
The cumulative reduction from `9b831e82b1d773530657f7dc40eecb1fc2b2e719`
is **13,602 / 189,384 lines (7.1822%)**. The **50% target is not achieved**:
the current source is **81,090 lines above** the 94,692-line target.
The inherited 149-line executable JSON adjustment gives a conservative
cumulative reduction of **7.1036%**.

This report supersedes the current-state descriptions of observation
persistence, journal format prevalidation, recovery turns and conditional
settings editing in the earlier [history audit](debloat-sdk-history-2026-12-13.md).
That report's measurements and verification remain records of its own phase.

## Responsibilities transferred

| Area | Public OMP implementation now used | Removed local responsibility |
| --- | --- | --- |
| Native execution evidence | Stock session messages, `session_activation`, SDK shutdown flush and journal leaf | Persisted `rpc_agent_start` / `rpc_prompt_result` records; observation reservation, acknowledgement, wait and failure state |
| Request recovery and topic history | `SessionEntryIndex.branchView`, `collectPendingToolCalls`, `hasRestorableTurn`, native transcript/request helpers | Parallel branch traversal, receipt indexing and a separate HEAD recovery-model transaction |
| Journal decoding | `sessionHeaderFromPrefix`, `visitEntriesFromFileStream` | Independent UTF-8/BOM/final-record grammar prevalidation |
| Provider failures | `classifyMessage`, `isUsageLimit`, native error flags | Locally maintained quota/provider message classification |
| Reply signatures | `parseTextSignature` | Independent parsing of provider final-answer/commentary metadata |
| RPC connection and output | `RpcClient.spawn`, `RpcAgentProcess`, `RpcOutputWriter` | SocketProcess wrapper, output queue, spool/backpressure limits and associated timers |
| Service inventory | `daemonClient("startup-only")` and its normal close | Custom daemon TCP/lock/offline/retry lifecycle |
| Settings persistence | `Settings.loadIsolated`, `writeEntry`, `writeValue`, `unsetGlobalValue`, `flush`, native readback | YAML parsing/mutation/formatting, atomic save and emulated legacy-key migration |
| Release archives | `pi-utils/ar.openArchive` | Gzip/TAR/PAX archive decoder and internal alias interpretation |
| Installer coordination | `withFileLock`, `withTimeout` | Installer SQLite lock and custom timeout race |
| Usage reports | `usageReportSchema`, `resolveUsedFraction` | Parallel usage shape and percentage interpretation |

The journal adapter still pins the opened file descriptor and checks the
expected session, device/inode, size and nanosecond snapshot before accepting
evidence. Syntax acceptance is OMP's contract. The settings adapter still
checks the caller's consent/ownership condition before staging a native write;
it releases its guard before the SDK acquires its save lock.

Authorized settings writes may perform OMP's normal storage initialization
and migration in the selected profile. Read-only inspection continues through
`Settings.loadReadOnly`. The PTY proof checks that a subsequent `doctor`
does not change the database created by the authorized SDK write.

The archive adapter retains package identity, path and private regular-file
publication policy. Those decisions govern what Superagent installs; archive
decoding and indexing belong to the SDK.

## Recovery behavior

### One original session, one execution outcome

A durable admission retains its original request ID, session identity, generation,
pre-submission cursor and prompt digest. Joined steering requests retain their
existing cohort metadata. The SDK branch and pending-tool readers determine
whether the original request has a terminal outcome.

When native execution finished but its live acknowledgement was lost, the
controller recovers the native answer on the original route using the original
answer ID. It does not start a recovery-model turn or replay the request.
A same-route cohort receives one consolidated answer; joined admissions settle
without duplicating that answer. Uncertain external delivery within the cohort
keeps the cohort held.

Later native failure evidence supersedes an earlier successful yield, including
a stock `provider_refusal` custom entry with no assistant message. Blank,
thinking-only or synthetic TODO tails preserve the latest meaningful owned reply.
Written user boundaries, refusal, assistant error and abort clear the preceding
reply. Pre-checkpoint text cannot become a detached continuation result.

The old `head_recovery` tool, prepare/commit recovery transaction, contracts,
storage methods, extension registration and HEAD instructions are removed.
Old recovery-active metadata has no reader and cannot authorize a control turn.

### A dead process and a completed request are different facts

The first full gate found a real regression: a killed native HEAD cannot issue
a graceful shutdown checkpoint. Requiring that checkpoint before closing its
already-reaped owner prevented the Gateway from replacing the HEAD.

The corrected boundary uses three distinct facts:

| Decision | Evidence |
| --- | --- |
| Release an already-dead ordinary HEAD owner | Actual child reap, completed stdout drain, stable same-session SDK journal, latest activation matching the captured writer activation |
| Confirm graceful persistence/flush | The above plus the SDK shutdown checkpoint and its persisted leaf |
| Settle the original request | Request-scoped SDK terminal outcome plus original-source external-effect checks |

The internal Rust `ExitProof::Reaped` adds no wire receipt field.
A crash without a graceful checkpoint still reports
`observationsFlushed: false`. Remote worker success continues to require its
verified checkpoint. Unknown activation, a changed/malformed journal or an
incomplete channel drain remains unconfirmed.

This restores automatic HEAD replacement while preserving uncertainty for an
interrupted original request and queued steering input. The actual SIGKILL
tests verify no second execution and no duplicate output.

## Git-history decisions

The audit distinguishes behavior from the original mechanism. Earlier
implementations were not removed solely because their files were large.

| Evidence | Original purpose | Decision |
| --- | --- | --- |
| `e1bebd4`, `151cfd4` | Installed unmodified OMP, reconnectable ownership and native Rust owner | Keep reconnect/source/process ownership; replace the private execution ledger with SDK-native evidence |
| `94b6072` | HEAD hibernation, ordered recovery and preserved settings | Keep same-session recovery and ingress ordering; remove the duplicate observer obligations |
| `37df4e7` | Require positive native proof before narrowing uncertainty holds | Keep original-request, pending-work and external-effect evidence checks |
| `b348736` | Fence dispatch through final native readback | Keep lifecycle-version, idle-state and final ownership readback |
| `f7def47` | Performance work plus submitted-request reconciliation | Keep reconciliation; remove custom result/projection mechanics covered by native entries |
| `ed9b581` | Socket transport adaptation | Let RpcClient/RpcOutputWriter own transport mechanics; retain durable caller IDs and Host-only commands |
| `11c8ac0`, `09449a0` | Daemon avoidance and a real cold-daemon race | Use the SDK lifecycle and verify the consumer instead of retaining a second daemon protocol |
| `db3d74e` | Managed presets follow native roles without overwriting manual changes | Keep conditional ownership; let Settings own mutation and persistence |

The SDK does not know Discord/Telegram/Slack source identity, authorization,
outbox uncertainty, worker enrollment, repository ownership or the Gateway's
detached process contract. Those application rules remain. The public RpcClient
does not expose arbitrary private commands with caller-selected durable IDs,
so the small private-command correlation/UI boundary also remains.

There is no production reader or writer for `rpc_agent_start`,
`rpc_prompt_result`, `head_recovery`, `prepareHeadRecovery`,
`commitHeadRecovery`, `head:recovery-active` or the removed observation-flow
module. Negative migration tests may still name retired records to prove they
grant no authority. Current Superkit canonical workflows remain covered by the
managed-release and native activation tests.

## Source accounting

| Snapshot | Files | Source lines | Lines under test/ | Lines outside test/ |
| --- | ---: | ---: | ---: | ---: |
| Original baseline | 607 | 189,384 | 78,228 | 111,156 |
| This phase's starting commit | 589 | 177,739 | 66,931 | 110,808 |
| Current implementation | 589 | 175,782 | 65,963 | 109,819 |
| Removed in this phase | 0 | 1,957 | 968 | 989 |

The final column includes inline Rust tests and is not a pure production-only
count. Authored `.ts`, `.rs`, `.py`, `.sh`, `.mjs` and `.sql` files
are counted, including new source and test fixtures. Documents, dependencies,
lockfiles and generated artifacts are excluded. Moving code across languages
or into new files earns no reduction credit.

[Source counts](debloat-2026-12-13/sdk-ownership-source-counts.json) record the
exact baselines, counting method and sorted path/content SHA-256.
Current source SHA-256:
`f379bd89cdb71a48b96e37f3c261a54a96e09316592d2f5d86c461222f2601cc`.

## Verification

The complete frozen-production-source run finished with **2,940 passed,
10 skipped and one test-fixture failure**; Rust passed **418 tests** with
7 existing environment-dependent ignores. Native builds and TypeScript passed.
The command exited 1, so this is not represented as an entirely green CI run.

The remaining PTY expectation required a database even when a concurrent
operator edit prevented the SDK write. Corrected that expectation and explicitly
checked that this path leaves the database absent. The entire affected PTY file
then passed **22 tests, 29,478 assertions, zero failures**. No production source
changed after the complete run. Reconstructing only the pre-correction fixture
reproduces its exact frozen source hash,
`cf84c14e491132cfb2a10a10511137a87f74d8a63acd5ab8d392150e66306fb3`.
The complete command was not rerun after this test-only correction.
[The verification record](debloat-2026-12-13/sdk-ownership-verification.json)
contains both full-run outcomes, focused resolution and log hashes.

The latest official releases selected for this gate are unmodified installed
[OMP 19.6.0](https://github.com/can1357/oh-my-pi/releases/tag/v19.6.0) and
[Superkit 0.7.0](https://github.com/dbc-hbin/omp-superkit/releases/tag/v0.7.0).
All six OMP SDK dependencies match 19.6.0. Superkit's release commit is
`6d50692dccf662c62f3fdfb14d3719140692a1b5`.

Before the final gate, the first complete run reported 2,920 passed,
12 failed and 10 skipped. The failures exposed the crash-boundary regression,
retired custom-receipt expectations, expected SDK activation/storage side effects,
and an old quota fixture shape. Every failing family passed after correction.
The later create scenario exposed a compiled-CLI wildcard import problem in
usage inspection; importing the same functions through the public pi-ai root
fixed it without a fallback or weakened schema/assertion.

Focused observed evidence includes actual stock-OMP steering with SIGKILL
(156 assertions), topic isolation across HEAD rotation, detached restart,
native Gateway create/interrupted recovery, native model/effort changes,
and the setup PTY consumer. The new regressions reproduced four HEAD/cohort
failures and two refusal failures before their fixes; two additional HEAD
failure-boundary controls already passed. The combined
HEAD/continuation recovery family passed 41 tests and 191 assertions.

Run the required gate with:

```sh
bash scripts/test-omp.sh --installed
```

The script checks the latest release, matching SDK versions, native builds,
TypeScript, Rust and the complete Bun/native/PTY suite. Native execution uses
the actual installed OMP with isolated local model/messenger fixtures. These
checks do not claim a live Discord delivery or a paid provider request.
No production Gateway restart, deployment or remote push is part of this change.
