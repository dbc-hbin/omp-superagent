# Discord HEAD label and regression review

## Scope

Baseline: `0fcea454ab8315a2570dfa3af3ca0797de9b9189` on
`debloat/moonshot-20261213`. Work is isolated in
`/Users/hanbinnoh/Documents/omp-superagent-debloat`.

Add only the answer's HEAD engine and model beneath Discord replies, then
review the codebase and recent hybrid/memory/command changes for regressions.
This is a Superstack/Moonshot invariant pass: preserve original request ownership,
native settlement, answer identity, and delivery certainty at their actual boundaries.

## Implementation

- The existing outbox stores optional `answerModel` alongside the immutable answer.
  No extra process, service, model lookup, retry queue, dependency, or CI job is added.
- OMP takes provider/upstream model from the native assistant. Effort comes from
  the observed message or its native journal prefix. Cumulative terminal frames
  reuse a matching observed snapshot; otherwise unknown effort is omitted.
- AGY binds the public native model/thought-level snapshot to public answer text.
  A later configuration change cannot relabel buffered text or a final fallback.
  The public API cannot establish an unreported provider-side fallback.
- Discord uses `-# omp:provider/model-effort` or `-# agy:model-effort` on the
  final text part only. Native card embeds use the final embed footer. Text-file
  fallback uses the visible caption; attachment bytes remain the original answer.
- Labels reserve space inside Discord's text/embed budgets. Literal Markdown,
  Unicode boundaries, code fences, and multipart partial-send certainty are preserved.
- Controls and synthetic notices without native answer metadata do not acquire labels.

## Confirmed defects addressed

| Boundary | Defect | Correction |
| --- | --- | --- |
| AGY management MCP | A request waiting in authorization could survive revocation when the native binding otherwise stayed equal. | Recheck the same capability identity after awaits, before dispatch. |
| AGY image admission | An unsupported image could become an uncertain request despite rejection before native execution, blocking later work. | Check the native image capability before submission; cancel the rejected input and allow later ordinary text. |
| AGY lane completion | A lane with pending work could be marked completed. | Apply the queued/submitted/uncertain-work closure guard. |
| AGY opening/closure | Closure could return before an outstanding session open bound its process. | Await that existing open and close the exact resulting owned child. |
| AGY resume/pause | A delayed resume could overwrite a newer pause. | Recheck pause revision, generation, work state, source and live owner after open; retain the mutation fence. |
| Answer metadata | Buffered text or cumulative terminal replay could acquire a later model/effort label. | Keep metadata with the original public text; reuse exact snapshots or omit unknown effort. |
| Result-file envelope | Adding optional label metadata to a result file without projecting it from SQLite would fail exact envelope reconciliation. | Include the nullable persisted label in the existing claimed-output projection. |
| Documentation | Rendering links pointed at removed test files. | Link current Rust REST and Markdown boundary tests. |

## Review coverage

The review covered controller admission/settlement, native receipts and recovery,
HEAD/lane engine selection, ordinary and bound-thread intake, slash-command
registration/argument choices, Discord output/embeds/attachments, other messenger
adapter changes, dashboard/schedules, outbox identity, AGY ACP lifecycle,
management MCP bindings, Mnemopi recall/retain/activity receipts, OMP native tools,
worker memory, native presets, and recent Host/build/install/release changes.

No additional demonstrated regression was identified in native Mnemopi scoping,
memory-worker lifecycle, worker import receipts, native preset/global-write rules,
cron overlap holds, dashboard projection, or the reviewed messenger command paths.
This records reviewed behavior and observed failures; it is not a proof that all
possible bugs or external-service failures have been eliminated.

## Verification

Latest stable releases were re-resolved from the upstream repositories on
2026-12-14: [OMP v19.6.1](https://github.com/can1357/oh-my-pi/releases/tag/v19.6.1)
and [Superkit v0.7.1](https://github.com/dbc-hbin/omp-superkit/releases/tag/v0.7.1).
Locked OMP SDK packages remain exactly 19.6.1. The final compatibility gate uses
the matching stock CLI and freshly prepares the latest Superkit.

Targeted checks already passed for durable answer metadata and immutable OMP
terminal replay, all four HEAD/lane engine combinations, revoked MCP requests,
AGY image rejection and lifecycle races, native Mnemopi access, Discord REST
payloads and Markdown budgets, and exact result-file envelope reconciliation.
Existing grouped tests are extended; no new test file or CI workflow is required.

Final integrated gate: `bash scripts/test-omp.sh --installed`, using stock
`OMP_TEST_COMMAND=["/tmp/omp-hybrid.ZL1awX/stock-19.6.1/omp"]`.
It exited **0** in 105.286 seconds, including native builds and latest-Superkit
preparation. Superkit resolved to revision
`4d45a1a3323546301fd552462b01ca7379f3366c`.

| Gate | Result |
| --- | --- |
| TypeScript `tsc --noEmit` | Passed |
| Rust Host owner | 22 passed, 0 failed |
| Rust Gateway | 138 passed, 0 failed |
| Bun suite, including native OMP/ACP/Mnemopi/SSH/setup proofs | 79 passed, 0 failed; 2,798 assertions |
| Diff whitespace check | Passed |

The native runtime fixture verifies actual SDK reply labels, a separate lane's
model change, Store reopen, and a reply completed while the controller was
detached. SDK-created journal entries verify effort prefix capture, an empty
terminal tail after an effort change, and a native null-level clear. These are
behavior assertions inside the existing scenarios, not new parallel test layers.

Evidence: `final-gate.log` and `final-gate-result.json` in the exported review
bundle. Discord's subtext syntax follows its
[official Markdown reference](https://support.discord.com/hc/en-us/articles/210298617-Markdown-Text-101-Chat-Formatting-Bold-Italic-Underline).

## Operational boundary

Tests use isolated native processes, local provider/ACP fixtures, and messenger
HTTP fixtures. They establish SDK, controller, persistence and transport behavior;
they do not establish live AGY-provider or Discord-account behavior. No live
messages, production service restarts, deployment, push, or merge are performed.
The production checkout and its running configuration are outside this change.
