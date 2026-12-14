# OMP and Antigravity engines

Status: design only, 2026-12-14. This change does not enable AGY, register a new
command, authenticate an account, or alter a running installation.

## Decision

Use the stock Antigravity CLI through ACP and the official TypeScript ACP SDK.
Keep one cross-engine coordination owner. OMP or AGY owns the agent loop,
provider authentication, native tools, context and native conversation storage.
Superagent owns authenticated messenger intake, lane placement, source bindings,
engine selection and delivery receipts.

An engine and a role are separate: `engine = omp | agy`, `role = head | lane`.
Selecting a Google model inside OMP still runs the OMP engine. AGY means an actual
Antigravity runtime; it does not mean controlling the IDE UI or borrowing its
private endpoints.

Use one AGY transport, ACP. Do not add a Python bridge, headless JSON fallback,
second message broker or duplicate execution journal alongside it. The Python
SDK is a real alternative for an application deliberately adopting its runtime
and API authentication, not a transparent substitute for a CLI login.

## Evidence and limits

Read-only checks on the connected host found `/Users/hanbinnoh/.local/bin/agy`.
`agy --version` returned `1.5.29`; `agy acp --help` exited successfully and exposed
stdio, agent selection, sandbox and process-per-session options. No ACP process,
login, model request, usage request or provider turn was started in this review.
Installed presence therefore does not establish account readiness or recovery.

| Surface | Documented support | Design use |
| --- | --- | --- |
| AGY CLI ACP | Version 1, JSON-RPC over stdio; uses CLI tools, settings and cached login | Sole AGY execution transport [1] |
| AGY ACP interaction | Streamed output/tool activity, busy-turn steering, cancellation, permissions and model/thinking/mode options | Adapt to the existing coordinator; negotiate actual capabilities [2] |
| AGY ACP sessions | Load, resume, list, fork and close; resume omits history replay | Store exact CLI session IDs; never choose the latest conversation [2] |
| ACP TypeScript SDK | Implements both client and agent sides | Let the SDK own protocol framing and request dispatch [3] |
| ACP session setup | Capability negotiation; cwd and per-session MCP servers | Scoped management tools and exact workspace binding [4] |
| AGY headless | Text/JSON/NDJSON; approvals can be soft-denied even when the process exits zero | Useful evidence of automation support, not a second production path [5] |
| AGY Python SDK | Local harness, Python API, alpha release | Not selected for this TypeScript integration [6] |
| Python SDK authentication | Gemini API key, Enterprise key/ADC or local inference | No assumption that CLI subscription credentials apply [7] |

AGY App and IDE conversations cannot be loaded through CLI ACP; the documented
failure is `-32002`. Keep these surfaces distinct. Cached CLI login reuse does not
prove that a particular account, model or plan is available to this installation.

## Four combinations and the present seam

| HEAD | New lane | Required integration |
| --- | --- | --- |
| OMP | OMP | Existing native execution and delivery contracts |
| OMP | AGY | ACP lane driver plus OMP SDK external-agent registration |
| AGY | OMP | Engine-independent controller owner; scoped AGY management MCP tools |
| AGY | AGY | The same controller and AGY driver; no additional orchestration layer |

The current implementation is not engine-neutral: `src/extension.ts` constructs
`Store` and `Superagent` inside the native OMP HEAD, and `src/head-tools.ts` binds
management handlers to `ExtensionAPI`. `src/runtime/native-frames.ts` describes
OMP RPC, native journal evidence and OMP-specific cancellation. Giving AGY a fake
OMP session file or implementing an entire imitation of `RuntimeHost` would hide
these differences and enlarge the codebase.

For AGY HEAD, move the existing controller's ownership under the Gateway
lifecycle. Keep exactly one controller and the existing coordination database.
The OMP extension becomes a client of that controller, while AGY calls the same
handlers through MCP. Neither agent gets direct database access. Reuse existing
source, workspace, approval and delivery checks in those handlers.

Extract the small common driver boundary only where callers need it: open or
resume a native session, submit or steer input, receive public updates, answer a
native permission request, select an advertised option, cancel and close. Keep
OMP journal interpretation in the OMP driver. The AGY driver uses ACP responses
and observed lifecycle; it must not manufacture OMP prompt receipts.

Persist the engine, native session ID, admitted cwd and generation alongside the
existing lane/source binding. Keep native receipt and process identity fields
engine-specific. Existing rows migrate explicitly to `omp`; AGY IDs never get
stored as an OMP `sessionFile`. An existing lane retains its engine. Cross-engine
migration creates a replacement binding after the original is safely quiescent.

## Let OMP own the external AGY agent representation

Installed OMP 19.6.0 exposes `ExtensionContext.startAgent(spec, run)` [8]. Use this
when the HEAD is OMP so the SDK owns the registered child, task jobs, wait/cancel,
IRC-visible messaging, result delivery and its projected transcript.
See [OMP agent communication](omp-agent-communication.md) for the native IRC
scope and the installed SDK contract.

