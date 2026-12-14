# Structural consolidation of SDK helpers and delivery outcomes

Historical snapshot through `e9b3cc8`. The subsequent
[SDK history audit and migration](debloat-sdk-history-2026-12-13.md) replaces
the preset and simple FIFO decisions below with verified public-SDK adapters
and records the current cumulative counts.

Base: `5db5ce9fb08e129c96f6a4547a51d6d8ce523aed`.
Worktree: `/Users/hanbinnoh/Documents/omp-superagent-debloat`.
Branch: `debloat/moonshot-20261213`. Date: 2026-12-13.

## Result

This phase removes **98 net source lines**, including new verification code.
The source count is **179,527**, down **9,857 lines (5.2048%)** from the
original 189,384-line baseline. The 50% target remains unmet; **84,835 more
lines** would need to be removed. Charging the previous 149-line executable
JSON contract corpus gives a conservative cumulative **5.1261%** reduction.

The improvement is one implementation for each of three responsibilities:

| Responsibility | Previous structure | Current structure |
| --- | --- | --- |
| SDK helper process lifetime | Separate ordinary-capture and two-phase launch process handling | One `HelperProcess` owns the child, pipes, output bounds, exit check and failure cleanup |
| Verified-sleep command generation | Rust flag shortcut plus stock SDK command generation | Stock SDK `head-resume-command` for all resume modes |
| Gateway delivery error | `EffectError`, a duplicate `Fault`, and conversions between them | `EffectError` throughout adapters and server; wire serialization stays at the boundary |

Counts and source digests are in
[structure-source-counts.json](debloat-2026-12-13/structure-source-counts.json).
Source moves, formatting and documentation receive no reduction credit.

## Helper lifetime and SDK resume

`stock_ops.rs` owns the shared process implementation. `host_launch.rs`
retains the two-phase discovery/manifest protocol. A buffered stdout reader
carries bytes across that boundary, replacing the launcher's separate leftover
buffer and repeated completion/error handling.

Discovery and preparation keep separate deadlines and byte budgets. Consumed
diagnostics and prefetched bytes count toward discovery's limit. An oversized
unterminated line is bounded before a delimiter arrives. Discovery-only mode
waits for the direct child rather than inherited stdout/stderr EOF. Preparation
drains stdout while writing stdin. Cancellation retains `kill_on_drop`;
explicit failure cleanup uses the original deadline.

The Rust sleep shortcut and its private list of stock selection/session flags
are removed. The existing SDK helper parses stock options and preserves exact
model, effort, service tier and profile semantics. Automatic wake still passes
`checkJournal: false`, explicit startup from an operator-stopped checkpoint
uses `checkJournal: true`, and rotation uses `rotationOnly: true`.
The extra SDK helper invocation on ordinary wake is an accepted resource/latency
tradeoff; no performance improvement is claimed.

Unused inventory manifest metadata and the shortcut's unused effort accessor
are also removed. This slice removes 97 lines, including its test adjustment.

## One delivery-error representation

The adapter and server now use the same `EffectError` value. Both the duplicate
structure and its temporary compatibility alias are gone; callers no longer
copy or convert identical message/certainty/retry fields.

The wire boundary still distinguishes authority rejection, contextualized
effect errors and sanitized generic failures. Platform-specific certainty
classifiers, receipt identities, cancellation, retry decisions and persisted
effect outcomes are unchanged. Retry values remain `Option<u64>` and use the
same JSON serialization.

The focused four-case wire test covers contextualized rejected/uncertain
errors, retry-field presence/absence, authority rejection and suppression of
private generic details. It uses a 321 ms retry hint, not a numeric-boundary
test. Unchanged types and serialization establish numeric-domain preservation.
Production code decreases by 29 lines and tests add 28: net one line removed.

## Structural alternatives inspected

The installed SDK was inspected directly before rejecting broader substitutions.
These limits concern direct substitutions in this revision, not the feasibility
of a future redesigned public interface.

| Candidate | Current primary-source evidence | Required behavior not supplied by a direct replacement |
| --- | --- | --- |
| Replace `HostChannel` with stock `RpcClient` | `modes/rpc/rpc-client.ts`: private `#send`/`#writeFrame`; filtered public event listeners | Host-specific commands, persisted caller IDs and arbitrary Host frames |
| Replace the Rust owner with `AgentSession.subscribe`/`runRpcMode` | `rpc-mode.ts`: fixed stdout and EOF teardown; `rpc-prompt-results.ts`: command-correlated output tracker | Client detach without native exit and durable completion proof before publication |
| Replace the owner with daemon `proc.attach` | `daemon/units.ts`: current-tunnel fanout; stdout and stderr share the forwarding callback | Pure RPC bytes and completion evidence retained while clients are absent |
| Replace frozen session preset handling with `applyModelPreset` | `config/model-presets.ts`: named lookup, settings writes and live model switch | Frozen snapshots in a session-only overlay, including preserve-active-model behavior |

These files are under the tested
`node_modules/@oh-my-pi/pi-coding-agent/src/`; exact symbol locations are in
the verification record. No SDK files were modified.

The controller's local/remote residency rules and worker placement were also
traced. Local socket/process evidence, remote generation seals, confirmed
native exits, workspace identity and uncertain submissions are different facts.
A generic local/remote facade would relocate those checks without removing their
responsibility. Rotation/hibernation already share durable plan and launch
machinery while preserving new-journal versus same-journal behavior.

The SDK's `Serial` primitive does not expose the controller's required pending,
drain, keyed ownership or single-flight observations. Replacing a promise tail
while adding that state back would not simplify the owner. No speculative
framework or second execution engine was added.

## Verification

| Gate | Result |
| --- | --- |
| `bash scripts/test-omp.sh --installed` | Exit 0; release builds, typecheck, Rust and full Bun/native/PTY integration |
| Full Bun | 3,007 passed; 10 skipped; 0 failed; 50,433 expectations; 522.48 s |
| Rust head-core / owner / Gateway | 5 / 42 / 377 passed; 0 failed; 7 Gateway environment-dependent ignores |
| Targeted helper process and launch | 9 passed; 0 failed; 2.04 s |
| Targeted server and delivery errors | 25 passed; 0 failed; 1 existing repair integration ignore; 2.04 s |

The unchanged Bun exclusions are nine opt-in SSH cases and one unsupported-OMP
capability case. The native ignores require explicit repair fixture paths,
disposable profiles and/or restricted networking. They are not counted as
passed by those gates.

The full log is `.upstream/debloat-structure-20261213/full-ci.log`
(2,789,557 bytes), SHA-256
`3bdc81718c84ebd4e38ae1ddf3248e42804d5e7817d57b84748129283e664d54`. The tested source digest is
`2571839a5b9fe6ee5f89abc327d9318126fd39f752ea9a2eb72570417a43f5d9`.

Required verification uses the latest stable OMP **19.6.0**, matching all six
locked SDK packages, and Superkit **0.6.3**, with Bun **1.4.4** on Darwin ARM64.
Official latest releases were checked again before this gate. The design
overview's stale SDK version was corrected to match the actual manifest.

Independent reviews found no blocker in the shared helper and final five-file
error migration. The native/Bun counts overlap and are not a unique combined
test total. Environment-dependent exclusions are retained explicitly in
[structure-verification.json](debloat-2026-12-13/structure-verification.json).

The checks use local fixtures and stock native processes, not live messenger
accounts or a complete external-provider voice call. The work is confined to
the existing branch; no live installation or remote branch was changed.
