# OMP and Antigravity engines

Implementation reference, updated 2026-12-14. This describes the code and the
version-matched verification recorded below. It is not a deployment record or
a claim that live AGY account recovery has been verified.

## Ownership

Engine and role are separate: `engine = omp | agy`, `role = head | lane`.
All four combinations use one coordinator and the existing coordination store.
Selecting a Google model inside OMP still selects an OMP model; AGY runs the
installed Antigravity CLI.

| Component | Owns | Implementation |
| --- | --- | --- |
| Rust Gateway | Messenger connections, durable ingress, the coordinator child and native OMP HEAD lifecycle | [Lifecycle](../../gateway/src/lifecycle.rs), [coordinator supervision](../../gateway/src/lifecycle/coordinator.rs) |
| Bun coordinator | One `Store`/`Superagent`, source and lane bindings, permissions, schedules, engine selection and messenger delivery | [Entrypoint](../../src/coordinator.ts), [runtime](../../src/runtime/controller.ts) |
| OMP | Native sessions, tools, authentication, goals, children and execution journals | [Host client](../../src/omp/host.ts), [native extension](../../src/host-extension.ts) |
| AGY | Native conversations, tools, authentication, model execution and ACP session state | [ACP driver](../../src/engines/agy.ts), [receipt integration](../../src/runtime/agy.ts) |
| HEAD management bridge | The same management handlers for either current HEAD engine | [Tool definitions](../../src/head-tools.ts), [private bridge and MCP server](../../src/gateway/coordinator-tools.ts) |

Gateway starts one Bun child with the exact configuration snapshot and retains
its parent pipe. The coordinator authenticates its parent/configuration and owns
`stateDir/run/coordinator.sock`. Its PID differs from native HEAD's PID.
The OMP [extension](../../src/extension.ts) contains native hooks and management
tool clients; it neither creates the controller nor owns the application Store.

OMP lanes keep their independent native Host owners. AGY processes belong to the
coordinator, so changing HEAD does not move lane execution into the departing
HEAD process. AGY HEAD does not launch a hidden OMP HEAD. OMP native IRC remains
an OMP facility; cross-engine reports and steering use the shared coordinator.

## Commands and placement

| Owner action | Behavior |
| --- | --- |
| `/head omp` or `/head agy` | Queue a HEAD engine change until the current HEAD is idle and its work is unambiguous |
| `/reset` | Stop the current AGY HEAD turn and start a fresh conversation without restarting the Gateway or its lanes. OMP HEAD refuses this command. |
| Ordinary owner message | Send work to HEAD with its original whitespace; no `/head` prefix |
| Ordinary message in a lane thread | Reach HEAD, which can steer the bound lane and report its progress |
| New lane with no engine selection | Use OMP, whichever engine HEAD uses |
| Explicit original-owner AGY lane request | Permit `lane_start` with `engine: "agy"` |
| Existing lane follow-up | Keep that lane's engine, native session, workspace and original source binding |

Discord registers a required `engine` option with native `omp` and `agy`
choices. Bare `/head`, arbitrary arguments and obsolete `text` payloads are
rejected without a model turn. Ordinary request whitespace remains intact.
Slack uses its existing `!` command spelling. See
[command parsing](../../src/runtime/head-commands.ts) and
[Discord registration](../../gateway/src/discord/commands.rs).

For example, the owner can ask, "Use AGY in a new lane to investigate the login failure."
The current HEAD interprets the original request and selects `engine: "agy"` in
`lane_start` for that source. If the choice is unclear, HEAD asks the owner.
The optional `engine: agy` line goes after any `/new` and `cwd:` headers and
before the task. A hint alone cannot authorize a selection. Neither can a
question about AGY, a quote, a report, or an attachment. An unavailable
explicit AGY selection never falls back to OMP.

AGY lanes are local in this implementation. SSH workers remain OMP-only.
OMP workflows and model presets retain their OMP semantics; they are not
translated into AGY prompts or configuration.

## Native ACP and SDK responsibilities

The application pins `@agentclientprotocol/sdk` 2.15.0 and
`@modelcontextprotocol/sdk` 1.32.2 in [package.json](../../package.json).
The ACP SDK owns framing, typed request dispatch and connection lifecycle.
The coordinator starts `agy acp --process-per-session --dangerously-skip-permissions` and negotiates
ACP v1 capabilities. CLI authentication remains in AGY's native login flow.
See the public [CLI ACP guide][acp-cli] and [TypeScript SDK][acp-sdk].

