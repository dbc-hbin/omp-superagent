# omp-superagent architecture

One Gateway serves all configured messengers through one coordinator child:
Discord, Telegram, Slack and the optional local KakaoTalk bridge. All owners
are the **same trusted operator**. The shared HEAD model handles ordinary owner
requests, including messages in a bound lane thread. It answers directly or
delegates explicitly to an independent OMP or local AGY session (a **lane**), reviews
lane progress and results, and replies in the recorded work conversation.
The owner may [revise that work through HEAD](docs/design/execution.md#direct-owner-changes-to-bound-topic-work)
within the selected workspace. [Restricted group rooms](docs/design/messaging.md#restricted-group-rooms)
have separate, explicit capabilities, not access to the owner's head or lanes.
This is not a multitenant service or an OS sandbox.

- [Messaging and authority](docs/design/messaging.md): authenticated routes,
  controls, approvals, durable intake, reply delivery and Discord voice.
- [Execution and coordination](docs/design/execution.md): local and remote lanes,
  Host ownership, models, workflows, monitoring and direct lane coordination.
- [OMP communication](docs/design/omp-agent-communication.md): native IRC scope.
- [OMP and AGY engines](docs/design/agy-engines.md): implemented ownership,
  HEAD switching, ACP execution, management authority and current limits.
- [Operations (English)](docs/OPERATIONS.en.md) · [운영 가이드 (한국어)](docs/OPERATIONS.md):
  installation, configuration, controls, updates and recovery.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/architecture-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="assets/architecture.svg">
  <img src="assets/architecture.svg" width="100%" alt="One Gateway connects the messengers to HEAD, which receives owner requests, coordinates independent lanes, and reports their progress and results.">
</picture>

## Ownership and source map

Installed launchers and managed Hosts load their CLI, extension and helper
entry points by path.

| Component | Responsibility | Entry points |
| --- | --- | --- |
| CLI and setup | Configuration, credentials, doctor, start/status/stop and one-shot macOS registration. | [CLI](src/cli.ts), [config](src/config/config.ts), [setup](src/operator/setup.ts), [credentials](src/config/credentials.ts), [autostart](src/operator/autostart.ts) |
| Gateway | One Rust process authenticates adapters, admits intake durably, proxies scoped messenger effects and owns one Bun coordinator child plus the selected native OMP HEAD lifecycle. Private SDK children carry Slack, Telegram and API voice traffic. | [Gateway](gateway/src/main.rs), [lifecycle](gateway/src/lifecycle.rs), [coordinator supervision](gateway/src/lifecycle/coordinator.rs), [ingress ledger](gateway/src/store.rs), [adapter hub](gateway/src/adapter.rs) |
| Coordinator | Owns one application Store/runtime, placement, approvals, schedules, engine selection and delivery. Its lifetime survives HEAD engine changes; its event client remains attached to Gateway. | [Entrypoint](src/coordinator.ts), [runtime](src/runtime/controller.ts), [coordination store](src/storage/store.ts), [Gateway client](src/gateway/gateway-client.ts) |
| HEAD | OMP or AGY receives ordinary owner work on every route, explicitly assigns or steers lanes, and synthesizes their progress and results. Native OMP tools and AGY MCP tools invoke the same coordinator handlers. | [OMP hooks/client](src/extension.ts), [tool definitions](src/head-tools.ts), [management bridge](src/gateway/coordinator-tools.ts) |
| Lane | Keeps its own engine, native session, cwd, model and context. Public observations and final reports enter HEAD's review path; native permissions retain their original approval scope. OMP supports local/SSH lanes; AGY lanes are local. | [OMP lane extension](src/lane-extension.ts), [AGY runtime](src/runtime/agy.ts), [lane reporting](src/lane/lane-report.ts), [role instructions](skills/lane/SKILL.md) |
| Host | One installed OMP process owns each managed root session. A detached Rust process owns its stdin/stdout and private reconnectable socket; it does not run inference, tools, or supervision policy. | [Host client](src/omp/host.ts), [RPC owner](host-owner/src/owner.rs), [process lifecycle](host-owner/src/owner/lifecycle.rs), [SDK helper](src/host-sdk-helper.ts), [native extension](src/host-extension.ts) |

Within the coordinator, [command parsing](src/runtime/head-commands.ts), [native status formatting](src/runtime/native-status.ts),
and [Gateway-ordered history](src/runtime/messenger-history.ts) have separate modules; execution custody stays in the controller.
The store shares [immutable inbound rules](src/storage/inbound.ts) with its deferred queue and keeps
[schema and compatibility migrations](src/storage/migrations.ts) separate from ordinary ledger operations.
[Static PR isolation](src/pr/native-review.ts) remains a native-session guard.
[Repair preparation](gateway/src/lifecycle/repair_launch.rs) owns private profiles and startup errors;
[repair sessions](gateway/src/lifecycle/repair_session.rs) own authenticated conversation and process custody.

OMP and AGY own their native transcripts, tools, children, provider auth and execution
records. Gateway and coordinator independently connect to `coordination.sqlite` for
intake, receipts, topic bindings, lanes, approvals and delivery outcomes; it
is not another transcript. Their Unix sockets under the canonical `stateDir`
are instance-owned, not a general RPC proxy. [Management tools](docs/design/execution.md#management-tools)
belong to their managed roots, never native children or ordinary OMP sessions.
AGY result attachments use the existing staging/delivery path with exact ACP
session/source receipts. Restricted AGY PR/failure observations use deterministic
reports, and internal lane questions retain their original owner card; these
sources cannot authorize an unrestricted native turn. AGY activity is retained in
the configured HEAD Mnemopi banks through the public OMP memory SDK. AGY HEAD and
lanes can search and read those banks through session-bound MCP tools; storage,
indexing and secret redaction stay native. See [engine limits and verification](docs/design/agy-engines.md).

Explicit command registration and confirmed avatar setup use the platform SDK
through a one-shot native operator with only the required credentials; loss of
the CLI's private pipe stops further requests, not a write already sent. An
unreceipted write stays uncertain. Neither operator command starts a daemon or
bot. Discord startup also runs the same registrar once in the background to
reconcile its owned slash menu, while preserving unrelated global commands and
guild conflicts. Its private `sa-dashboard` board uses existing lifecycle and
schedule observations without waking HEAD or dispatching model work.
The packaged native launcher constructs only configured
transports. Its short-lived config reader reuses the CLI parser without OMP
or messenger SDKs; session recovery and preset validation use public OMP APIs.

Twilight owns Discord Gateway, REST rate limits and permission calculation;
Songbird owns Discord voice transport and encryption. Slack's official SDK and
grammY own their platform connections and APIs. OpenAI's official Live SDK owns
API voice connection and events. Bun SDK children run the packaged source with
the matching locked dependencies and a private parent pipe. Unexpected child
exit never retries an uncertain outbound call. Native route identity, admission
transactions and confirmed delivery remain application data because the SDKs
do not share that ledger. See the [feature ownership audit](docs/debloat-sdk-surface-2026-12-13.md).

## Startup, readiness, and shutdown

1. [Installation and setup](docs/OPERATIONS.en.md#1-local-preparation--does-not-start-the-bot)
   do not start a bot or a model. `doctor` inspects, including credential
   presence; it does not authenticate or write memory settings. Confirmed setup
   may update Discord/Telegram avatars and apply the disclosed [native memory fallback](docs/design/execution.md#native-memory-preflight).
2. `start` starts or reuses the Gateway that holds the lifetime lock. It
   authenticates adapters and starts the sole coordinator. The selected engine
   supplies HEAD; Gateway launches a native OMP HEAD only when OMP is selected.
   It removes messenger secret variables from engine children; this is not
   isolation from the OS user.
   Hosts verify the [managed integration](docs/design/execution.md#managed-omp-superkit-integration)
   in their actual root session before exposing a socket. Loading it is not
   [workflow selection](docs/design/execution.md#workflow-selection).
3. `gateway.ready` (transport), `gateway.admissionReady` (initial approval
   reconciliation), and `head.ready` (current native binding ready; OMP presets initialized)
   are separate. After the initial barrier the Gateway can keep admitting input
   without HEAD. A connected controller alone isn't ready; `gateway.unresolvedEvents`
   shows held ingress. [Admission is not execution or delivery.](docs/design/messaging.md#durable-admission-and-recovery)
4. OMP reconnects only to the matching native PID, session ID/file and owned socket.
   Replace only after both the native process and its stdio owner have exited;
   unlink only the owned stale inode. Uncertain ownership or admission holds
   readiness, not permission to open a second writer, drop queued work or
   replay an effect. AGY reopens its recorded native session through advertised
   ACP resume/load; replayed history is not new output or execution authority.
5. Detach is not stop. `stop main` requests safe shutdown of Gateway, coordinator
   and HEAD. Active or uncertain coordinator-owned AGY work holds shutdown;
   independent OMP lane Hosts keep their owners. Explicit stop fences older restart attempts even if a busy
   Host refuses shutdown. [macOS login registration](docs/OPERATIONS.en.md#registering-macos-login-autostart)
   is one-shot, not a second supervisor; there is no Linux service installer or
   Windows support.

For [in-place updates](docs/OPERATIONS.en.md#update-an-existing-installation),
use the old installation to prove matching exits for every affected resident
Host and Gateway before replacing files. A shutdown ACK or a missing socket
is not proof. Restore only previously running Gateways, including those whose
HEAD was positively sleeping. The runbook covers the 0.1.10 helper boundary.

### HEAD engine selection

`/head omp` and `/head agy` queue an idle HEAD engine change. `/head` accepts only
an engine; ordinary messages already reach HEAD. Discord registers a required
engine option with native OMP/AGY choices. New lanes default to OMP; AGY requires the
original owner's explicit selection. Existing lanes retain their engine, session
and workspace. AGY uses native ACP model/thinking options; OMP presets, fast tier
and manual compaction remain OMP controls. See [engine implementation](docs/design/agy-engines.md).

### Idle HEAD hibernation

`headIdleMs` (default 30 minutes; `0` disables) parks a fully idle OMP HEAD.
Gateway and its coordinator remain resident. [Host budgeting](docs/design/execution.md#execution-budget-and-host-lifecycle)
is separate. Unloaded lanes need not start; resident or unverified lanes,
scheduled work, approvals, deliveries or other controller obligations block
sleep. If high-context rotation is also due and eligible, rotation wins.

The [hibernation supervisor](gateway/src/lifecycle/hibernation.rs) fences
dispatch before stopping the Host. `sleeping` requires a hibernation-specific
attestation (a rotation response is insufficient), a clean journal receipt and
both process exits. Authenticated inputs stay queued. A single wake must
restore the **same journal, native profile and model selection**. Helper and
Host verify the agent directory, data root and session-discovery root. A
checkpoint without an attested profile stays held; neither a config hash nor
operator stop supplies missing identity.

The controller socket opens only after all adapters authenticate. An early Host
waits for its Gateway; wake stays `launching` until the verified controller
reaches `/ready`. Restoring the reserved config bytes lets that controller
continue, not launch again. A proven spawn failure releases only its own
reservation; an uncertain shutdown or launch stays fenced. Neither a status
read nor an explicit stop wakes HEAD. A fresh Discord login after session loss
or a Slack reconnect can wake it for [gap recovery](docs/design/messaging.md#transport-and-identity);
Discord replay and Telegram polling do not need that wake. Ordinary wake
does not reorder the inbox or replay effects.

### Idle head rotation

[Rotation](gateway/src/lifecycle/rotation.rs) replaces only the designated OMP HEAD,
after at least 30 continuous idle minutes and known native context usage of at
least 50%. Both Host and runtime recheck eligibility just before shutdown:
pending ingress, approvals, goals, children, deliveries, scheduled work and
placement can block it. Never abort work, cancel approvals or force-kill to rotate.

An atomic dispatch fence keeps new inputs in order. Only the exact old native
exit, persistence receipt and stdio owner exit allow a new generation. The
replacement gets a **new journal and session ID**, no copied transcript or
replayed prompt, and verifies native readback of the same model and configured
effort (including `auto`). Lanes keep their Hosts, bindings and generations;
reconcile original work against their native journals, never by resubmitting it.
An ambiguous shutdown stays held; a verified exit can continue the transition.
Operator stop supersedes rotation. See `head.rotation.stage` in `omp-sa status`.

### Explicit restart

Authenticated `/restart` replaces **Gateway, coordinator and HEAD** while
independent OMP lane Hosts remain running. Active or unresolved AGY work
holds this operation. An idle [AGY HEAD](docs/design/agy-engines.md) reopens
the same ACP session and verifies its model and thought level. The native
checkpoint and goal steps below apply to OMP HEAD. Neither engine starts a
model turn for the command. See the [operator procedure](docs/OPERATIONS.en.md#status-context-usage-and-stopping-work)
for platform commands, checkpoints, refusals and readiness.

- **Checkpoint:** Fence dispatch. Bind the original owner input, its confirmed
  `sent` acknowledgement on the original route and process identity to one
  durable request. Cancel the original native cards, abort/clear queued work,
  pause the active goal and reap the root's background jobs. Verify quiescence;
  never signal a PID to bypass ownership. Only a *new* owner request can retry
  failed pre-handoff checkpointing on the same head, not a duplicate or an
  uncertain handoff.
- **Handoff:** Pin the accepted config. Runtime limits or the default model
  may change; instance, workspace, native profile and messenger authority
  may not. The one-shot successor waits for the old lifetime lock. A later
  operator stop invalidates the restart.
- **Restore:** Reopen the **exact current session**, including one created by
  rotation. Reconcile approvals and verify the saved model and configured
  effort, not a default or the effective level selected by `auto`. Only the
  same model attested non-reasoning by both Hosts may equate absent effort
  with `off`; any other mismatch holds intake. Apply [native memory preflight](docs/design/execution.md#native-memory-preflight).
  Reconnect only to owned, generation-matched lanes within budget; leave all
  others untouched. Retiring a detached local lane on evidence of its exact
  owner's exit and absent socket releases capacity, not paused work or
  approvals. [Lane residency](docs/design/execution.md#execution-budget-and-host-lifecycle)
  distinguishes a stale socket from clean exit.
- **Continue:** Match admissions and outcomes to the original native journal.
  Never replay held submissions. Only a previously active goal with verified
  original source can resume through native goal resume, not a paused/cancelled
  goal or interrupted non-goal turn. Keep undispatched inputs in durable order;
  report readiness separately from acknowledgement on the original route.

## Stock OMP and verification scope

The [package manifest](package.json) pins the published SDK to **19.6.0**, with
upstream [v19.6.0 source](https://github.com/can1357/oh-my-pi/tree/v19.6.0).
That pin is not a CLI version allowlist. [CLI inspection](src/omp/installed-omp.ts)
checks CLI identity, public `rpc-ui`, resume, extension and model flags, and the
advertised process interface. A process reuses an inspection only while the
configured executable's resolved regular file (path, device, inode, size, mtime,
ctime), its resolved shebang interpreter and the inspected loader environment
are unchanged. Failures are never reused. Host initialization checks the real RPC/extension
surface. Do not patch or build OMP, use the in-tree SDK as the CLI, or use a
runtime wrapper in place of the native CLI.

New configurations use `["omp"]`; discovery selects the installed launcher on
`PATH`, not its version-specific symlink target. Superagent does not install or
update the CLI. An explicit configured executable remains an operator choice.

The [developer verification guide](docs/OPERATIONS.en.md#6-developer-verification)
describes the stock-CLI and Superkit matrix, [package checks](docs/OPERATIONS.en.md#source-and-npm-releases)
and local commands. CI configuration is not a result: cite the exact commit,
Actions run and attempt, OMP tag and Superkit release and revision. Offline
fixtures do not prove live accounts, provider behavior or real login/reboot.
Neither a [historical CI run](https://github.com/dbc-hbin/omp-superagent/actions/runs/44695941397)
nor the [patched PTY record](https://github.com/dbc-hbin/omp-superagent/blob/f0f7f9743c933ad34d7a8d5237de22633a885e27/docs/releases/0.1.0.md#legacy-patched-baseline)
establishes current support. Same-process native
TUI/herdr attach is unsupported; native discovery or resume does not attach
to a managed Host or grant its authority.

## Upstream references

Inspect current public APIs before adding a subsystem. These are revisions inspected
for design ideas, not a promise of compatibility or permission to copy code. The
[third-party notices](THIRD_PARTY_NOTICES.md) record actual reuse and licensing.

| Reference | Reuse boundary |
| --- | --- |
| [OMP prior review](https://github.com/can1357/oh-my-pi/tree/aece16f78fad7e9e777b4aeaa1ca583544a17723) | Native sessions, tools, approvals, tasks, goals and discovery; inspected Collab hosting was TUI-coupled. |
| [omp-dori](https://github.com/vntrevx/omp-dori/tree/3b5487df12540cdd428ebcf7455375d72921e2dc) and its [receiver/lifecycle review](https://github.com/vntrevx/omp-dori/tree/93bff33007af9da4ea8479bfad4ea7cc9f658a17) | Delegation, reporting and receiver separation are references. No mandatory delegation, duty model, or herdr execution backend. Do not treat SUL-derived code as MIT. |
| [ompbot](https://github.com/gimso2x/ompbot/tree/ddd0f854e8e8d395b7ed43104ec541f909a52ad4) | Head tools and independent lanes: `ompbot_work_start` is distinct from herdr-dependent `ompbot_dispatch` (`taskSpec`/`[TASK]`). Do not assume an installed private RPC module. |
| [omp-superkit](https://github.com/dbc-hbin/omp-superkit/tree/c11a6e4e185f9c31f484a05a13528ef724337bc1) | Managed integration; this is the inspected SUPER command and skill contract, not a fixed installation pin. OMP still owns native execution and approvals. |
| [TerrifiedBug](https://github.com/TerrifiedBug/omp-telegram/tree/4f9f288f44dfa5dc8afed4f245edceb926d4a54a), [tickernelz](https://github.com/tickernelz/omp-telegram/tree/852938e32aeecf0ef2727230aecc2b3d35e8e1de), [fcying](https://github.com/fcying/omp-telegram/tree/eb693c89d29310c277a9947e36f6e8fe30cc4b88) Telegram bridges | Topic, journal, UI and outbox patterns; neither terminal keystroke simulation nor another per-conversation execution backend. Verify licenses before reuse. |
| [agentix](https://github.com/tenfyzhong/agentix/tree/d0fcc56685fae638a20c46514b4a10b7c8650b69) and [DSH prototype](https://github.com/deepseek-ai/dsh-superagent-prototype/tree/8c32a9dc5d72c033816c6a8110b37f40cf94fba4) | Local ownership, execution slots and durable effects, not headless TUI attach or a replacement agent engine. |

[OpenClaw](https://docs.openclaw.ai/concepts/architecture) and
[Hermes](https://github.com/NousResearch/hermes-agent/blob/main/gateway/session_execution.py)
were compared at branch snapshots on 2026-11-13 (exact revisions not recorded).
Their embedded agent paths do not establish the separate native Host failure
boundary described here.

Restricted group design was compared against
[OpenClaw `6978b40e`](https://github.com/openclaw/openclaw/tree/6978b40e9d3812083064c97e24de00454d6bf868/docs/gateway/security)
and [Hermes `242315ce`](https://github.com/NousResearch/hermes-agent/blob/242315ce571cde721e717a544cf8ae6c343315cf/gateway/authz_mixin.py)
([published docs source `aeb5a071`](https://github.com/NousResearch/hermes-agent/tree/aeb5a071069dbd85d85f2c8d44337f16df29d475/website/docs/user-guide)).
We use separate channel, sender and capability gates without dynamic role
names, wildcard grants, mention bypasses, or a command-only admin check.
[Gajae Way `31fa12d`](https://github.com/Yeachan-Heo/gajae-way/tree/31fa12d829ee68a34b6420c451462bf45168bb54)
is an AGPL-3.0 behavioral reference for result attachments only; no upstream
code is reused.
