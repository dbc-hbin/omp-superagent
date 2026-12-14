# Gateway-owned coordinator and OMP/AGY hybrid

Date: 2026-12-14 (Asia/Seoul)
Worktree: `/Users/hanbinnoh/Documents/omp-superagent-debloat`
Branch: `debloat/moonshot-20261213`
Implementation baseline: `70848579f119943b255ceb55d5bad56d9aa2c2b8`

This is the historical hybrid implementation record. The later
[AGY memory review](review-agy-memory-2026-12-14.md) supersedes its free-form
`/head` behavior and AGY memory limitation; the current design is
[AGY engines](design/agy-engines.md).

## Delivered behavior

The Gateway owns one coordinator independently of the native HEAD process.
`/head omp` and `/head agy` switch that HEAD at an idle boundary. Existing
lanes keep their engine, native session, generation, workspace, and running work.
`/head <request>` remains ordinary HEAD input; its spaces and line breaks
are preserved. Discord registers autocomplete for the two engine values without
turning the free-form request option into a closed choice list.

All four combinations are implemented and covered by the grouped runtime test:
OMP HEAD / OMP lane, OMP HEAD / AGY lane, AGY HEAD / OMP lane, and AGY HEAD / AGY
lane. New lanes default to OMP. AGY requires an explicit original owner request;
quoted, fenced, negative, and derived instructions do not select it.

The owner talks to HEAD in lane threads too. Lane checkpoints and results enter
the existing report queue; HEAD delivers the user-facing response. Existing
output, approval, attachment, scheduling, and route receipts are reused.

## Ownership and SDK boundaries

| Responsibility | Implementation |
| --- | --- |
| Coordinator process, parent lease, exact exit, engine transition | `gateway/src/lifecycle/coordinator.rs` |
| One application Store and Superagent lifetime | `src/coordinator.ts` |
| OMP native hooks and coordinator calls | `src/extension.ts` |
| Shared management tools and authenticated MCP bridge | `src/head-tools.ts`, `src/gateway/coordinator-tools.ts` |
| Native OMP models, presets, memory, quota and owned jobs | `src/gateway/coordinator-native.ts`, `src/omp/head-services.ts` |
| AGY native process and ACP session operations | `src/engines/agy.ts` |
| AGY binding to existing input/approval/result receipts | `src/runtime/agy.ts` |
| Routing, lane coordination and engine controls | `src/runtime/controller.ts` |

The OMP extension no longer constructs or stops the application controller or
its Store. The native HEAD can retire while the coordinator and its Gateway
event connection survive. Native OMP service callbacks use the Host priority
control route, avoiding a callback waiting behind the prompt that invoked it.

AGY runs through the public `agy acp --process-per-session` interface and
`@agentclientprotocol/sdk`. Management tools use the official MCP SDK and the
same coordinator handlers as OMP. The driver uses the OMP utility SDK's timeout
primitive. Unsupported experimental agent-profile and system-prompt options
were removed from the integration.

AGY HEAD authority is bound to the current engine epoch and actual ACP
conversation. Native MCP conversation/root-conversation metadata must both
match that session. Child, stale, absent, or argument-forged identities cannot
mutate the coordinator. MCP initialization exposes the packaged HEAD role;
there is no hidden OMP HEAD while AGY is selected.

## Continuity and recovery

Each engine keeps its own native conversation ID. Returning to OMP resumes the
recorded OMP session. Returning to AGY requests the recorded AGY session through
the advertised resume/load capability; an unexpected replacement identity is
rejected.

A first owner turn after an engine change can receive the latest six completed,
actually sent owner/HEAD exchanges from that exact route and logical topic.
Each side is capped at 1,000 Unicode characters. This reads existing receipts
and adds no transcript table or memory service. It runs only when the latest
included answer came from the other engine. History is inert context, never new
authority or a replay instruction; uncertain, unsent, control, and internal
inputs are excluded. Full native journals remain with their engines.

Prompt admission is persisted before ACP submission. A lost terminal response
holds the existing request as uncertain rather than replaying it. An explicit
resolution closes the uncertainty and reconnects the exact native session;
it does not claim that an external effect succeeded or failed.

Model/effort controls use advertised native configuration options. Initial
explicit AGY model selection is confirmed before any prompt. A lost setting
acknowledgment triggers exact-session readback; the same source never repeats
its mutation. Only a fresh authorized selection may issue a new choice.
Successful explicit lane configuration releases the controller's blocked state.

Permission cards retain original route/session/turn/source identity. Cancellation,
process exit and restart retire their authority, and late answers cannot revive
cancelled work. Idle AGY processes release through the existing host budget and
idle timer, preserving interrupted status when a configuration hold remains.

## Confirmed defects corrected during implementation

- Primitive native service data was being converted to an empty object. The
  coordinator now returns the native payload, preserving quota/job booleans
  and other non-object results.
- OMP reattachment after native lifecycle changes now restores initialization,
  UI reconciliation, readiness and the current native owner.
- AGY configuration notifications no longer overwrite a running lane with an
  idle state. Idle release no longer overwrites an unresolved configuration hold.