For each managed launch, the coordinator selects an immutable AGY Superkit
release and derives a scoped native workspace for ACP and MCP. The release
files stay unchanged. AGY uses native file and command tools directly and
calls MCP tools through the session. Neither route requires the optional
Python workflow helpers. `/code-mode` remains available for local data
processing and parallel work.

The [driver](../../src/engines/agy.ts) opens one exact native session, sends
admitted prompts, steers a busy turn, collects public assistant updates, forwards
native permissions, cancels, selects advertised options and closes its child.
It requests the saved session ID through `session/resume` when advertised,
otherwise `session/load`. History emitted while opening is not a new reply.

The [AGY runtime adapter](../../src/runtime/agy.ts) binds those events to the
existing pending/submitted/uncertain inputs, source routes and approval records.
It records native session IDs and terminal acknowledgements; it does not create
an OMP journal or invent an OMP prompt receipt. Native thought updates do not
become messenger output. For a direct owner task, AGY HEAD opens with one short
sentence describing the request. Discord can receive that public line once when
the first tool, permission request or plan confirms work has started. It stays
subject to the existing progress expiry checks. Discord suppresses later updates
and sends the settled answer separately. Immediate answers need no preface.
Tool status updates do not split an assistant answer.
Lane checkpoints and results reach HEAD in English. The resolved owner route,
not the lane's workspace thread, determines whether progress goes to Discord.
Other messengers keep public progress updates.

AGY HEAD also exposes `result_attach` through the same management bridge. The
original owner's attachment directive, source, current ACP session, generation
and native tool-call receipt bind the request. The existing
[attachment staging and delivery path](../../src/runtime/result-attachments.ts)
snapshots and delivers the authorized file; an AGY attachment has no fabricated
OMP `sessionFile`.

## Management authority and permissions

OMP calls the private coordinator socket using the exact native root PID,
session ID and current HEAD epoch. Each AGY root receives a separate, revocable
MCP capability bound to its target and generation. HEAD receives management and
memory tools; lanes receive only `memory_status`, `memory_search`, and
`memory_read`, with no HEAD management role.

AGY's MCP request metadata must satisfy both for its bound HEAD or lane:

- `_meta["antigravity.google/conversation_id"]` equals the bound active ACP session.
- `_meta["antigravity.google/root_conversation_id"]` equals that same session.

The bridge reads these values from protocol metadata outside tool arguments.
It rejects absent metadata, a native child conversation, an old session or a
revoked epoch before dispatching the shared management handler. Native children
therefore cannot obtain HEAD authority by supplying an owner ID in their text.
The installed CLI's public `agy changelog`, release 1.4.4, documents the root
conversation metadata for nested subagents; the
[public changelog][agy-changelog] is the corresponding release source.

Superagent enables automatic tool approval for its AGY HEAD and lane processes
without changing global AGY settings. If ACP still requests permission for a
current tool call, the coordinator selects the offered `allow_once` option once
per turn and tool call. It cancels duplicates and requests without that option.
It never sends the tool title to a messenger as an approval card. Either HEAD
engine can retire old cards without replay. This does not grant MCP
authority, resolve owner decisions or change OMP approvals.

Both engines use `cron_create`, `cron_manage` and `pr_intake_mode` on the
original owner's request. A staged [schedule or PR policy change](execution.md#scheduled-work-and-pr-observation)
requires successful native completion. Refusal, cancellation and reaching
the request or token limit do not count as success. The coordinator reports
the result. HEAD must not repeat the request or claim success prematurely.

ACP does not provide this integration with OMP's per-turn native tool veto.
Restricted internal PR/failure observations therefore use the existing
deterministic report output, and internal lane questions escalate the original
permission/decision card. Those observation-only sources do not launch an
unrestricted AGY turn. Ordinary owner work and normal lane progress/result
conversation continue through AGY. See `dispatchAgy` in the
[controller](../../src/runtime/controller.ts).

## Engine switching and recovery

The controller reserves a durable switch intent and a new HEAD epoch. It
prepares AGY before retiring OMP, then calls Gateway's authenticated
`/head/engine` endpoint. Gateway proves old OMP ownership and shutdown, preserves
its exact session identity, and launches or attaches OMP only when OMP is selected.
The coordinator's event connection survives native HEAD retirement.