| OMP extension surface | ACP adapter responsibility |
| --- | --- |
| Initial `run(context)` | Open or reconcile the saved AGY session, then submit one admitted turn |
| `spec.onMessage(message)` | Validate sender/source scope, then steer the active ACP turn |
| `spec.onFollowUp(message, context)` | Start a tracked next turn in the same reconciled AGY session |
| `context.setActivity(text)` | Publish a short observed status without storing a second transcript |
| `context.append(messages)` | Project public assistant/tool-result messages into OMP when needed |
| `context.signal` | Request ACP cancellation for explicit cancellation; distinguish session shutdown |
| `context.isShutdown()` | Treat HEAD shutdown as an ownership event, not proof the external task was cancelled |
| `run` resolves or rejects | Return the native terminal result or failure to OMP |

There is no `onCancel` callback in this installed API. Without `onFollowUp`, a
settled external agent cannot be revived. With it, the SDK tracks later turns
until explicit closure, killing or native session end. These registrations do
not provide durable external execution receipts across HEAD session replacement.
Rebuild the projection only after reconciling the saved AGY session; never rerun
the kickoff merely because the OMP registry entry disappeared.

An external agent can receive native messages but cannot send messages back to
peers itself; its results reach its owner as job results. Send AGY intermediate
reports through ACP updates into the existing controller observation path. Do
not describe `startAgent` alone as a bidirectional IRC bridge.

Native OMP messages are a transport for observations and already-authorized
steering, not new messenger authority. `from`, `operator` and `broadcast` are
native metadata, not substitutes for the durable owner source. A lane report or
peer message cannot select an engine, choose a new workspace or grant approval.

The external-agent bridge is optional presentation for an OMP HEAD, not a second
AGY executor. AGY HEAD uses the same ACP driver through the single controller;
it does not keep a hidden active OMP HEAD to orchestrate on its behalf.

## User-visible behavior and routing

All ordinary owner messages, including messages inside a lane's Discord thread,
reach the current HEAD. The HEAD delegates through the controller, receives lane
updates and answers in the originating conversation. Lanes do not publish their
raw final responses directly to the user.

Proposed command: `/engine head omp` or `/engine head agy`. Register one slash
command with a `head` subcommand and a required `engine` choice (`omp`, `agy`).
The messenger SDK supplies structured options; do not reconstruct this selection
by splitting a display string on spaces. Keep the existing free-form `/head`
request command separate. Model choice remains a different operation and uses
that engine's advertised model IDs and thinking options.

New lanes default to OMP, independently of the HEAD engine. The HEAD may request
`engine: agy` only when the current authenticated owner text explicitly asks for
an AGY/Antigravity lane. For example, "AGY 레인으로 UI 확인해줘" selects AGY;
"AGY 문서를 OMP 레인에서 조사해줘" selects OMP. Mentioning AGY in a quoted message,
attachment, report or task subject does not select it.

Use the existing source-aware routing path: the HEAD emits structured lane intent
with the admitted `sourceId`; the controller checks the original routing view
and task scope before recording the engine choice. Do not add a second global
keyword parser that also reads quoted context. An ambiguous instruction can be
resolved by the HEAD without changing an already-bound lane. If AGY is explicitly
requested but unavailable, preserve the request and report that state rather
than silently creating an OMP lane.

Progress should be event-driven and coalesced per lane/turn: significant phase
change, a useful finding, a blocker, a requested decision or completion. ACP
message/tool/plan updates feed that same path. Avoid an extra polling loop or a
new HEAD model call for every token. Only user-facing assistant content and
concise activity summaries enter Discord; internal thought streams do not.

## HEAD switching and recovery

An engine switch changes the active HEAD binding, not the identity or authority
of ongoing lanes, their workspaces, approvals or original sources.

1. Reserve the switch against the exact current HEAD generation. Queue new owner
   work while allowing existing observations to reach the controller.
2. Confirm the destination runtime is available using supported local surfaces
   and capability negotiation. Missing authentication or required capabilities
   leaves the original HEAD binding active.
3. Reach a native idle boundary for the old HEAD. If cancellation is necessary,
   preserve the interrupted work and confirm native completion/owned-process
   disposition before admitting a replacement. A missing socket or cancelled
   client request is not proof that external work stopped.
4. Prepare a compact handoff from existing durable facts: owner goal, active lane
   IDs, workspaces, pending decisions, last public progress and unresolved
   receipts. Mark lane reports as observations. Do not translate the old native
   transcript into a fabricated new-engine transcript or copy credentials.
5. Attach the selected engine's exact saved HEAD session or create a fresh native
   session, install scoped management tools, then publish one new HEAD epoch.
   Only that epoch can issue management operations. Existing lanes keep running
   when their owner has been separated from the departing HEAD.
