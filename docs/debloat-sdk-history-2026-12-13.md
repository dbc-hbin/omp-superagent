# SDK responsibility transfer, with Git-history audit

This is a historical phase report. The subsequent [SDK ownership transfer](debloat-sdk-ownership-2026-12-13.md)
supersedes its current-state descriptions of observation persistence, recovery and settings editing.

Date: 2026-12-13. Worktree: `/Users/hanbinnoh/Documents/omp-superagent-debloat`.
Branch: `debloat/moonshot-20261213`.
Base: `e9b3cc8d4b64ee3ebe41565fe1eb671e14ce9436`.

## Result and scope

This phase removes **1,268 net source lines**, including verification changes:
**179,527 -> 178,259** across 590 source files. Against the original
`9b831e82b1d773530657f7dc40eecb1fc2b2e719` baseline, the cumulative reduction
is **11,125 / 189,384 lines (5.8743%)**. The 50% target remains unmet:
**83,567 more source lines** would need to be removed. Charging the previous
149-line executable JSON corpus gives a conservative cumulative **5.7956%**.

The intent is to remove locally maintained behavior where the current public
OMP SDK can own it. Git history distinguishes a required behavior from the
language, process placement, or acceleration originally chosen to implement it.
This is not a blanket reversal of optimization commits: several also introduced
independent recovery fixes.

The source definition includes tracked and new unignored authored TypeScript,
Rust, Python, shell, MJS and SQL, including tests, fixtures and SDK bridges.
Moving source or putting it in another language earns no reduction credit.
Documents, dependencies, lockfiles, binaries and recorded measurements are
excluded. Counts and sorted path/content SHA-256 values are recorded in
[sdk-source-counts.json](debloat-2026-12-13/sdk-source-counts.json).

| Source group | Before | After | Net removed |
| --- | ---: | ---: | ---: |
| Gateway | 61,876 | 61,822 | 54 |
| Host owner | 8,988 | 8,416 | 572 |
| Shared Rust journal parser | 396 | 0 | 396 |
| TypeScript application | 39,773 | 39,585 | 188 |
| Tests | 67,023 | 66,965 | 58 |
| Scripts | 1,471 | 1,471 | 0 |
| **Total** | **179,527** | **178,259** | **1,268** |

## History: why the structures were added

History was followed across the `94b6072` directory reorganization; moving a
file is not evidence that its behavior originated there. Commit identifiers
below resolve in this repository.