`main:sessionId` and `main:generation` identify the current HEAD. Separate
`head:omp:sessionId` and `head:agy:sessionId` preserve each engine's conversation;
`main:sessionFile` remains strictly an OMP journal path. Lanes retain their
existing engine, native session, generation and workspace across a HEAD switch.

Only a new owner `/reset` can replace the AGY conversation. The coordinator
records the request before stopping work, verifies native cancellation and
process exit, then opens a new ACP session. It commits the new session ID,
epoch, history boundary and reply together. Failure keeps the old binding.
An exit timeout keeps the process slot occupied but unavailable until exit is
confirmed. Reattachment must use the recorded session. Reset withdraws earlier
queued chat, not lane reports, schedules or watches. It does not advance the
global HEAD stop boundary or release an existing hold.
The prior conversation and shared memory remain available. The automatic
cross-engine excerpt excludes exchanges before the reset.

When the latest prior answer in the same route came from the other HEAD engine,
the next owner request includes up to six canonical owner–HEAD exchanges from
the existing Store: only completed requests with successfully sent answers,
with each side limited to 1,000 Unicode characters. The exact conversation/topic
binding is retained, and the excerpt is marked as untrusted historical context.
Full native journals remain engine-owned; this uses no additional memory database.

Only a definite rejection before native state changes permits restoring the
old epoch. A lost response or failure after effects retains the transition for
reconciliation. Neither a reconnect nor a resumed conversation replays an
uncertain prompt, repeats an engine switch or establishes that an external
effect did not occur. A cancellation acknowledgement is also distinct from a
confirmed native terminal result and exact process exit.

Gateway owns native OMP rotation and hibernation. The surviving coordinator
reattaches to the published generation, reconciles native state and reannounces
readiness through its existing Gateway event client.

An enabled Discord owner-DM release selection can replace an idle AGY HEAD.
The Gateway checks its owned coordinator and the ACP child PID, session ID,
model and thought level. Before shutdown, the staged runner checks that it
can find the AGY executable and validate the installed AGY Superkit without
installing anything or opening another session. The successor reopens the same session with ACP
resume or load. An OMP socket, journal or preset is not an AGY credential.
The release becomes the default only after the replacement confirms that
selection. No engine switch or model turn is part of the update.

Typed `/restart` uses the same idle, ownership and selection checks for AGY
without selecting a release. The runner checks the installed AGY executable
and profile before shutdown. Active or unresolved AGY work holds the restart.
The replacement coordinator must confirm the recorded ACP process, session and
selection before clearing the restart fence. Losing a parent pipe closes coordinator-owned AGY
processes and leaves unconfirmed admissions uncertain. Independent OMP lane
Hosts retain their own process custody.

## Shared Mnemopi memory

The coordinator opens the configured HEAD profile's native Mnemopi banks through
the public [OMP SDK adapter](../../src/omp/agy-memory.ts). `loadMnemopiConfig` owns
database paths and retain/recall scoping; `openBank` owns storage and indexing.
No OMP AgentSession, additional HEAD, memory database schema or auth owner is
created. AGY lane cwd and native session remain source provenance, not a way to
select another database or widen the configured bank scope.

Managed AGY HEAD and lanes receive `memory_status`, `memory_search(query)`, and
`memory_read(id)` through the existing private MCP bridge. Lane capabilities
contain only these read tools. Both native conversation IDs must match the
current target/generation, and ownership is checked again after an async read.
OMP continues to use its native memory tools against the same configured banks.

The existing coordination receipts supply automatic AGY activity observations:
the admitted request, target/workspace/session/model, observed input outcome and
recorded public answer or untrusted lane report. Missing native terminal proof
is explicit; native turn end is not verified acceptance or messenger delivery.
Long request/result text is bounded and marked when truncated. Cancelled and
uncertain work stays labelled as such.

The [AGY runtime](../../src/runtime/agy.ts) drains this history in the background
using the existing pump. A receipt identifies the original input, request,
generation and observed state; resolving an earlier uncertainty can therefore
produce a separate truthful observation. A native write is reserved before
dispatch and confirmed with its returned memory ID. Unconfirmed writes remain
uncertain and are never automatically replayed; startup can recover records
that had not yet attempted a write. A changed-record revision avoids repeatedly
scanning settled history on idle ticks.