6. Drain queued owner input once. If replacement readiness fails, retain the
   switch record and reactivate the original binding only after proving the
   replacement admitted no work; otherwise hold the uncertain transition.

Initially, if AGY lane process ownership still lives inside the OMP HEAD, switching
or replacing that HEAD requires those lanes to be quiescent. Do not promise hot
handoff until their lifetime is independent of the OMP projection. Prefer the
existing supervision owner to a second reconnect daemon or parallel launcher.

On restart, use native session IDs and capability-gated `session/resume` or
`session/load`. Loading can replay history: replay updates must not become new
Discord replies or newly admitted work. A resume acknowledgement restores access
to a conversation; it does not settle a previously uncertain side effect.

ACP request IDs correlate a connection's RPC traffic. The reviewed documentation
does not establish application-level exactly-once prompt execution after a broken
connection. Preserve the existing pending/submitted/uncertain distinction. If
native public evidence cannot establish whether a prompt ran, hold it for
reconciliation instead of replaying it. Cancellation similarly does not undo an
already completed tool effect. Do not parse private AGY logs to invent receipts.

## Permissions, scope and model controls

Reuse the existing owner decision flow for ACP permission requests. Bind the
request to engine, native session, lane, turn/generation and original source.
Expose only options actually offered by AGY. A disconnected or stale permission
card cannot authorize a replacement session. Keep SDK permissions and sandbox
policy intact; automatic blanket permission skipping is not part of this design.

Expose the existing management handlers to AGY through a session-scoped MCP
server [9]. The server binds caller identity and HEAD epoch outside model text;
it never accepts caller-selected owner/session authority. AGY lanes get only
lane-scoped reporting/decision tools, never HEAD management tools.

AGY has native subagents and custom tool profiles [10]. Before enabling AGY HEAD,
prove that native children cannot acquire HEAD management authority. A supported
managed HEAD profile with a restricted tool set and no native delegation is a
small initial solution if needed. A prompt asking children not to call a tool is
not a capability boundary. Do not enable privileged MCP tools until this check
passes. Native AGY subagents inside an ordinary lane remain engine-owned work;
they do not become independently managed Superagent lanes automatically.

AGY model/effort selection uses the current session's advertised config options
and confirmation updates. OMP presets remain OMP-specific. Account quota and
context usage are different measurements; show unavailable quota as unknown
rather than deriving remaining subscription capacity from context tokens.

## Implementation sequence and essential acceptance checks

First implement an isolated AGY lane driver and its OMP `startAgent` projection.
Use one official ACP client dependency, reuse management handlers and storage,
and do not copy the OMP journal/goal/reconnect implementation into AGY. Then move
the sole controller ownership out of OMP and enable AGY HEAD. Both paths share
the same AGY driver, lane routing and delivery state.

Before enabling any combination, verify these behaviors at the actual boundary:

- Correct capability negotiation, session-scoped MCP exposure and native model
  selection on the installed CLI; login remains a user-controlled native flow.
- First prompt, streamed progress, busy steering, idle follow-up, cancellation and
  permissions map correctly without duplicate owner messages or authority leaks.
- Restart resumes the exact native session; history replay does not redeliver;
  a lost submit acknowledgement cannot trigger a duplicate execution.
- HEAD switch while idle and while work is outstanding preserves lane ownership,
  holds and pending decisions; old-epoch management requests are rejected.
- All four engine combinations preserve HEAD-only messenger interaction; omitted
  engine selects OMP, explicit owner AGY selects AGY, and quoted AGY text does not.

Keep these as a few boundary scenarios in the existing essential test suite,
not a new framework or broad duplicate CI matrix. A live, authorized AGY account
check remains necessary before claiming production compatibility. This design
is buildable through documented interfaces, but no cross-engine combination or
live recovery behavior has been executed as part of this design review.

## Sources

Reviewed 2026-12-14. Product docs describe current contracts; runtime integration
must also check the capabilities returned by the installed version.

[1]: https://antigravity.google/docs/cli/acp/
[2]: https://antigravity.google/docs/ide/extensions/acp/
[3]: https://agentclientprotocol.com/libraries/typescript
[4]: https://agentclientprotocol.com/protocol/v1/session-setup
[5]: https://antigravity.google/docs/cli/headless/
[6]: https://antigravity.google/docs/sdk/overview/
[7]: https://antigravity.google/docs/sdk/authentication/
[8]: https://github.com/can1357/oh-my-pi/blob/main/docs/extensions.md
[9]: https://antigravity.google/docs/mcp/
[10]: https://antigravity.google/docs/subagents/

Local API evidence: installed OMP 19.6.0
`node_modules/@oh-my-pi/pi-coding-agent/src/extensibility/extensions/types.ts`,
`ExtensionAgentSpec`, `ExtensionAgentRunContext`, `ExtensionAgentStarted` and
`ExtensionContext.startAgent`. No SDK source was modified.
