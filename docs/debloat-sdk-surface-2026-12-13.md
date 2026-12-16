# SDK ownership audit — 2026-12-13

Follow-up: [minimal native memory and structural debloat](debloat-minimal-memory-2026-12-14.md) restores opt-in worker observations through the public SDK and removes the remaining HEAD FFI. The memory decision and counts below describe this earlier commit.

## Goal and evidence

Move mechanisms already provided by maintained SDKs to those SDKs while retaining fast messenger answers, recovery, model switching, and reliable delivery state. The implementation is on `debloat/moonshot-20261213` in an isolated checkout. It does not replace the running installation.

This pass starts at `dc331d3`. The original debloat baseline is `9b831e82b1d773530657f7dc40eecb1fc2b2e719`. The companion [source inventory](debloat-2026-12-13/sdk-surface-inventory.json) enumerates authored source files, hashes, ownership families, and verification files. It is a coverage index, not a claim that a line count proves correctness. The [verification record](debloat-2026-12-13/sdk-surface-verification.json) records commands, exit states, and limitations. See the [original record](https://github.com/dbc-hbin/omp-superagent/blob/d4b6842bca6a43f6cc4ecb8129b91ab57465705f/docs/debloat-2026-12-13/sdk-surface-verification.json) for literal environment names and log labels. Counts use the same source extensions as the earlier [ownership pass](debloat-sdk-ownership-2026-12-13.md); lockfiles and dependencies are not counted as authored code.

The decisions below use the installed public APIs, upstream source, and the history of the affected structures. No OMP, messenger SDK, or provider package is patched.

## Responsibility transferred in this pass

| Feature | Mechanism owner | Removed or simplified application implementation |
| --- | --- | --- |
| Discord Gateway | Twilight `Shard` and its queue | Authentication handshake, heartbeat, session resume and reconnect protocol in the old socket/session implementation. |
| Discord REST and operator commands | Twilight HTTP | Custom request machinery, rate buckets, header parsing and release-publication cooldown tables. A confirmed rejection remains distinct from an uncertain mutation. |
| Discord permission calculation | Twilight `PermissionCalculator` and native permission types | Handwritten everyone, role and member overwrite algorithm. Fresh account, guild, role and channel identity checks still select the input. |
| Discord voice | Songbird `Driver` | Local voice WebSocket protocol, UDP/RTP handling, DAVE implementation and Discord-side Opus transport. Retired `voice_wire.rs`, `rtp.rs`, `dave.rs`, `codec.rs` and DAVE implementation tests. |
| OpenAI API voice | Official `OpenAI` / `LiveWS` | Raw WebSocket construction, provider frame parsing and ping handling. Selected models, voice settings, bounded PCM and written work confirmation remain application choices. |
| Slack Web API and uploads | Official `WebClient` | Raw API/error-envelope handling and the application's multi-step file-upload protocol. The SDK performs upload V2. |
| Slack Socket Mode | Official `SocketModeClient` | Custom socket handshake, heartbeat, reconnect and ACK protocol. Work-admitting events are ACKed after native durable admission; ignored, rejected and intermediate UI events can receive a transport ACK without admitting work. ACK callbacks remain bound to the original socket. |
| Telegram API and polling | grammY `Api`, `InputFile`, `Bot.start` | Raw Bot API client and handwritten getUpdates loop. Public API transformers bridge the durable cursor and admission transaction without copying the SDK poller or accessing private fields. |
| Discord/Kakao Markdown | pulldown-cmark | Local Markdown parsing. Destination layout, splitting, and preserving malformed table content remain rendering policy. |
| Recovery session | OMP `AgentSession` via the public root-command session factory | Rust reconstruction of prompt start, assistant completion and session settlement. SDK prompt/run-end/settlement/flush now determine the result. |
| Host terminal projection | OMP `RpcFrameEncoder` | Rust semantic shrinking, per-peer terminal-prefix snapshots and duplicate encoder state. Current SDK clients negotiate v2; oversized pre-negotiation frames are explicitly refused rather than rewritten into a successful empty terminal. |
| Model journal and native capability readback | OMP `SessionEntryIndex`, `resolveExactModelIdentity`, current owner state | Handwritten branch walking/model resolution and compatibility fallbacks for old cursor, catalog and effort capabilities. |
| Subscription audio timing | Tokio interval with missed-tick skipping | The private frame clock and its implementation tests. WebRTC/Opus already own the underlying media protocols. |

The shared SDK child pipe is intentionally small and has no replay log, persistent queue, execution engine or delivery authority. Gateway owns process lifetime; the platform SDK owns network reconnection. A dead child fails outstanding calls as uncertain. Restarting intake starts a fresh child only after closing the old one and reauthenticates the same bot/application before resuming the saved admission position.

## Whole-codebase ownership map

Every authored source file belongs to a family in the companion inventory. Some files contain inline Rust tests; they are included in source totals and are not described as pure production lines.

| Source family | Existing or new SDK responsibility | Application responsibility that remains |
| --- | --- | --- |
| `src/omp`, Host extension and SDK helpers | OMP sessions, prompts, goals, tools, compaction, abort, native settlement, journal reading/indexing, settings and model/preset resolution. | Bind an original authenticated request to an exact native session, approval context and installation. |
| `host-owner/src` | OMP owns execution and terminal message semantics; Tokio/nix own I/O and OS operations. SDK helpers interpret native persistent data. | Detached process custody, exact child exit, peer admission, bounded cross-language framing and original request correlation. |
| `src/runtime` | Native outcomes, quota classification, journal branches, available models and effort choices come from OMP. | Conversation placement, host budget, owner revisions, durable inbox/outbox, approval routing and reporting. |
| `src/worker`, `src/lane`, lane extension | Stock OMP owns each lane's execution, tools, goals and model state. | Remote/local enrollment, workspace identity, independently resident lanes, leases, placement and original topic routing. |
| Worker-memory modules | Native OMP/Mnemopi owns ordinary memory, retention, recall and embeddings. | Existing private-bank/profile bindings and cold-restore checks remain. The unreachable older-bank cross-worker import/export pipeline and bundle are retired; current status explicitly reports the unsupported SDK operation. |
| `src/group`, group runner | Installed OMP executes the selected model and tools. Git creates the isolated worktree. | Group-room audience, restricted source context, temporary checkout and response limits. |
| `src/routing`, `src/messaging` | OMP journal readers supply native conversation evidence; platform SDKs send the result. | Logical topic bindings, human-readable messages, per-platform limits and attachments. |
| `src/cron` | cron-parser owns calendar expressions, time zones and the next occurrence. | Atomic durable occurrence admission, at-most-one outstanding job, original source and uncertain-run holds. |
| `src/pr` | Official `gh` owns GitHub authentication, requests and pagination; OMP owns review execution. | Repository/actor/exact-commit selection, review/check policy, approval and uncertain merge reconciliation. |
| `src/storage`, `gateway/src/store` | Bun SQLite/rusqlite own persistence and transactions. | The coordination schema: original requests, bindings, authorization, receipts and outbox state. It is not a duplicate OMP transcript. |
| Discord adapter | Twilight owns Gateway, REST, rate limits and permission arithmetic. | Owner/guild/channel scope, interaction source, durable admission, catch-up in known routes and delivery identities. |
| Discord voice | Songbird owns Discord voice networking and encryption; OpenAI Live SDK owns API provider sessions. | Explicit start/stop, allowed room and speaker, audio bounds, immutable work consent and written confirmation. |
| Subscription voice | Installed Codex app-server owns account authentication; WebRTC and Opus libraries own ICE, DTLS, SRTP, SCTP, packetization and codec. Tokio owns the send clock. | The current subscription-specific call/sideband contract, same-account scope and a small loss-gap playout policy. |
| Slack adapter | Official Slack SDK owns APIs, upload V2 and Socket Mode. | Workspace/user/channel scope, original socket ACK admission, durable message receipts and exact manifest preservation. |
| Telegram adapter | grammY owns API requests, file forms, polling and polling retry timing. | Real owner identity, durable cursor, ordered admission, refusal of an existing webhook and uncertainty classification. |
| Kakao adapter | Existing operator bridge owns Kakao integration; pulldown-cmark parses output. | Fixed personal chat identity, bridge generation, deterministic push ID and original delivery receipt. |
| Gateway server, adapter hub and picker | Axum/hyper/Tokio own local transport; SDKs implement external operations. | Scoped messenger operations, original approval/selection, native readiness and bounded attachment service. |
| Gateway lifecycle | OS/Tokio/nix and the public OMP session factory provide execution primitives. | One owned HEAD, physical startup/exit, restart handoff, maintenance and repair authorization. |
| CLI/config/operator | Native OMP settings/presets and platform SDKs perform their respective operations. | Configuration, credential presence, operator intent, one-shot command registration and private CLI lease. |
| SDK bridge | Public package clients own service behavior; Node/Bun/Tokio own local streams/processes. | Package identity, process lifetime, bounded messages and failing an outstanding call without replay. |
| Packaging/build/upgrade scripts | Bun, Cargo, Git, platform services and stock OMP are invoked through their published tools. | Artifact/provenance selection, license staging, exact installation and exit verification. |
| Tests and fixtures | Real installed SDKs and stock OMP run against private loopback consumers. | User-visible authority, admission, recovery, delivery and shutdown assertions. SDK internals are not copied into a second oracle. |

## History distinguishes mechanisms from product guarantees

| Historical change | Evidence | Decision in this pass |
| --- | --- | --- |
| `151cfd4`, Gateway/Host move to Rust | The parent revision imported Slack `WebClient`/`SocketModeClient` and grammY `Api`/`InputFile`. The commit explicitly kept SDK-dependent work short-lived and trimmed resident dependencies. | Reverse that dependency-avoidance decision for platform protocols; accept SDK processes and their memory cost. |
| `720764d`, native operator/relay/attachments | The stated purpose was keeping writes tied to the CLI lifetime and verifying immutable attachment receipts. | Replace protocol implementation with SDKs while preserving the private lease and attachment provenance. |
| `94b6072`, hibernation and ordered recovery | Queued work must resume against the exact session/profile/model route; only unfinished history resumes in its original order. | Delegate session interpretation to OMP, retain durable source ordering and original ownership. |
| `52cc6d7`, Slack parity | Exact send receipts, original source/review authority, and non-delivery versus retry scheduling were explicit requirements. | Keep those product contracts while replacing Socket Mode, upload and Web API mechanisms. |
| `1907e4b`, subscription voice | Rust audio/sideband had bounded buffers; Codex remained login authority and work required written confirmation. | Retain account and confirmation policy; use media SDKs and Tokio scheduling. Public API voice additionally moves to official LiveWS. |
| `4997f3e`, scoped model selection | Owners can change HEAD or the bound lane and reconcile an uncertain choice without replaying work. | Read native catalog/effort/journal state through OMP while retaining exact user-choice correlation. |

## Why some large structures remain

The intent is to remove ownership of platform behavior, not merely replace function names or move files.

### Receipts and uncertain mutations

OMP settlement is now read from OMP. Messenger transport outcomes come from the platform SDK. The correlation between an original Discord/Slack/Telegram request, native work and a confirmed outbound message is still application data. No SDK atomically commits that entire path.

A lost response after a write does not prove a rejection. The SDK bridge therefore does not retry outstanding calls when it recreates a child. Explicit platform rate-limit rejection can use the relevant SDK/retry policy; ambiguous transport failure cannot authorize another send. Native completion also cannot be presented as external delivery.

Discord presence reports that an update was queued, not that a remote observer has confirmed the indicator. The old `lastSent` field is now `lastQueued`.

### SDK process recovery

Official SDKs handle network reconnects in their own process. They cannot restart their hosting process after a crash. Slack and Telegram intake therefore supervise only that process boundary: drain/close the old client, fail outstanding requests, create a fresh SDK instance, reauthenticate and resume durable intake. The general API accessor does not race intake to independently replace a dead cached client.

### Native workers and pools

The Rust owner still provides bounded JSON/v2 chunk transport across its process
custody boundary. It no longer decides which assistant content to remove or
reconstruct. Replacing that transport with another codec daemon would require
new per-peer FD/server custody and another private protocol; there is no public
Rust OMP codec to call directly. The production local and SSH clients use the
public RpcClient and negotiate v2 before issuing work. The real stock-OMP
large-history consumer verifies that SDK terminal content crosses this boundary.

OMP's public subprocess/follow-up APIs can keep and revive a child, select a model
and working directory, and preserve extensions. They are not dismissed as
ephemeral. Its public WorkPool owns a process-local registry, round-robin items
and sequence IDs; releasing the parent owner closes/removes those pools. The
worker-thread pool schedules local Bun workers within that parent.

The existing lane queue binds an original messenger request, approval and audience
to a fixed persisted lane and an enrolled local/SSH workspace across HEAD replacement.
The public pool does not hydrate that source queue or attach an already-running
SSH owner. Wrapping every lane in another pool would leave the durable store and
add a second queue. Lane execution already belongs to stock AgentSession through
the native RpcClient, including child tasks, abort and compaction.

### Scheduler and GitHub automation

OMP's public `PromptScheduler` is a session-scoped one-shot prompt scheduler whose persistence boundary follows delivery. It is not a replacement for the cron occurrence and coordination-store admission transaction. The existing cron parser already delegates calendar semantics.

GitHub operations already use the official CLI, including its authentication and paginated API transport. Replacing `gh` with another HTTP wrapper would not remove exact-SHA/actor/approval policy and would add a second authentication path.

### KakaoTalk

Kakao now documents a Bot API with partner enrollment and bot credentials. It uses bot/group identities rather than this application's existing personal-chat bridge identity and delivery receipt. Switching accounts and chat contracts would be a product migration, not an equivalent SDK substitution. The current bridge remains; the handwritten Markdown parser does not.

Primary sources: [Kakao Bot API](https://developers.kakao.com/docs/ko/bot/common), [Gateway](https://developers.kakao.com/docs/ko/bot/gateway).

### Subscription voice

The official OpenAI Live SDK supports the public API endpoint used in API mode and now owns it. Its public sideband client attaches through `/live/sessions/{session_id}/attach`. The existing subscription flow uses the installed Codex account broker and a different subscription call/sideband contract. The published Codex TypeScript SDK exposes task/thread execution, not a compatible account/voice client.

Starting an additional Codex task thread would add an execution owner and change product behavior. Subscription account and call glue therefore remains; no private SDK fields or patched endpoint implementation are used to disguise compatibility.

The WebRTC media SDK's `SampleBuilder` buffers until a later RTP timestamp is available; public `pop()` does not flush the last audio packet after a wall-clock loss gap. Substituting it directly can retain the last syllable indefinitely when no next packet arrives. The current bounded gap playout remains, while its separate send-clock implementation is removed.

Primary sources: [OpenAI Live TypeScript API](https://developers.openai.com/api/reference/typescript/resources/live/methods/connect), [Codex app-server](https://github.com/openai/codex/blob/main/codex-rs/app-server/README.md). The precise media behavior was checked in the installed `webrtc-media 0.17.3` public source.

### Ordinary memory and retired cross-worker synchronization

OMP 19.6 exposes native memory through a public worker-bank proxy. The old custom
importer and exporter both rejected this proxy, so normal hosts could not use the
older direct-bank sync path. The public proxy provides remember, get, update,
forget and recall; it does not provide batch import, caller-assigned IDs or
conditional insert. Its content/session deduplication can rewrite an existing
native row's source, scope and trust on the first remember call. Forget deletes
the row without an import tombstone. Application receipts cannot prevent that
first collision, and replaying remember can resurrect a forgotten fact.

The unused direct-bank pipeline, controller polling/receipt hooks, exporter,
import-specific bundle preparation and implementation tests are removed. The
current sync view reports unavailable instead of preserving an old successful
status. The example configuration no longer offers the retired sync option;
existing configurations still parse. Ordinary native memory remains enabled, and existing private worker-bank
bindings and profile files remain usable on cold restore. Existing memory and
proof database files are not deleted. No second Mnemopi instance opens the same
database as a workaround. A provenance-prefixed note import would be a new
product behavior and another receipt pipeline, so it is not added here.

The public API and the content/session update behavior were checked in installed
`mnemopi/bank.ts`, `mnemopi/store-protocol.ts` and
`@oh-my-pi/pi-mnemopi/src/core/beam/store.ts`.

### Superkit and persistent compatibility names

Native OMP discovery, extension loading and settings remain authoritative. Superkit's managed release installer retains immutable release provenance and an atomic active-revision pointer; the generic plugin installer does not own that deployment transaction.

The preceding debloat commits removed retired Superkit commands and observers. At the time of this review, ownership markers, managed paths and environment variables still used earlier names. Native discovery recognized the retired package name only to exclude duplicates.

## Dependency and resource tradeoff

Exact versions were refreshed from authoritative release/registry endpoints on 2026-12-13:

| Dependency | Version |
| --- | --- |
| OMP SDK and stock CLI | 19.6.0 |
| Latest Superkit release selected for compatibility validation | 0.7.0 |
| Twilight Gateway/HTTP/Model/Util | 0.18.0 |
| Songbird | 0.6.1 |
| Slack Web API / Socket Mode | 8.8.0 / 3.2.0 |
| grammY | 1.48.0 |
| OpenAI | 7.74.0 |
| pulldown-cmark | 0.13.6 |

The tradeoff is more dependency code and private Bun SDK processes for configured Slack/Telegram connections and an active API voice call. Source reduction is measured only in application-authored code; it does not imply a smaller dependency graph, lower RSS or measured lower latency. Connections and clients are reused. The parent pipe carries no independently persisted work.

Native release builds continue to stage the locked dependencies' license texts and source references. Existing third-party provenance is preserved.

## Measured reduction

The final frozen source snapshot contains 579 authored source files and 170,003 physical lines. Every counted file is assigned to an ownership family; no additional authored JavaScript, C/C++, TSX/JSX, Go, Zig, Swift, Ruby or Perl sources were found outside the counted extensions.

| Scope | Original baseline | Before this SDK pass | Frozen source |
| --- | ---: | ---: | ---: |
| All authored source, including tests | 189,384 | 175,782 | 170,003 |
| `test/` directory | 78,228 | 65,963 | 64,792 |
| Outside `test/`, including inline Rust tests | 111,156 | 109,819 | 105,211 |

This pass removes a net 5,779 source lines. Cumulative reduction is 19,381 lines, or **10.23%**, against the original baseline; the 50% target has not been reached. The source hash is `6716e5f3b7f1125ddd9cd8d9098094cfeef17727fc2a4803c7e97640aa0f7b2e`. Dependencies, lockfiles, documents and generated build output are excluded. The inventory records individual file hashes and the counting method; neither the outside-test count nor the ownership-family count is a claim of pure production-code size.

## Verification and limits

The final `bash scripts/test-omp.sh --latest` gate exited **0** on the frozen source above. The source and dependency hashes matched before and after the gate.

| Final gate phase | Result |
| --- | --- |
| Fresh stable OMP selection, checksum/version check and Superkit preparation | OMP 19.6.0 / Superkit 0.7.0 passed |
| Native build and TypeScript check | Passed |
| Head core / Host owner / Gateway Rust tests | 5 / 37 / 365 passed; 0 failed; 7 ignored |
| Bun suite | 2,899 passed; 0 failed; 10 skipped; 49,529 assertions across 100 files |
| Bun suite duration | 558.30 seconds |
| Diff whitespace check | Passed |

Additional opt-in evidence includes a real loopback SSH native-memory cold reopen (1 pass, 44 assertions), isolated native repair (1 pass), and isolated native repair-profile startup (1 pass). Default-gate exclusions remain separate from these results. The verification record preserves all earlier failed integration attempts, their corrections, supplemental commands and log hashes. Final fixes included lane-only capability validation, Slack receipt-time readiness, and current SDK-compatible test fixtures; existing behavior assertions were retained.

The verification record is the authority for exact final results. The most important boundaries are exercised with real SDK clients against local servers: Discord identify/resume/presence, REST certainty, voice media and close, Slack original-socket ACK and upload bytes, Telegram durable offset/admission, SDK child death/recovery, OpenAI Live model/audio/draft/close, and native OMP repair and model switching.

The real repair consumer uses a disposable HOME with an OS sandbox that denies outbound network and permits loopback/Unix sockets. It exercises native approval, original requester, confirmed diagnosis delivery before action, action denial, at-most-once application, postcondition and child cleanup.

No live bot login, provider inference, external message, deployment, push or restart of the user's running instance is part of this verification. Default-gate skipped and ignored counts are reported separately from passes. Additional SSH cold-memory and isolated repair runs identify their opt-in scopes explicitly; other skipped tests remain unrun. A local commit and a successful test gate establish the checkout, not a deployed installation.

The original 50% target remains a target. The final count artifact reports the measured reduction without counting lockfile growth, prose shortening or dependencies as removed application code.
