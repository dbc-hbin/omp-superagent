# Discord HEAD/lane labels and AGY Superkit extraction

## Scope and baseline

Worktree: `/Users/hanbinnoh/Documents/omp-superagent-debloat`.
Branch: `debloat/moonshot-20261213`.
Baseline: `9ce30bbc80d33248c497068b69cbe7f37adc1272`.
Implementation commit: `78f4a41` (`feat(discord): show bound lane model beside HEAD`).

This change implements the requested Discord labels and records a design for a
separate `agy-superkit` repository. It does not implement or install that plugin.
The preceding HEAD-footer/regression review remains a separate historical record.

## Implemented behavior

| Destination | Visible small text |
| --- | --- |
| Channel | `head) agy:gemini-4-neon-high` |
| Thread bound to a lane | `head) agy:gemini-4-neon-high ▪︎ lane) omp:openai-codex/gpt-6.3-astra-high` |

Both engines work in either role. HEAD identifies the native model that produced
the answer. Lane identifies the last verified native selection of the lane bound
to the exact destination when that output enters the existing outbox.

- `Lane.modelLabel` is informational. Existing OMP state/attachment reads and AGY
  public configuration events populate it; no extra RPC, polling timer, process,
  SDK dependency, model call or execution owner is introduced.
- Generation, session and model/preset changes invalidate the observation.
  A native setter clears it before mutation; verified readback restores it.
- `Store.queueOutput()` freezes optional `laneModel` only on the first insertion
  of a HEAD answer to a bound Discord thread. Exact route identity includes the
  original account, authority, conversation, thread and logical topic.
- Channels, unbound threads and unknown lane selections do not borrow another
  lane's label. Unknown HEAD metadata is not invented for controls/status notices.
- Reopening the Store, retrying an existing output ID, or changing either model
  cannot rewrite already-queued metadata. Existing rows migrate with nullable
  `lane_model`; older outputs are not backfilled from current state.
- The Rust adapter renders small Discord subtext on only the last text part.
  Cards use the last native embed footer; attachment fallbacks use their caption.
  The combined label participates in text and embed limits, and original file
  bytes and multipart delivery certainty remain unchanged.
- Result-file delivery projects the same persisted label fields before exact
  envelope comparison.

Implementation references:
[Store](../src/storage/store.ts),
[OMP runtime](../src/runtime/controller.ts),
[AGY runtime](../src/runtime/agy.ts),
[Discord output](../gateway/src/discord/outputs.rs), and
[messaging contract](design/messaging.md).

## Verification

On 2026-12-14, the compatibility gate resolved stock OMP **19.6.1** and Superkit
**v0.7.1**, revision `4d45a1a3323546301fd552462b01ca7379f3366c`.
The locked OMP SDK matches that CLI. Installed AGY **1.5.30** was inspected using
version/help for the extraction design; no live provider-backed AGY task was run.

Final command:

```sh
OMP_TEST_COMMAND='["/tmp/omp-hybrid.ZL1awX/stock-19.6.1/omp"]' \
  bash scripts/test-omp.sh --installed
```

| Gate | Result |
| --- | --- |
| Native builds and latest-Superkit preparation | Passed |
| TypeScript `tsc --noEmit` | Passed |
| Rust Host owner | 22 passed, 0 failed |
| Rust Gateway | 138 passed, 0 failed |
| Bun integration suite | 79 passed, 0 failed; 2,808 assertions |
| Diff whitespace check | Passed |

The complete gate exited **0** in **105.451 seconds**. Evidence is exported as
`final-gate.log` and `final-gate-result.json`.

Existing test groups cover all four HEAD/lane engine combinations, exact-route
selection, channel/unbound-thread exclusion, Store reopen, immutable duplicate
outputs, native SDK lane model changes, Unicode/fence/length boundaries,
final-part placement, native embeds, attachments, and result-file reconciliation.
No test file or CI workflow was added.

Independent review found no further correctness issue in the implemented
route snapshot and native invalidation paths. A separate AGY contract review
confirmed the extraction design's API boundaries and clarified that native
children must not gain HEAD management authority through inherited catalogs.

Tests use isolated native processes, local provider/ACP fixtures and Discord HTTP
fixtures. They establish the source, persistence and outbound payload contracts;
they do not claim visual inspection in a live Discord client or a live provider
run of the proposed AGY plugin.

## AGY design boundary

The complete extraction inventory, native hook mapping, code-mode limitations,
repository layout and implementation acceptance plan are in
[AGY Superkit extraction design](design/agy-superkit.md).

The design retains 55 skills and 24 principle references, preserves six generic
SUPER workflows through their existing skill entries, and excludes 24
model-prompt subtree files plus model-dependent request/edit behavior elsewhere.
Native AGY owns discovery, agents, goals, tool execution and MCP discovery.
Exact OMP branch/catalog semantics and arbitrary-tool Eval parity are explicit
unverified capability boundaries, not silently emulated runtime features.

No production service was restarted, no live Discord message was sent, and no
repository was published, pushed or merged.