- Ordinary AGY HEAD permission creation uses the correct original routing
  contract instead of the topic-only approval owner field.
- Failed initial AGY model selection remains unsubmitted and recoverable
  through a new explicit model choice.
- AGY status reports the actual AGY session/model instead of an unavailable OMP
  session, and uncertainty guidance follows the active engine.
- OMP 19.6.1 changed preset semantics and removed the old override API.
  Native preset preview now owns inheritance, explicit null unsets and config
  precedence; effective snapshots retain complete role/model readback.
  Named selections are recorded with native `setModelPreset`.
- The real restart test caught an unnamed startup settings snapshot being
  rejected by the new named-preset validation. Unnamed restoration now retains
  its native preset identity without inventing a named selection.

## Verification

Final matched versions:

| Component | Verified version |
| --- | --- |
| Stock OMP CLI and all five OMP SDK packages | 19.6.1 |
| Superkit | 0.7.1, revision `4d45a1a3323546301fd552462b01ca7379f3366c` |
| Native AGY inspected and exercised | 1.5.30 |
| ACP SDK | 2.15.0 |
| MCP SDK | 1.32.2 |
| Bun | 1.4.4 |

The stock OMP darwin-arm64 asset was checked against its official SHA256SUMS:
`3c29857a594fd5ebbc56520ca95e6d3ee6f2265733b3d557706e7f19e047a190`.

The final repository gate exited **0**:

- TypeScript check passed.
- Host Rust: **22 passed, 0 failed**.
- Gateway Rust: **138 passed, 0 failed**.
- Bun: **76 passed, 0 failed**, **2,678 expectations**, 21 files.
- Actual native Gateway busy-stop refusal and restart of the original OMP
  session passed, including exact old coordinator/native exits.
- Actual loopback SSH worker memory import passed across cold reopen and a
  changed Git revision.

The final command reused the verified stock asset under its canonical `omp`
name and ran the existing installed-input gate, which still checks the latest
release and matching SDK pins and prepares the current Superkit:

```sh
OMP_TEST_COMMAND='["/tmp/omp-hybrid.ZL1awX/stock-19.6.1/omp"]' \
  bash scripts/test-omp.sh --installed
```

The name matters to this existing SSH fixture: its enrolled worker discovers
`omp` on PATH. An earlier run used the platform-suffixed asset name and
therefore discovered an older global CLI on the worker. Its actual extension
export mismatch was diagnosed from the worker log; no product fallback or
weakened test was introduced.

### Real native engine transition

A separate isolated release-Gateway proof used stock OMP 19.6.1 and native AGY
1.5.30 for OMP → AGY → OMP. Gateway and coordinator PIDs stayed the same;
HEAD epochs advanced 0 → 1 → 2. The old OMP process exited with native
persistence/observation flush confirmed. The returning OMP process reused the
exact original native session. AGY's root, session worker, and MCP child all
exited. Exactly two control replies were delivered to the fixture.

This proof submitted no AGY model prompt or tool work and made zero OMP provider
requests. An isolated-HOME attempt first proved preparation refusal preserves
OMP when AGY reports authentication required. The successful attempt let only
the AGY executable read its existing authentication from the original HOME;
no login, credential copying, or global configuration edit occurred.

The four-combination workload tests use controlled transports, while the
engine-switch lifecycle above uses the actual native binaries. Earlier tiny
native ACP/MCP diagnostics checked initialization and root-conversation
metadata. These checks do not establish end-to-end reliability for every live
provider, model, account or messenger deployment.

## Supported limits

- AGY lanes are local. Managed SSH lanes remain OMP.
- AGY model and effort choices come from that session's advertised options.
  OMP presets, fast tiers, manual compaction and messenger `/restart` remain
  OMP-specific controls.
- AGY HEAD uses operator stop/start after work settles to reopen its saved
  conversation. Active or uncertain AGY work prevents a restart that could
  not preserve it.
- AGY account quota/context measurements absent from ACP remain explicitly
  unknown in status/dashboard.
- AGY result attachments use the existing source-bound snapshot/staging/output
  pipeline, with an ACP receipt rather than a fabricated OMP journal path.
- Restricted internal PR/failure notices use the existing deterministic report
  path, and internal lane questions escalate their original card. They do not
  authorize an unrestricted AGY tool turn.
- OMP's native memory service remains OMP-owned. While HEAD is AGY it is not
  emulated or accessed by launching another HEAD.

## Delivery scope

Code, tests and current English/Korean documentation are updated in the isolated
worktree. No live Discord command registration, message delivery, production
restart, deployment, push or merge was performed. The production checkout at
`/Users/hanbinnoh/Documents/omp-superagent` remained clean at
`9b831e82b1d773530657f7dc40eecb1fc2b2e719`.

Private test evidence is under `/tmp/omp-hybrid.ZL1awX`; owned successful
fixtures exited and were removed. The final patch and review are exported
with the local implementation commit.

Public interface references:
[AGY ACP](https://antigravity.google/docs/cli/acp/),
[ACP TypeScript SDK](https://agentclientprotocol.com/libraries/typescript),
[AGY changelog](https://antigravity.google/docs/changelog/?tab=cli).