The SDK writes `IMPORTED` episodic observations with unknown veracity and
redacts secrets in both text and metadata. It owns native age promotion before
the first write. Recall bypasses its per-client cache so concurrent OMP writes
remain visible. Disabled/non-Mnemopi settings stay unavailable, and shutdown
drains admitted memory operations before closing SDK handles.

## Model controls and current limits

| Surface | OMP | AGY |
| --- | --- | --- |
| `/model` | Native OMP models and presets | Current ACP `model` options; exact `agy/<id>` selection |
| `/effort` | Native OMP reasoning options | Current ACP `thought_level` options |
| Presets, `/fast`, manual `/compact` | Existing OMP controls | Not exposed by this integration |
| Messenger `/restart` | Gateway and OMP HEAD replacement with lifecycle checks | Gateway and idle AGY HEAD replacement with verified ACP session and selection |
| Discord owner DM `/update` | Idle OMP HEAD and Gateway | Idle AGY HEAD and Gateway, with a resumable ACP session |
| Managed remote lanes | SSH OMP workers | Local lanes only |
| Mnemopi memory | Native OMP memory tools | Shared native SDK banks, automatic activity records and scoped MCP search/read |

Slash controls require idle, unambiguous state and confirmation of an
advertised option. OMP HEAD model selections default to global; AGY controls
use only ACP session settings. Either HEAD can use `lane_set_model` to switch
an active ordinary lane and steer it after native readback. An AGY lane uses
ACP configuration alone for a model-only request: `session/prompt` could start
a new turn if the previous run just ended. Work revisions may join a busy
session only when the original and incoming report routes agree. For ordinary
OMP delegation, AGY HEAD uses [OMP Judge](execution.md#models-and-presets) by
default without starting another HEAD. [Moonshot](execution.md#workflow-selection)
requires an explicit OMP model or preset for a new lane and has no AGY fallback.
AGY's native default is preserved when no AGY model is
selected. The dashboard and `/usage` read `agy usage --json` independently
of ACP and the selected HEAD. Only reported account quota windows, remaining
fractions and reset times are used. Missing measurements stay unknown;
context size is not a remaining subscription allowance. The public
[ACP reference][acp-reference] documents native session and configuration
surfaces; runtime capability readback decides which are usable.

## Evidence and validation boundary

The installed ACP initialize response inspected during implementation identified
Antigravity ACP Server 1.5.30 and protocol version 1. SDK versions above were read
from the installed packages. The public CLI changelog was inspected directly
for the root-conversation metadata contract.

Implementation boundary coverage lives in
[ACP driver tests](../../test/agy-engine.test.ts),
[hybrid runtime tests](../../test/hybrid-runtime.test.ts),
[management authority tests](../../test/coordinator-tools.test.ts),
[native shared-memory tests](../../test/agy-memory.test.ts),
[Gateway client tests](../../test/gateway-client.test.ts), and the existing
[native Gateway fixture](../../test/native-rust-gateway.test.ts).
These source references describe coverage, not a claim that the final integrated
suite has exercised every live account's four combinations.

The initial 2026-12-14 hybrid compatibility run used matching OMP 19.6.1 CLI/SDK packages
and Superkit 0.7.1: 22 Host tests, 138 Gateway tests and 76 Bun tests passed.
The stock native Gateway scenario also verified busy-stop refusal and restart
of the exact original OMP session with a separate coordinator PID and confirmed
process exits. This is the tested version combination; it does not certify
unmatched CLI/SDK versions, live AGY account recovery or deployment. A separate
real OMP → AGY → OMP proof kept the Gateway/coordinator processes, reused the
original OMP session, and confirmed native child exit without model prompts.
See the [implementation review](../review-gateway-agy-2026-12-14.md) for exact
versions, verification, corrected defects and deployment scope.

The subsequent engine-only command and shared Mnemopi change is recorded in the
[AGY memory review](../review-agy-memory-2026-12-14.md), including the updated
integrated suite and actual native-memory/stdio-MCP recovery checks.

[acp-cli]: https://antigravity.google/docs/cli/acp/
[acp-sdk]: https://agentclientprotocol.com/libraries/typescript
[acp-reference]: https://antigravity.google/docs/ide/extensions/acp/
[agy-changelog]: https://antigravity.google/docs/changelog/?tab=cli