| Structure | Git evidence | Meaning and decision |
| --- | --- | --- |
| Reconnectable owner, durable request IDs and receipt-before-publication | [e1bebd4](https://github.com/dbc-hbin/omp-superagent/commit/e1bebd4), running on installed unmodified OMP | Real behavior existed in the 348-line Bun owner before the Rust port. Preserve it. |
| Rust owner and short-lived SDK policy | [151cfd4](https://github.com/dbc-hbin/omp-superagent/commit/151cfd4), port Gateway/owner and trim resident dependencies/copies | Resource policy, not a product invariant. The pre-port Bun owner was 369 lines; the native port added roughly 4,769 implementation/test lines. Remove independent duplications where public SDK coverage is now sufficient. |
| Private `activity-v1` event stream | `151cfd4` | Socket-volume optimization. Delete projection, negotiation and capability state; forward ordinary OMP events. |
| Model/recovery journal projections | [f7def47](https://github.com/dbc-hbin/omp-superagent/commit/f7def47), hot-path port plus submitted-HEAD recovery | Accelerator mixed with meaningful recovery changes. Delete both projections; retain durable recovery semantics. |
| Incremental HostChannel JSONL parser | `f7def47` | Local hot-path implementation. Replace with public `readRpcInputFrames`. |
| Rust journal grammar/scanner | [94b6072](https://github.com/dbc-hbin/omp-superagent/commit/94b6072), hibernation and native journal verification | Parser placement avoided Bun/SDK work. Delete it; use shared SDK header/stream readers. Same-journal hibernation remains. |
| Frozen presets and effort inheritance | `ed9b581`, `7f3d6a4` | Product behavior: stable snapshots, startup defaults and session-only effects. Preserve behavior; delegate capture/application algorithms to current public SDK. |
| Manual preset application and conditional global settings writer | `e1bebd4` | Removed dependencies on patched OMP APIs such as `captureModelPreset`, `createModelPresetIfMissing` and `settingsScope`. This was removal of a custom-fork dependency, not merely SDK avoidance. Public SDK now covers session application; the conditional global write contract still needs its small adapter. |
| Managed role following | [db3d74e](https://github.com/dbc-hbin/omp-superagent/commit/db3d74e) | Real feature: managed presets follow native roles while respecting manual edits and active sessions. Keep management ownership and write gates. |
| Filesystem watcher engine | [0781c61](https://github.com/dbc-hbin/omp-superagent/commit/0781c61), later `75846f2` | Replaced 30-second polling; grew ancestor, symlink, rebind and registration-race handling. Replace the mechanism with OMP's native `pollFile`; retain reconciliation/retry semantics. |
| HEAD stop promise tail | `7f3d6a4`, `3aaea3a`, `f91dc54` | Ordering and stop-failure propagation are real. SDK `Serial` owns sequencing; retain the completion promise consumed by restart. |
| Worker attachment transfer FIFO | `95dbe98` | Original-source attribution, generation and uncertain-delivery rules are real. SDK `Serial` owns ordering; pending/attempted state remains. |
| Worker profile spelling/precedence | [ac32463](https://github.com/dbc-hbin/omp-superagent/commit/ac32463) | Copied native dialect. Replace regex/selection code with public `resolveProfileEnv`. |
| Worker native-profile opt-in and bootstrap | `f6e6080`, `fae0d7a` | Explicit authority and isolation boundaries. Preserve them around SDK normalization. |
| Worker enrollment, reservations, generation seals and late opens | `ac32463`, `197c3c2`, `9560f2d` | Real remote lifecycle/capacity/uncertainty features. Generic process attachment does not provide these facts. Keep them. |
| Remote clean exit and reaping | `065c587`, [256a005](https://github.com/dbc-hbin/omp-superagent/commit/256a005) | Reconnect exact generations and let reaped adapters exit even when persistence is unconfirmed. Preserve. |
| Checkout retirement separate from journal proof | [b69eecf](https://github.com/dbc-hbin/omp-superagent/commit/b69eecf) | Real correction: releasing a verified-dead checkout must not falsely attest to a native session. Preserve. |
| Local residue and capacity reconciliation | `b933798`, `a0fe014` | Local process/socket proof differs from remote generation proof. Do not merge away those distinctions. |
| Rotation versus hibernation | `ee5b9cf`, `94b6072` | New journal versus the same journal is intentional product behavior. Shared machinery already exists; keep separate decisions. |
| Closed stdin while stdout drains | [3121bbc](https://github.com/dbc-hbin/omp-superagent/commit/3121bbc) | Actual bug fix: a late write must not cancel terminal stdout/receipt drain. Preserve. |
| Cold SDK inventory deadline | [16e361b](https://github.com/dbc-hbin/omp-superagent/commit/16e361b) | Bounds the entire cold-daemon request rather than an obsolete inner cutoff. Preserve. |
| Native ownership of ordinary work/model availability | `cd84d6b` | Existing transfer of responsibility to the executing OMP process. Preserve and build on it. |

## Responsibilities now owned by public OMP APIs

### Stock events, entries and RPC parsing

Removed `projection.rs`, `model_journal.rs` and `recovery_journal.rs`,
along with private projection negotiation and the two-path consumers.
Managed attachment still verifies the Host extension identity; it now receives
the unchanged stock event stream. Old attached clients may send a legacy
admission field, but the owner advertises no projection capability.

Model/recovery queries use ordinary `get_entries`, after outstanding
observation persistence. Native errors, protocol-v1 limits, protocol-v2 large
responses and caller correlation remain. The reader retains a short strict
branch proof because the SDK's `SessionEntryIndex.branchView` silently
overwrites duplicate IDs and stops on missing/cyclic ancestry; that is not
sufficient recovery evidence.

[HostChannel](../src/omp/host-protocol.ts) uses public `readRpcInputFrames`
and the stock frame codec. OMP owns UTF-8, record parsing and byte limits.
A tiny stream guard still requires final LF: stock's command reader accepts
EOF-terminated input, whereas an incomplete Host response cannot confirm a
receipt. Caller-owned durable IDs and Host-specific commands remain in the
adapter because public `RpcClient` cannot send them directly.

### One SDK journal interpretation path

Deleted the entire four-file `native-journal/` Rust parser. The Gateway,
owner and worker now share [native-journal.ts](../src/omp/native-journal.ts)
through the existing SDK helper where necessary.

- `sessionHeaderFromPrefix` owns bounded header parsing.
- `visitEntriesFromFileStream` owns full record framing, title slots and JSON.
- A retained descriptor pins the file through validation and SDK reading.
  Positional 16 KiB reads validate exact UTF-8, body BOM placement and final LF.
  The SDK opens `/dev/fd/<fd>` once with the original size as its byte limit.
- Exact device/inode/size/nanosecond timestamp checks reject changed snapshots.
  A missing descriptor-filesystem alias cannot provide persistence proof.
- [native-exit.ts](../src/omp/native-exit.ts) reduces original inline entries
  to the existing run/terminal obligations without loading blobs, spill links
  or just the active branch. The Rust publisher retains authoritative exit
  metadata, its shared 60-second deadline and private atomic receipt publication.

Memory scales with the largest record and outstanding obligations, not the
whole transcript. The connected Mac probe proved that unlinking/replacing the
pathname did not redirect the SDK away from the retained original descriptor.
Mac descriptor offsets are shared, so the preliminary pass is positional and
the visitor runs once. Linux descriptor aliases were inspected in documentation
but were not runtime-tested in this session.

### Frozen preset selection and snapshots

[Host extension](../src/host-extension.ts) delegates validation, complete role
replacement/tombstones, model/auth selection, automatic defaults and effort
precedence to `getModelPreset`, `applyModelPresetOverrides` and
`applyModelPreset`. A nonpersistent `Settings.overlay` keeps native settings
writes session-scoped. The private launch config uses public
`writeFileAtomically`.

The model callback retains `setModelTemporary`, rather than producing a
default-role journal change. The implicit startup preserve-active-model path
suppresses actual model/effort setters while validating and applying its frozen
settings. Existing exact identity/readback and uncertainty holds remain.

[native-presets.ts](../src/omp/native-presets.ts) captures snapshots with
`saveModelPreset(settings.overlay(), "snapshot")`; no persistent preset or
global role is modified by capture.

### Native file polling, queues and profile semantics

[preset-sync.ts](../src/runtime/preset-sync.ts) uses
`@oh-my-pi/pi-natives/file-poll` `pollFile` at OMP's 500 ms cadence.
The custom `fs.watch` engine and `preset-watch-paths.ts` are deleted.
Native polling owns replacement/missing paths and symlink changes.
The adapter retains 150 ms debounce, startup reconciliation, single-flight
sync, bounded retries, lifecycle write gates and disposal.

A 120-second reconciliation also runs while polling is healthy, so
permission-only changes and recovered model availability remain observable.
This is an accepted resource/latency tradeoff, not a speedup claim.

SDK `Serial` replaces the HEAD-stop and result-transfer promise-tail
implementations. Completion failures, pending observations, attempted
attachments and original authority remain explicit domain state.
Worker profile normalization uses SDK `resolveProfileEnv`; refusal messages
remain sanitized.

## Why some structures remain

### Whole owner and local/remote lifecycle

The installed OMP 19.6.0 sources were inspected, not inferred from names:

| SDK surface | Direct replacement limit |
| --- | --- |
| `RpcClient` | Supports custom transports and **has `onPromptResult`**, but allocates internal IDs and keeps generic send/write private. It cannot directly supply arbitrary Host commands and durable caller IDs. |
| `runRpcMode` | Public input selection, fixed stdout, and EOF teardown do not provide a detached reconnectable owner. |
| `AgentSession.subscribe` / `RpcPromptResults` | Events and an exported tracker class do not expose the private, already-running RPC instance's command tracker. |
| `RpcInputDispatcher` | Ordinary abort queues behind compaction; the existing private maintenance interrupt has distinct proven behavior. |
| Daemon `proc.attach` | Live process attachment/fanout merges stdout and stderr and does not supply durable receipt-before-publication while clients are absent, nor worker authority. |

Replacing the whole owner now would recreate substantial raw-wire and authority
handling. The Rust choice is not treated as permanent; no equivalent thin
public adapter was established for this revision. The proven independent
accelerators were removed without claiming an unverified whole-owner rewrite.

Keyed pending/drain maps support restart, hibernation and capacity decisions.
SDK `Serial` replaces FIFO implementation only; it does not replace that
observed state. The SQLite worker lock coordinates existing processes using
a different protocol from an SDK file lock. Strict ESRCH process-identity
checks also remain where a generic PID helper gives EINVAL different meaning.

### Conditional settings writes

At this audit's baseline, [native-settings.ts](../src/omp/native-settings.ts)
used SDK locking/atomic-file utilities around its own YAML editor. Its
conditional decision includes stopped-sync and memory-consent gates.

A disposable-profile counterexample established why a direct Settings setter
is not equivalent:

1. Load empty presets.
2. Simulate an operator inserting `high = fixture/operator` plus an unrelated field.
3. Stage `cfgModelPresets.setEntry(high = fixture/staged)` and flush.

The operator's preset was replaced by `fixture/staged`; the unrelated field
survived. Native CAS captures generation when the setter stages a write, not
when the application made its earlier absent-entry decision. A public
under-lock conditional/accept hook was not found. Keeping this gate preserves
a meaningful established behavior rather than preserving an SDK-avoidance
optimization.

The subsequent SDK transfer removes that YAML editor, path mutation code and
legacy-key migration emulation. Authorized writes now use `Settings.loadIsolated`,
public `writeEntry`/`writeValue`/`unsetGlobalValue`, `flush` and native readback.
OMP owns validation, migration, per-path merge/conflict handling, YAML formatting
and persistence. Its ordinary storage initialization is permitted in the selected
owned profile. Read-only inspection still uses `Settings.loadReadOnly` and never
opens account storage.

Only the conditional staging guard remains: reload and validate consent under
the native file lock, stage the public SDK mutation, then release the guard
before the SDK acquires its own save lock. SDK readback determines which edits
actually persisted. The focused preset/setup consumers verify operator changes
both before staging and before native flush, unrelated settings/account data,
project/overlay refusals, the selected profile and read-only inspection.

## Verification

The final `bash scripts/test-omp.sh --installed` gate completed with **exit 0**.

| Gate | Result |
| --- | --- |
| Release builds and `tsc --noEmit` | Passed |
| Rust HEAD core / Host owner / Gateway | 5 / 39 / 374 passed; 0 failed; 7 existing Gateway environment-dependent ignores |
| Full Bun/native/PTY integration | **3,013 passed, 10 skipped, 0 failed**; 50,441 expectations; 100 files; 545.34 seconds |
| Full runtime suite after delivery-fixture correction | 1,073 passed, 0 failed; 8,353 expectations; 45.03 seconds |
| Full worker-service suite after helper-fixture correction | 39 passed, 0 failed; 234 expectations; 24.84 seconds |
| Journal corpus / actual owner contract | 56 / 2 passed, 0 failed |

The latest stable release selector used unmodified stock OMP **19.6.0**, all six
matching locked SDK packages, and Superkit **0.6.3**. Bun **1.4.4** ran on
Darwin ARM64. Superkit's selected tagged commit is
`a973ea21c7f1372714151b2a7cfaecd5fe993cc0`; its package digest is
`e1e46d202889871750f5bfbe6c90993240a70bcb0e8fecf25d4adb7e49d0f5b6`.
The official latest-release endpoints were checked before validation, and the
production selector checked again during the final run.

The tested source digest, unchanged before and after the gate, is
`4b29d0d597973d4533c2996c19f9d970dd5cfb410557dd467a2191f4147d8685`.
The full log is `.upstream/debloat-sdk-history-20261213/full-ci-verified.log`
(2,788,138 bytes), SHA-256
`cbb8efdf68b6041dd2f616bccbc04672f298e036630a652773cb2524cc6ead2b`.

The ten Bun exclusions are nine opt-in SSH cases and one unsupported-capability
case. The seven Rust ignores need explicit repair fixtures, disposable profiles
and/or restricted networking. They are not counted as passed.
[The verification record](debloat-2026-12-13/sdk-verification.json) contains their
exact names, prior failed attempts, corrections, source reviews, commit-history
metadata and artifact digests.

Targeted checks already passed: the 56-case journal corpus; actual clean and
nonzero child owner contracts; stock Host framing/correlation/EOF tests;
large native recovery/model reads; native preset/model selection; watcher
replacement/symlink/retry behavior; stop/restart sequencing; worker startup
and result attachment ownership. Counts overlap with the full gate.

Candidate issues were fixed before the final gate:

- A whole-history parser candidate was replaced by descriptor-pinned streaming.
- The first streaming candidate exposed six existing BOM cases accepted by
  native parse windows; a small byte-prefix contract guard restored all 56 cases.
- Independent review preserved temporary-model journal semantics in the SDK
  preset callback.
- The first full gate found two stale Rust fixtures: an empty SDK helper and
  a >1 MiB response encoded by a v1 fixture writer. Tests now use the real helper
  and v2 native writer. Both focused cases pass without a production workaround.
- The next full gate exposed three synchronous-delivery assumptions and two
  more worker fixtures using a nonexistent helper. Every negative and positive
  receipt now awaits its actual decoded frame before identity changes or state
  assertions. Worker retirement tests invoke the real SDK helper. The full
  1,073-case runtime suite and 39-case worker-service suite pass after these
  test-only corrections; production behavior did not need a workaround.

No live messenger accounts, external provider turn, deployment or remote branch
update is part of this verification. Full stock events and entries may increase
socket traffic compared with the removed projections; lifecycle verification
now starts short-lived SDK helpers. No performance improvement is claimed.
