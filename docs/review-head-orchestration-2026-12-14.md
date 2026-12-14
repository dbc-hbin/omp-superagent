# HEAD orchestration review — 2026-12-14

Historical snapshot. The AGY proposal and `/engine head` syntax below are
superseded by the [implemented OMP/AGY integration](design/agy-engines.md), which
uses `/head omp` and `/head agy`. The original review is preserved here.

## Scope and status

Implemented on `debloat/moonshot-20261213`, based on commit
`a9637a28b358c96e9fa054d2e782c675ff40a021` in the isolated
`omp-superagent-debloat` worktree. AGY integration is a design, not an installed
runtime. Production was not deployed or restarted.

## Implemented behavior

- Every new ordinary owner request reaches HEAD, including bound-thread replies,
  selected `cwd:` requests and `/new` with a task. Existing persisted placement
  receipts retain their identity; an upgrade does not replay them as new work.
- HEAD explicitly calls `lane_start` or `lane_message` with the original source.
  Bound lanes, historical references and workspace selections provide context;
  they do not automatically dispatch another prompt.
- All lane commentary, changed evidence/waits, tracked decisions and final
  results use the existing HEAD review path. Pending progress is coalesced per
  input. HEAD reports useful changes and results on the original work route.
  Lane execution does not wait for those summaries.
- Instructions request progress at start, meaningful checkpoints, blockers and
  completion. This is event-driven reporting, not a fixed heartbeat. Native
  permissions retain their original authenticated approval cards and scope.
- OMP continues to own native execution, steering, sessions and reconnection.
  Source identity, cancellation, uncertainty and messenger delivery receipts
  remain distinct from native acceptance or completion.

## Regressions found and corrected

| Boundary | Correction and evidence |
| --- | --- |
| Stop in a bound thread | Bare `/stop` prioritizes an ordinary active or pending HEAD request on the same route. It does not cancel unrelated HEAD work. Explicit HEAD/lane controls remain available. Runtime test covers queued and active cases plus duplicate intake. |
| Edited request with an explicit workspace | The admitted workspace survives a same-cwd edit after the original request targets HEAD. Both lane creation and continuation enforce the selected directory. Runtime test includes the physical-message revision. |
| Explicit file returns | Local and remote manager handoffs can return owner-requested files through their original or confirmed child route. Cancelled sources and unrelated routes remain rejected. Store tests cover both locations. |
| Native SSH continuation | The stock-OMP fixture now asks HEAD to call the real advertised `lane_message` tool, waits for HEAD's report and verifies one successful source-bound handoff in the native journal. Memory synchronization and same-session recovery assertions remain intact. |

## SDK findings and AGY design

The [OMP communication investigation](design/omp-agent-communication.md) confirms
native peer messaging exists. Its daemon-wide membership, process addressing and
in-memory delivery are not a replacement for this application's durable,
source-bound assignments. No second IRC transport was added.

The [AGY design](design/agy-engines.md) selects `agy acp` with the official ACP
TypeScript SDK. Role and engine are independent: OMP or AGY may be HEAD, and each
may coordinate OMP or AGY lanes. New lanes default to OMP unless the original
owner explicitly selects AGY. `/engine head omp|agy` is proposed syntax, not a
currently registered command.

OMP HEAD can project an external AGY job through public `ctx.startAgent`. AGY
HEAD first requires moving the existing coordinator out of the OMP-only
extension lifecycle. This keeps one controller and delivery ledger rather than
retaining a hidden second OMP HEAD. Exact session identity, scoped permissions,
engine-switch epochs and uncertain outcomes are specified in the design.

## Verification

The repository's existing full gate, `CARGO_BUILD_JOBS=4 bun run test`, completed
successfully using stock OMP **19.6.0**, Bun **1.4.4** and latest-release Superkit
**0.7.1** (`4d45a1a3323546301fd552462b01ca7379f3366c`). The release installer
reported no error. The gate used its supported GitHub authentication setting.

| Check | Result |
| --- | --- |
| TypeScript, `tsc --noEmit` | Passed |
| Native Host tests | 22 passed, 0 failed |
| Native Gateway tests | 137 passed, 0 failed |
| Bun runtime, storage and native integration tests | 64 passed, 0 failed; 2,449 assertions across 17 files |
| Architecture diagram | Light and dark SVGs rendered and inspected; the updated HEAD routing labels fit without clipping. |
| Whitespace validation | `git diff --check` passed |

The native integrations use real stock OMP and a local SSH worker with a
deterministic provider fixture. No live Discord posting, paid provider request,
or AGY model session was used for this verification. The first full run exposed
the old direct-to-lane assumption in the SSH fixture; the updated end-to-end
HEAD handoff passed in the final full run.

The four modified `src/` files contain 53 added and 53 removed lines in total.
No runtime dependency, broker, daemon, timer or CI job was added. Documentation
and focused regression coverage account for the larger overall diff.

HEAD mediation can add model turns and latency. Coalescing and skipping
speculative workspace lookup for known destinations reduce unnecessary work;
real messenger latency has not been measured for this change. Runtime reporting
also depends on OMP producing progress and HEAD being available to review it.

Production remained on `release/0.2.2` at
`9b831e82b1d773530657f7dc40eecb1fc2b2e719` at the final readback. AGY session
launch, cancellation and switching require implementation and live acceptance
before being described as supported behavior.
