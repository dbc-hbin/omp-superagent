# Messaging and authority

[Architecture](../../DESIGN.md) · [Execution and coordination](execution.md) · [Operations](../OPERATIONS.en.md)

## Transport and identity

The [native Gateway](../../gateway/src/main.rs) owns credentials, the
[adapter hub](../../gateway/src/adapter.rs), SDK connection lifetimes and authenticated
messenger effects. At least one adapter is required; all configured adapters run
together. The [head runtime](../../src/runtime/controller.ts) owns conversation routing and
approval handling. It uses the Gateway's typed local Messenger interface, not
platform SDKs, arbitrary URLs or a generic RPC tunnel.

`/repair` opens a fresh stock OMP session and submits the packaged repair skill,
the configured instance coordinates and live status evidence. It does not replace
HEAD. The target workspace is an explicit diagnostic coordinate, not a source of
repair-session settings or approval authority. Stock OMP loads the packaged repair tools rather than discovered workspace
extensions. Inspection uses the live status projection and verified guide bytes,
not a second resolver opening a model-supplied pathname. A completed diagnosis
reports healthy, blocked, or a Gateway-observed action. A diagnosis receipt never
unlocks ordinary tools. The original conversation must confirm delivery of the
bound operation, target and precondition before OMP can request that exact action
under its normal approval policy. The Gateway applies and verifies it at most
once, separately from the model's conclusion. Its repair-only delivery ledger
remains usable while HEAD's normal effects are fenced during hibernation.
Healthy, blocked, failed and completed runs close without an operator close
command. Original-route answers and cancellation remain available; free-form
follow-ups cannot redefine this job. An interrupted attempt is never replayed.

The operator is shared; routes are not. Bind each source and effect to platform,
authenticated account, owner authority, conversation and physical thread, plus a
logical topic where applicable. Preserve signed Telegram chat IDs and Slack
timestamp strings. Do not infer identity from display names or content. A logical
topic is a binding key, not a fabricated conversation or thread ID.

| Adapter | Authentication and recovery boundary |
| --- | --- |
| [Discord](../../gateway/src/discord.rs) | Discord Gateway and REST verify the bot/owner and configured guild and parent-channel allowlists; owner one-to-one DMs are separately allowed. History recovery is for known routes after their saved cursors, not unseen chats or all edits/deletions. |
| [Telegram](../../gateway/src/telegram.rs) | Bot API `getMe` identifies the bot. Use the configured real owner and allowed chats; anonymous, forwarded, bot-mediated and business identities do not confer authority. Long poll only after startup approval reconciliation; refuse an active webhook without removing it. |
| [Slack](../../gateway/src/slack.rs) | Socket Mode and the Web API, with bot/workspace and active human owner checks and actual channel membership. No group DMs or public HTTP endpoint. Known-route history is limited by cursors, scopes, membership, retention and rate limits. |
| [KakaoTalk](../../gateway/src/kakao.rs) | No Kakao login. Polls an operator-run [loopback bridge](../kakao-bridge-protocol.md) with a dedicated token over a proxy-free, redirect-free client. Admits only rows whose sender, chat and numeric log ID match the configured owner one-to-one chat, at most once per log ID. A first contact or inbox generation change saves a baseline instead of replaying history. Replies carry deterministic push IDs; the bridge fixes the destination. Approval cards are cancelled with a notice, never accepted. No threads, attachments or group rooms. |

Set `discord.requireAddressing` to `true` to filter ordinary owner messages in
allowed Discord guild parent channels and threads not created by this bot,
including message edits and history catch-up. The default is `false`. Addressing
can be an actual mention of the authenticated bot, a verified reply in that
conversation to a message it authored, or a configured `discord.addressNames`
match. A name is nonempty ASCII alphanumeric, matched as a whole word without
regard to ASCII case, and qualifies only an ordinary owner request that does not
mention someone else. The name remains in the request text and does not address
privileged commands. Copying a bot message does not establish a reply.
Authorized threads created by this bot can continue without addressing. A parent
in `discord.openChannelIds` must also be in `allowedChannelIds`; it opts the
parent and its threads out of addressing for ordinary owner requests only.
When addressing is enabled, verified inline mentions of this bot are removed
from ordinary owner input in guild parent channels and threads so a text command
can still parse as a command.
The owner, guild and parent-channel checks still apply. Owner DMs, Discord
application commands, approval components and restricted group rooms retain
their existing policies.

The owner can opt an exact Discord channel or thread into collaboration with a
specific bot via `/collab`. Only an authenticated owner interaction on the
original app's card can change the durable grant for that bot and destination.
Opening a parent for ordinary owner requests grants no bot access. A parent
grant does not cover its threads; a thread grant does not cover the parent or
any sibling. Gateway live and history ingestion use the same author and grant
checks. An approved bot need not mention this bot, and a new grant does not
replay older messages. The source remains a bot task, not an owner control or
approval response; ordinary execution follows the existing tool approval rules.

The Discord Gateway checks the canonical public GitHub release feed and sends
a newer stable version to the authenticated owner's one-to-one DM, not to a
guild or work topic. The opt-in `discord.releaseUpdates` adds a string select
bound to that original app, DM and message. Only the exact selected version
and archive digest can enter the ordinary durable inbox as a release intent.
If the click arrives before its card's POST receipt, it waits only for that
card within Discord's callback window. The selection and inbox event commit
together. Twilight owns REST buckets and retries an explicitly rejected 429
within the bounded request. The per-version publication claim remains durable;
an interrupted or uncertain request is never reposted after restart. There is
no separate persisted release cooldown or retry scheduler.
Typed `/restart` carries no release authority. A successful interaction
response or delivered acknowledgement is not update completion. The same
owner-DM selection works with OMP or AGY HEAD. Completion requires the
selected Gateway to confirm the restored session and native settings.

An ordinary message from the configured owner in an allowed guild but excluded
parent channel is not admitted or answered. Once routing identifies the
exclusion, the Gateway can log only the guild, destination and parent IDs, at
most once per second per Discord adapter, with no additional metadata lookup.

Standalone owner preferences, such as the shared reply voice, cannot be set
through a reply, forward, or attachment. Adapters keep that provenance even
when a Telegram external reply, Discord forward, or Slack shared attachment
has no usable in-route snapshot. This marker does not change routing or message
identity and does not import external reply content.

Twilight owns Discord discovery, session-start limits, heartbeat, sequence,
identify/resume and reconnect. The Gateway records each pending owner-message
candidate before processing the next inbound frame. Until it verifies the sender and route, it keeps
only lookup coordinates and revision evidence, not message or attachment
content. A reply lookup can be retried; it must not substitute a newer edit
or replay a voice command.

The same Twilight HTTP client handles message, interaction, thread, attachment
upload and release API requests; operator command registration and profile
changes also use Twilight. Transport errors and server failures do not replay
mutations. The application retains exact source and destination checks, bounded
effect deadlines and durable delivery uncertainty. Public permission calculation
uses fresh guild/member/role data rather than a separate overwrite algorithm.

Waking HEAD on the same connected Gateway drains the durable inbox in order;
it does not start a baseline history sweep. On a fresh Gateway, HEAD pins
known authorized cursors before intake. The startup history request goes behind
existing ingress, subject to the initial approval barrier. Each Discord or Slack
transport gap carries its own exclusive history cutoff, even if HEAD processes
it much later. A failed read keeps that gap in its inbox position and retries
only the unfinished pinned routes, including after HEAD replacement. A live
receipt keeps its original place relative to slash commands. A distinct history
revision of that pending message stays in the durable inbox after the original,
where it can inherit the original physical route and logical topic. Already
admitted inputs and their external effects are not executed again.
When Slack packet normalization changes, the Gateway matches exact retained
receipts from Gateway or HEAD (including deferred routing) before admitting a
new projection. Legacy `!usage-reset` text and attachment-based revision IDs
do not authorize another effect. If a Gateway receipt was lost after HEAD
persisted a message or edit, the pending event keeps that retained clock on
retransmission. Only the two exact old and current JSON representations derived
from the same verified Slack timestamp are equivalent; a different payload is
not. Slack broadcast events are references; only the exact owning reply can
establish its text and attachment evidence. A temporary Slack lookup failure
does not acknowledge an unverified broadcast as consumed.

### Account presence

`messenger_presence` controls only the authenticated bot on the original owner's
messenger. On Discord the SDK queues the requested status
with no activity payload or privileged member presence subscription. Explicit
stop sets invisible; it does not close the socket or stop intake. IDENTIFY starts
invisible; after authenticated READY/RESUMED the Gateway queues the durable
desired setting, or online by default. This prevents reconnect from reasserting
an obsolete online intent. `lastQueued` reports submission to the SDK, not a
remote readback of the dot. Intent ordering and presence-specific spacing remain
application responsibilities.
Presence is not HEAD readiness, message delivery or lane progress. The Slack
Events API bot indicator is configured in app settings; Telegram's Bot API does
not offer this operation. No personal credentials or second client are used.

## Restricted group rooms

`groupRooms` opts a specific server/workspace/chat and parent channel into a
different scope. Its existing platform allowlist and an explicit, nonempty
allowlist of stable human user IDs must both match. Child threads and forum
topics inherit the parent policy. The owner is not privileged in that room;
the owner DM and other owner-authorized routes remain unchanged. A platform
administrator, moderator, mention, quoted sender, forwarded message, bot, or
webhook is not an operator grant. There are no wildcard or open group grants.

| Room mode | Explicit input | Authority and output |
| --- | --- | --- |
| `request` | `!request TEXT` | Save the original request in the local operator inbox and post only a receipt. No inference, approval, assignment, or execution. |
| `chat` | `!ask TEXT` | One fresh tool-free OMP turn with the dedicated group model; only its bounded text answer can return to the original scope. No owner context, transcript, resources, or attachments. |
| `work` | `!work TEXT` | One bounded stock OMP run in a new detached Git worktree for the configured repository, with only scoped file operations. No shell, Git mutation, external tools, approvals, or access to owner sessions. The room gets fixed status text, not the model's answer, file paths, diffs, or artifacts. The operator inspects the local worktree. |

Telegram also accepts a real bot-command entity `/request@BotUsername`,
`/ask@BotUsername` or `/work@BotUsername` addressed to the authenticated bot.
No unrestricted conversation, owner slash controls, card actions, edited
messages, or owner history backfill. Only original messages within the live
five-minute admission window can become new group work; after durable admission,
local recovery uses the original request rather than platform history.

A separate ingress event records the authenticated user as well as the immutable
physical route, original message ID and normalized policy revision. It cannot
be delivered to owner intake. The room and sender are checked again before
execution and sending. Only the matching registered controller may request a
group reply; the Gateway takes its destination from the original durable group
event. Per-room daily admission caps and one active restricted runner bound
work. A work request must receive a confirmed kickoff before the runner starts.
Persist the execution claim and response attempt before starting them;
an interrupted runner or ambiguous send is never replayed. `omp-sa group`
reads this local record without a model turn. This is an application-level
boundary: a worktree is not an OS sandbox, and approved repository data may
be sent to the configured group model. Do not authorize a private repository
or provider that should not see this data.

Stock OMP can expand inline file references even with no tools enabled. The
[restricted runner](../../src/group/group-runner.ts) therefore sends group input as
JSON-quoted data with file-reference characters escaped. A fresh private
profile and scratch cwd exclude owner settings and session context. The
profile selects one model's API without enabling provider endpoint detection.
Worktree access goes only through the dedicated file tools. Group chat uses native
`--no-tools`; group work uses an exact trusted extension and explicitly selects
its three tools because stock OMP disallows extensions with `--no-tools`.
Process exit alone is not a successful group turn: the runner also requires a
matching terminal native result.

## Durable admission and recovery

```mermaid
sequenceDiagram
    participant M as Original messenger
    participant G as Gateway and ingress ledger
    participant H as Head and coordination store
    participant L as Managed lane
    M->>G: Owner input or approval callback
    G->>G: Persist original ID, route and authority
    par Platform acknowledgement
        G-->>M: ACK or cursor advancement
    and Head intake when ready
        G->>H: Deliver in order
        H-->>G: Durable admission receipt
    end
    opt Head explicitly delegates
        H->>L: Source-bound native dispatch
        L-->>H: Durable progress or outcome report
    end
    H->>G: Output bound to the selected original route
    G->>M: Scoped delivery
    G-->>H: Delivery receipt, definite failure or uncertainty
```

Gateway admission, platform ACK, head receipt, native prompt admission, native
settlement, task acceptance, and external delivery are separate facts. The
[Gateway ledger](../../gateway/src/store.rs) persists before ACK or cursor
advancement and before handing the event to the head; these two paths do not
wait for each other. The Gateway replays by stable identity. The head durably
deduplicates the original event and any distinct edit revision. A permanent denial
may be recorded as rejected; handler, store or transport failures do not turn an
unresolved event into a denial. Preserve pending order and recover connectivity
with bounded backoff. A held event does not block the initial approval recovery
barrier or selected priority owner controls (`/restart`, `/stop`, `/stop head`,
and a fresh `/reset`). Only the Gateway's original admission can mark a reset
command. History, deferred messages and older unmarked receipts cannot reset HEAD.
During a hold the Gateway selects the barrier first, otherwise the earliest
eligible control, without reading ordinary message bodies. Ordinary intake
keeps its order. After the first approval barrier, a head outage
does not close Gateway admission. Reconnecting does not replay already submitted work.

[Messenger history](../../src/runtime/messenger-history.ts) resumes only the exact
Gateway-ordered gap, keeping each physical route's oldest cursor pinned before I/O.
A failed read retains its sequence and unfinished routes; Gateway delivery owns
serialization and retries. An approval-only reconnect does not sweep history.

The head receipt does not wait for a [historical topic search](#topic-routing-and-controls),
which may read large native journals. An input that needs one is appended to a
durable deferred-routing queue in the coordination store (one ordered row per input),
receipted, and then searched and admitted in the background. Until it is admitted,
later ordinary inputs of the same physical channel or DM (including its threads
and logical topics) queue behind it; other conversations are not held. A
redelivery of a queued input shares the store's immutable-payload and signed
attachment URL reconciliation. Fresh `/restart`, `/stop head`, and
`/stop <exact authorized lane-id>` bypass deferred waiting, including after
restart. A bare `/stop` (`!stop` in Slack) bypasses failing admission only in an
already-bound physical Discord or Slack work thread, and only if the message does
not reference another target. On Slack, the thread's root can be a placement
receipt, so it must not resolve to a workspace question, a separate placement
or an unverified target. Bare DM and reply-relative stops wait for earlier
routing, rather than choosing today's apparent target; edits cannot acquire
priority. Global HEAD stops and
lane-specific stops snapshot receipt order across both queues. A later resume
waits for an older deferred stop of that exact lane without being cancelled by
it; other lanes' work is independent. A legacy pending queued choice, including a Slack
message with fractional milliseconds, fences the automatic history choice like
an unreceipted Gateway event. Only a delivered question with actual historical
candidates starts a timer; an empty or failed lookup does not authorize work. A
failed admission stays first in its conversation and is retried with bounded
backoff; a permanent denial is dropped. The queue survives a restart and resumes
in order once intake is ready. On first opening an older store, HEAD migrates the
previous `intake:deferred-routing` array in order and removes it in the same
transaction. Do not downgrade a migrated instance with deferred inputs pending.

Telegram persists its per-bot offset after admission and acknowledges it with the
next `getUpdates`. grammY owns the Bot API client, long-poll lifecycle and read
retry timing in a private SDK child. Its public API transformer waits for native
batch admission and obtains every offset from the persisted cursor; its internal
last-tried update never authorizes acknowledgement. Stopping cancels an unfinished
admission wait and skips the SDK's final acknowledgement poll. Startup checks
webhook configuration without calling `deleteWebhook`.
There is no Bot API history fetch; recovery cannot exceed its
24-hour update retention. Omit the previous offset after 24 hours of inactivity,
missing/invalid observation time or clock rollback. Stable message and
callback-query identities, not a presumed globally monotonic update ID, deduplicate
redeliveries and approval progress. If command normalization changed between
admission and redelivery, the Gateway also checks the exact earlier projection
of that same incoming message. A match keeps the first receipt and lets polling
advance; a changed payload under the same identity remains a conflict.
Telegram code, preformatted text and blockquotes can contain command examples:
a slash verb inside one is literal text, not an owner control. Formatting only
the arguments does not disable an otherwise valid command.

Slack's official `SocketModeClient` owns connection establishment, heartbeat,
reconnection, envelope parsing and socket-bound acknowledgement callbacks. Work
acceptance waits for native durable admission. Ignored, rejected and intermediate
UI events can receive a transport ACK without admitting work; an empty SDK ACK
is valid wire output, not an application response. `WebClient` owns Web API
serialization, scope metadata, platform errors and the external file-upload
sequence. Mutation clients disable both general retries and automatic rate-limit
retries. Confirmed delays outside JavaScript's safe integer range remain a
rejection without a schedulable retry time. No child request is persisted or
replayed by the private process bridge.

If a local Slack or Telegram SDK process ends unexpectedly, the intake task
finishes its existing dispatchers, closes and reaps that exact child, then
replaces its cached client and verifies the same bot identity. It resumes
admission from durable cursors and source receipts. Outstanding SDK calls fail
without replay; an uncertain post is not resubmitted by the new child. Ordinary
API callers never replace a failed client independently. A stop interrupts the
restart delay and initialization; an explicit authentication or identity refusal
stops intake. Restoration authentication uses grammY `Bot.init` and a separate
Slack read client with native retries. Temporary transport, server and rate-limit
failures keep restoration pending, including after an SDK retry budget ends;
mutation clients never inherit those read retries. Remote connection retry and
polling remain SDK responsibilities.

Telegram menu/profile operations use grammY and Slack command registration uses
`WebClient`. The operator's parent lease, exact bot/workspace checks and
authoritative readback remain required. Slack manifest export retains original
JSON bytes through the SDK's public fetch hook so updating supported commands
cannot round unrelated numeric values or rewrite unknown configuration.

### HEAD replies while jobs are running

A completed HEAD prompt with a final answer can release its messenger request
at a native yielded pause. The managed Host must attest that all remaining
wakes are running root jobs, and the controller must have observed each job's
launch under this or a previously released request. Another owner prompt can
enter using fresh state and journal evidence. The native session remains
busy for restart, reaping, recovery, and model maintenance; the jobs keep
running.

Before release the controller persists the job, its observed launch call and original
input under the exact HEAD generation, session, PID and SDK instance. Reattachment
uses the original request’s journal cursor and matching launch to recover missed receipts without replaying
a prompt or sending an unverified assistant reply. A restart fence delays messenger
delivery, not the durable recording of a completion.

Structured completion IDs link a later job turn to its originating request
and route. A standalone reply for one proven origin uses the durable outbox
for that origin. If a completion is folded into another conversation's
foreground turn, the controller sends the attributable native result to the
job's origin, not the mixed assistant text. A foreground answer observed
before the foreign completion is still sent to its own conversation. If a
native batch cannot be split by origin, only individually identified job
receipts are sent.

Same-conversation Discord and Slack HEAD steers share one final answer. When the
native session has observed a steer before that answer and completed its
correlated prompt, the controller records its physical source with the answer.
The opening request may be a Discord application command with no physical
message of its own. An unrelated background result or notification cannot
prove that a joined message was answered, even in the same topic. A clean
answer observed before that input can still provide proof if selected for
delivery. An observed job launched in a continuation proved by a completion
from the same request can contribute to its answer.
Once the messenger confirms the answer's message ID, the outbox queues a short
notice for each distinct joined message. Discord replies to that exact input.
Slack verifies the original owner and bot answer in the same physical route and
links to both using `chat.getPermalink`. A confirmed rate limit before the notice
was posted leaves it pending until the provider's retry delay, for up to two
retries. An uncertain post is not retried. A missing or unverifiable source
cannot fall back to an unanchored notice. This does not duplicate the answer or claim that each
request's work succeeded. An uncertain or failed answer send does not produce
a link.

### Uncertain submissions

Do not replay an ambiguous native prompt, approval response or external mutation.
[HEAD recovery](../../src/runtime/head-recovery.ts) reads the SDK's active native
branch and terminal assistant outcome. Durable admission metadata binds the
original request, session, file, generation, cursor and authorized steering cohort;
an exact outbound prompt digest also binds inputs without the runtime context
fence. SDK branch, user-provenance, pending-tool and restorable-turn readers own
execution interpretation. A reset, foreign request, missing source, pending tool
or unfinished native turn cannot supply completion.

After native quiescence is confirmed and all external effects are terminal,
reconciliation settles the original input and restores its answer through the
same source-bound outbox ID. It uses no recovery model prompt, special recovery
tool or parallel decision state machine. Native completion is not task acceptance.
Contradictory evidence and uncertain remote effects remain held. A later native
event, stop or changed request ownership invalidates an in-flight read.

An exact, settled HEAD `openai-codex` quota refusal with no tool calls or
partial answer can also close as cancelled without a recovery model turn.
Only that hold arms a usage check on the existing controller wake, at most once
per OMP usage-cache interval. The current session and same model must have a
permitted, healthy credential in native OMP model health and a matching usage
report with measured headroom above its effective reserve after the failure.
The credential must also appear in any discovered account roster for the model.
Credit-funded overage, a reset timestamp, a stale report, missing account
attribution, or an uncertain effect is not proof. The controller rechecks the
exact native run journal, stop boundary and current request ownership before
closing the hold. This does
not spend a saved reset or retry the original input; later inputs keep their
durable order. The quota and credential contracts were checked against the
[pinned OMP SDK](../../DESIGN.md#stock-omp-and-verification-scope).

Any other settled HEAD failure whose source-bound native branch contains only
its prompt, failed model replies without tool calls, native `provider_refusal`
entries and usage records closes as cancelled with a failure notice and without
replay. The SDK owns provider quota classification; the same original request,
session, file and cursor binding applies. Automatic closure requires that the native session still be idle
after reading its journal and that every output have a terminal delivery
state. An outstanding native confirmation retains its original owner route
and delays settlement until the native dialog is answered or cancelled. An
input already held after a restart closes the same way during reconciliation;
after the settled receipt only usage records and native or extension `custom`
entries (for example `session_exit`) are tolerated, never a later message, run
or tool start.
A started tool, a steered follow-up, an unknown journal entry, an unreadable
journal, or a quota or quota-like refusal (even after a restart `session_exit`,
model change, or without a quota reader) keeps the input uncertain. That failure
notice names the exact `/resolve <input-id>`, and the first new owner message
held behind it atomically persists one hold notice and its marker naming the
blocking input. Later held messages receive no further notice for the same
blocker.

Only a single ordinary owner input with an exact, tool-free native policy
refusal can qualify for a conversation hold. If outstanding delivery prevents
automatic closure at settlement, the controller records that native proof
against the original request. While any related delivery is unconfirmed,
the hold still fences all HEAD work. Once those effects are terminal, only
ordinary owner requests from a different exact route (including thread or
topic) can pass it. They require verified native idle and no active recovery
both during scheduling and before dispatch. Before the first bypass the
native journal must also still end at the verified refusal boundary.
Commands, workflows, internal
work, restarts without a matching proof, watchdog uncertainty and shared
provider failures retain the shared fence. Passing the hold never replays
or settles the original input. A later native turn also closes the journal
window for automatic recovery of the older input; the owner can still resolve
its uncertainty explicitly.

A `submitted` head input has no terminal receipt in the controller yet. `/resolve
<input-id>` from the same conversation reads the exact original session evidence
without changing state:
request and receipt identity, session, execution generation, host process, the
cursor recorded before prompt submission, and native quiescence. A terminal result
recorded after that cursor, including when the terminal event was lost, settles the
input through the ordinary result path (delivering its recorded answer when there
is one) and releases later queued work; the prompt is not resubmitted. Missing,
mismatched, stale or non-quiescent evidence leaves the input held, and the reply
says so instead of cancelling it or claiming failure. A bare `/resolve` with only
submitted inputs reports the held input and points to `/resolve <input-id>` for
inspection without changing state, even when the evidence could settle it. When
that inspection finds the named input is the only streaming head turn, its reply
offers `/resolve --stop <input-id>` in that same conversation. The confirmation is
accepted only for that live offer on the same runtime admission and exact turn,
stops only the named turn, and never cancels later queued HEAD inputs or other
lanes; later queued HEAD work may then proceed in order. A wrong conversation,
stale offer, or an input that has already settled or become uncertain has no
effect; a new or different conversation cannot authorize the stop. A submitted
input that becomes uncertain is not cancelled by `/resolve <input-id>`, including
a replayed copy of that control.

For an input already `uncertain` when a new command is sent, `/resolve [input-id]`
(`!resolve` in Slack) manually closes that uncertain head input as cancelled. A
stalled lane exposes its exact input ID and queue blocker through `/status` or
`lane_inspect`. Only the operator in the bound topic can use
`/resolve --lane <input-id>` to cancel that uncertain input. This manual uncertain
closure is not a native interrupt, replay or implicit resume, and it preserves
other fences and pauses. See the
[operations guide](../OPERATIONS.en.md#4-commands-and-daily-use) for command usage.

After 15 minutes without native HEAD progress, the controller checks the
submitted turn's native state. Read-only status responses do not reset this
timer. If the turn is still active, awaiting approval, or cannot be verified
idle, it stays submitted and one notice goes to the original route. The
controller presents a newly observed supported dialog on its original route.
Reconnect may restore a confirmed card by its saved receipt. An unconfirmed
presentation found by the stall check is not replayed or used to cancel the
original dialog; the owner can use explicit `/stop head` if the card is
unavailable. A late result uses ordinary settlement. Inconclusive reads can
be checked again at most once per minute without repeating the notice.
`/stop head` affects shared HEAD work and its queued requests, not just this
turn. For a verified idle, single-admission
turn, the controller checks the exact journal cursor as `/resolve` does. A
matching terminal result settles normally; if the verified journal does not
establish an outcome, the input is held as uncertain for reconciliation or
owner `/resolve <input-id>`. An incomplete joined or multi-run turn keeps its
live receipts and receives the notice instead. The check never aborts, answers
a dialog, or replays a prompt.

## Topic routing and controls

- The head **controller** admits authenticated owner inputs and preserves their
  original source, route, topic boundary and selected workspace. Every new
  ordinary request goes to the shared HEAD model, including bound-thread replies,
  `cwd:` requests and `/new` with a task. A binding supplies context; it does not
  reserve a new lane or dispatch to one. Only already-persisted placement or
  confirmation receipts keep their earlier routing for reconciliation.
- HEAD receives these original, source-bound requests even if the text names a
  repository. It answers questions that need no workspace directly. For repository work, it uses scoped
  evidence from the owner's request and context to discover and verify a directory
  before dispatch. It asks a focused question only if a material ambiguity remains.
  Neither a default repository nor the last active lane or chat is evidence of
  intent. If the original route is an unbound Discord or Slack thread, use that thread for
  any assigned work; create a sibling only on explicit request.
  An implicit workspace question left over from an older release is not a
  session binding. A follow-up can reference a single unstarted request in its
  current Discord or Slack thread or DM, or by replying to the exact sent question
  (including its Slack root timestamp). Submission rechecks that it is still
  awaiting placement; neither its excerpt nor hints based on it are reused
  after placement or cancellation. An exact workspace selection still answers
  the original question without replay. A terminal notice for an invalid or
  mismatched directory is not a selectable workspace question.
- Where there are eligible managed sessions, ordinary HEAD routing automatically
  checks relevant original owner text against scoped Mnemopi recall and a bounded
  search of authorized native journals. The read-only pass adds only matching
  lane, workspace, and session coordinates to the HEAD input, never raw
  recall results or journal excerpts. Matches do not dispatch work, authorize
  approvals, or reopen a session. If recall is unavailable, direct journal
  matches can still inform HEAD; a missing hint does not block ordinary chat.
  A bound lane or selected existing cwd already supplies the workspace, so this
  speculative lookup is skipped. A follow-up eligible to steer HEAD also does
  not wait for recall. HEAD verifies useful leads or asks only if material
  ambiguity remains. Native file and model
  references in historical data are inert, unlike references in the current
  owner's task.
- Explicit `cwd: /absolute/path`, `/new` with a task, an exact reply to a placed
  original or its delivered message, and historical references preserve their
  context for HEAD. A workspace from a prior reply is advisory. HEAD verifies
  it against the current request, not as a substitute for a bound workspace
  or explicit selection. Invalid explicit cwd is rejected by code before model work.
  An existing selected cwd is included in HEAD's input and enforced on both
  `lane_start` and `lane_message`; it cannot retarget a bound lane. In Slack a
  verified leading mention of this bot can precede a workspace header or task.
  Only placement and lookup omit that address; it does not change the original
  receipt or authorize a written control or workflow selector. A workspace
  header or written choice decodes Slack path entities once. A new topic may
  reuse a workspace, never another topic's transcript. The quote body is not placement evidence; `/new`
  in a bound thread can reuse that thread's workspace through an explicit HEAD
  handoff. For a placement question persisted by an earlier version, a known
  name or absolute path selects just one pending original on its original route.
  Neither an edited confirmation nor a
  stale answer becomes another task. A Slack channel-root reply uses the sent
  question's root timestamp; a plausible reply or bare `!stop` can wait for
  that exact receipt even when a slash invocation has no message timestamp or
  a DM request has a logical topic ID. A
  separate top-level Slack message is not a reply to the question. Within an
  existing Slack thread, a written
  `!choose <source-ts> <answer>` names the exact delivered question without
  routing to another thread or guessing among outstanding questions. An explicit
  answer must physically follow the final post of the question and be authored
  no later than the deadline when the question has one. A number, a known
  workspace name, a bare absolute path, or a `cwd:`-only answer to a single
  threaded question uses the same physical post order. While the receipt is
  in flight, HEAD retains these answers without applying them to an
  unconfirmed post. On a lost IPC reply or startup it can recover the exact
  completed, same-route Gateway send before consuming the answer. A history
  question's deadline starts from its final Slack post, independent of when
  HEAD obtains the receipt. It does not resend the question for proof. A timely
  answer can hold automatic fallback from the durable queues. A bare number can be
  ambiguous near an expired question, but that question no longer competes with
  a later question or claims unrelated numbers indefinitely.
- For new unbound work, HEAD can receive advisory references to managed
  sessions across the configured owner's currently allowed channels. Search the
  operator's text, not reply bodies, pasted commands or attachments. Telegram
  quote and code entities are excluded from lookup, not from the delivered
  message. Older Telegram records without a verified prose view cannot supply
  that evidence. For a manager-opened session, verify the live account on the
  original route as well as the destination. Bind its outer request identity to
  the SDK's active native branch and completed assistant outcome; the controller
  supplies the exact durable cohort when another authorized input steered the run.
  A trusted work report becomes a checkpoint only before the next user entry and
  the native completion. Historical lookup does not require a duplicated RPC
  completion journal. Restricted
  group rooms, HEAD, other bot accounts and unrelated local OMP sessions are
  not candidates. HEAD interprets dates and intent. The controller looks for
  literal phrases rather than interpreting commands to resume. When available,
  scoped Mnemopi recall can provide additional phrases to corroborate against
  authorized journals. An unavailable memory backend does not block direct
  journal matches. A match never changes the route or the selected workspace.
  Neither the outbox nor the destination prompt receives raw memory results.
  If the journal read budget would leave the search incomplete, ask rather than
  select a partial winner. Do not default to the latest lane.
  Matching lane/session/workspace identities are pinned as references for HEAD
  to inspect before relying on them. They do not automatically choose a lane,
  resume a session or authorize a prompt. HEAD resolves material ambiguity in
  the current conversation and explicitly delegates when needed. Earlier pending
  placement receipts retain their source-scoped choice and evidence checks;
  historical text cannot start workflows or approve effects.
  Outside a bound Discord or Slack work thread, a new request with a different explicit
  workspace can select a separate topic boundary. `/new` with a request asks HEAD
  for a separate topic instead of changing a lane's cwd. A closed lane or an
  uncertain receipt is not reopened by ordinary input.
- In an already-bound native Discord or Slack work thread, HEAD keeps the work
  conversation in that thread and treats a historical match as a reference for
  inspection. It does not transfer the lane's session or workspace. Only an
  already-persisted legacy history-choice question retains the five-minute
  confirmed-delivery timeout: prefer a verified eligible candidate
  from the current session, then a verified candidate in the same cwd by recency.
  If none remains eligible, retain that receipt's current lane context. This
  compatibility rule does not apply to new HEAD requests, approve effects,
  authorize cross-workspace execution or replay submitted work.
- In a Discord or Slack work thread, the owner can ask, "Investigate the login
  failure in a new thread in this channel." The current HEAD interprets the
  original task and calls `lane_start` with the source parent and `threadId: null`
  in the destination. The existing lane retains its workspace and session. A
  different `cwd:` or a placement hint alone does not request a split. HEAD asks
  if the intent is unclear. `/new <request>` and Slack's `!new <request>` are
  optional shortcuts. A missing task does not create a thread.
  A verified `cwd:` header does not attest a workflow selector on the next line.
  An unverified task body is presented to the model as task data inside the
  native context fence rather than passed to OMP's magic-keyword matcher. If blocks are present,
  the raw fallback text cannot supply an address that the blocks do not attest.
  Slack splits and workspace answers must have matching written-body
  evidence from Gateway, with or without an address; old receipts are
  not reinterpreted or upgraded on redelivery. Slack uses `!new` as
  its text command. Ordinary DM context selection is unchanged.
- Explicit split commands keep the source parent. With operator opt-in,
  HEAD may select a different native parent for an original authorized owner
  request via `lane_start`. The default `"allowlist"` scope requires the
  destination in `allowedChannelIds`; opt-in `"guild"` scope also permits an
  eligible unlisted parent in the same allowed guild, bot account and owner.
  Restricted `groupRooms` do not qualify. The Gateway verifies actual Discord
  parent identity, capability and permissions before creation. It does not
  add ACLs or fall back after refusal or uncertain creation. An unlisted
  destination is authorized only for the exact confirmed native work thread.
  The grant permits work delivery, not text or command intake or history
  recovery; approvals remain on the original allowed route. The source receives
  one placement notice; progress and final work reports use the work thread.
  Slack's separate `allowCrossChannelThreads` opt-in only permits another
  allowlisted channel in the same workspace and authenticated account, where the
  bot is a member. The exact verified starter `ts` is the thread identity.
- Ordinary owner messages address the shared HEAD, including in bound work threads.
  When HEAD selects an existing native Discord or Slack work thread from its exact
  authorized parent, that thread is the handoff's progress and final
  report route. An opening `lane_start` requires its confirmed kickoff in
  that thread; an explicit `lane_message` pins the route on admission.
  This applies equally to local and enrolled SSH lanes. It does not
  change the original input or borrow its parent message as a thread
  reply. Replays preserve the recorded destination and do not send a parent
  copy. Native approvals during HEAD's review still use the original parent
  route, not the report's destination. Other routes, logical topics and
  `/resume` retain their existing rules. Commentary, changed `lane_report`
  evidence/waits and final results from every lane enter the same HEAD report
  queue. Pending progress is coalesced per input, and HEAD synthesizes useful
  updates and results on the recorded route. Approval cards stay with their
  original native session and authorized route.
- An explicit [SOUL reply voice change](execution.md#owner-facing-reply-voice)
  reaches HEAD from a bound thread too. Reports,
  quoted text and an ordinary task request do not become global settings changes.
- Thread-first work sends a short kickoff to the selected topic. The durable
  `sent` receipt gates new lane dispatch and steering for that input. A missing
  or uncertain delivery is not a successful kickoff. A pending Slack kickoff
  behind a proven preflight rate limit keeps the original placement pending,
  not uncertain. An ordered restart acknowledgement on the same route waits
  without blocking unrelated delivery; only its sent receipt authorizes the
  restart handoff. A later explicit HEAD stop still supersedes that wait.
- `/new` selects a fresh logical topic in an eligible private conversation.
  With no request it does not start a lane or model turn. `/main` changes future
  input context without altering previous bindings, approvals or work. Topic
  boundaries are durable; redelivery uses the original binding and editing an
  admitted control cannot move its boundary. Ordinary edits are new revisions,
  not rollback of effects. A DM edit retains its original verified work context
  for HEAD even if a newer topic is active. If placement is still in progress or
  cannot be verified, the edit creates no topic.
- Ordinary owner follow-ups, including bound-thread replies, default to native
  `steer` on an eligible HEAD run in the same conversation. HEAD explicitly
  forwards lane instructions with `lane_message`; that handoff can use native
  steering on an eligible local or enrolled SSH lane. An ordinary follow-up
  may join an existing workflow; selecting another workflow still serializes.
  If a follow-up arrives before the native start event, that event rechecks
  pending inputs. An idle destination receives a new prompt in the same native
  session after its ownership and readiness are verified.
  Match the full route including account, authority, thread and topic. A HEAD
  handoff sourced from a bound thread can join a manager run initiated elsewhere
  only if its verified delivery
  route is this exact thread. When steering another manager handoff into or from
  a parent-origin thread handoff, both source conversations and report routes
  must match. A verified `lane_set_model` update may join from the bound
  thread or its exact parent when the run reports to that same thread.
  A manager handoff keeps its HEAD review mode, with the verified
  reply route fixed for the joined run, including logical topics backed by native
  threads. Keep each source and native receipt distinct
  and deliver one result for a jointly handled cohort. History lookup verifies
  a joined reply's topic ownership and its own completed native receipt, not the
  manager's instructions or completion.
  An authenticated owner's explicit work instruction in the bound topic can
  [revise the lane's scope or acceptance through HEAD](execution.md#direct-owner-changes-to-bound-topic-work)
  within the selected workspace. HEAD's handoff preserves reporting and original
  authority; quoted or forwarded material and sibling tasks acquire none.
  Before submitting work, including a steer or queued request after restart,
  verify the original account and route with
  the connected Gateway. If the account cannot be verified, keep it pending.
  An original physically older than an already admitted message in the same
  logical topic is retained but not submitted as a fresh instruction. Normal
  ordered inputs are not superseded merely because several are queued together.
  For Telegram, use the written selector and the adapter's formatting evidence
  consistently at admission, scheduling and dispatch: quoted selectors cannot
  select a workflow or force a standalone turn. Formatted arguments remain data.
  Controls, internal reports and workflow selection do not join the run.
  Pause, approval, compaction and uncertainty gates still apply. Durable intake
  and RPC admission do not prove consumption: OMP consumes steers at native
  boundaries, and a run can settle before a follow-up reaches such a boundary.

| Platform | Command and topic representation |
| --- | --- |
| Discord | Ordinary `/...` messages and explicitly registered application commands share authorized ingress. Interactions have an `interactionId` and no message ID; do not use them for history, reactions, fetch, thread sources or replies, or persist response tokens. Server text/announcement channels support threads; forum/media posts can require exact tag IDs. DMs use logical topics. |
| Telegram | Ordinary slash messages and owner-scoped menus keep real message IDs. Normalize only actual bot-command entities addressed to this bot; ignore commands addressed to other bots. Native topics require eligible forum supergroups or topic-enabled private chat; group topic creation needs the granted capability. |
| Slack | Ordinary `!...` messages and registered `/superagent-*` commands use Socket Mode. Slack does not allow app slash commands inside threads; use `!` there. Slash commands have no message `ts`: deduplicate with a token-free scoped invocation fingerprint; anchor topic boundaries to the last durably admitted real owner message and use admission order on the same anchor. Do not persist trigger/response tokens or invent a timestamp. Use real root messages for threads, never nested threads. |

[Command definitions](../../src/messaging/messenger-commands.ts) are shared. After Discord
authenticates, one background startup task reconciles the global slash menu through
the same native registrar used by `discord-commands`. Matching definitions need only
GETs; changed definitions receive one overwrite and authoritative readback. Reconnects
do not start another registration loop. Guild shadows and unrelated global commands
block automatic writes; only supported names and the retired `/dashboard` are managed
automatically. Explicit CLI `--apply` still owns the dedicated app's entire global list.
Registration failure is logged without blocking messenger startup or ordinary input.
`setup` and `doctor` do not register commands; other platforms keep explicit menu
registration. Command intake must not wait for a model; Discord's ephemeral admission
reply and Slack's Socket Mode acknowledgement are not the actual command result.

`/head omp` and `/head agy` select only the HEAD engine. Discord registers a required
`engine` option with those two choices; ordinary tasks go directly to HEAD as messages.
For AGY HEAD, original-owner written `/super`, `/super-plan`, `/super-run`,
`/super-graph`, `/super-research`, `/superstack`, `/moonshot` and `/code-mode` can enter
the native skill path only when that exact session advertises them through ACP.
The command and original arguments are the first prompt text block; source and
route context remain separate. Quotes, edits, derived reports and peer-bot input
do not acquire this admission. These commands serialize rather than steer an
active turn. Native discovery proves availability, not activation or completion,
and this path does not add application-command registrations to Discord.
Other Discord application commands take arguments in the registered `text` option.
For commands with fixed tokens, repeated spaces and tabs are separators, not
part of an identifier. Prompt bodies and multiline compaction instructions are
not split into words. Ordinary Slack command arguments decode Slack's three
mrkdwn entities once; registered slash payloads are already plain text. HEAD,
its initial lane handoff and exact `attach:` path verification use the same
decoded arguments. A bare Slack `attach:` also shows the lane the verified
filename decoded once; unrelated task text keeps its original spelling.
Later `lane_message` instructions are HEAD-authored text,
not Slack input. Neither interpretation changes the original receipt used for
redelivery.

`/fast` is an owner control on the shared HEAD, even from a bound topic.
It opens an argumentless menu showing the current mode (`off`, `on` or `ultra`).
Choosing a mode displays the proposed change and Confirm, Back and Cancel.
Only Confirm on that revision admits a change; Back and Cancel change no
settings. The result goes to the original route. Slack accepts `!fast` and
registered `/superagent-fast`. Text arguments cannot bypass the confirmation,
and edits cannot open the menu.

The head sends model, effort, fast and saved-reset menus through its normal outbox. The Gateway
renders native components and binds each click to the owner, exact sent card,
physical conversation, and displayed page. Navigation and cancellation only
edit the card. One final click admits an ordinary durable control receipt on
the original logical topic without inventing a message ID; accepting the click
is not a native mutation receipt. The head requires the recorded sent receipt
for the exact card before changing settings. Unselected cards expire after five
minutes, on Gateway restart, or when a new menu of the same kind replaces them
on the same route.
On Discord and Slack, the model card offers the destination (HEAD or the
lane bound to the opening conversation) and the provider/model browser. With
both destinations available the operator must pick one; without a bound lane
only HEAD is offered. Browsing providers or changing the destination is not a
model change. The card uses the lane's saved model for its checkmark, omitting
it when uncertain; browsing does not wait for a lane Host. Remote lanes offer
only identifiers their worker accepts; manual PR review lanes offer only
static-review-compatible models. Neither restriction filters the HEAD list.
The final model selection carries the destination with the saved card and
option indices. A stale lane selection cannot fall back to HEAD. The OMP
HEAD picker saves the verified default model globally; lane selections do not.
The interaction pattern was compared with [Hermes Agent at 242315ce](https://github.com/NousResearch/hermes-agent/blob/242315ce571cde721e717a544cf8ae6c343315cf/gateway/slash_commands_model.py#L516-L567);
the catalogue and mutation remain native OMP, and no upstream picker code is used.

The reset picker chooses an exact linked account from the configured OMP profile.
Discord accepts the argumentless `/usage-reset` command in its picker and in
authorized messages. `/usage` only reads quotas. The Gateway rejects stale
`/usage` interactions carrying options; HEAD refuses legacy `/usage reset`
messages as invalid controls, not model or lane requests. Slack accepts
`!usage-reset` or `/superagent-usage-reset`, as well as `!usage reset`. Telegram
keeps `/usage reset`. Edits cannot open the reset picker.
The first click only changes the displayed card revision; Confirm on that
revision is the only action that admits a reset request. Cancel closes the card
without admitting any request. The head checks the original sent card and live
availability, then persists the attempt before asking the installed CLI to
redeem one currently usable ticket. When the SDK offers different reset scopes,
the owner chooses a specific credit. The card stores its offer fingerprint,
not its ID. HEAD obtains the ID from the matching fresh listing at confirmation.
For a single scope, the native CLI still selects the ticket.
Duplicate or interrupted attempts are never replayed. Native success is
recorded before checking the refreshed balance; a missing receipt never
implies the ticket was or was not spent. An uncertain attempt holds further
redemptions for a matching or indistinguishable provider account, even after
re-login changes the local row or adds identity fields. The operator must check
the balance and close the original hold with `/resolve` (`!resolve` in Slack).
Banked tickets that cannot currently be spent are reported separately from
the selectable accounts, without a Confirm action.
An admitted reset holds restart handoff until its outcome is durably recorded.
Account options show the native selector number and, when available, a short
masked account or organization hint; raw identities never enter the card.
Capability is checked against the configured binary's `omp usage --help`.
The adapter expects a read-only `usage reset --json` list and a separate
`usage reset <provider>/<credential id>[:<credit id>]` redemption. The
[OMP 19.0.0 CLI source](https://github.com/can1357/oh-my-pi/blob/57771ae562b9345e0579bceb2d68d585e3e6927e/packages/coding-agent/src/cli/usage-cli.ts)
and previously inspected 19.1.0 CLI are dated references for this command shape,
not the [current SDK baseline](../../DESIGN.md#stock-omp-and-verification-scope).
Older executables without the exact-target command show an unsupported state;
there is no provider fallback or mutation of local quota counters.

Thread capability comes from the authenticated adapter. Permission or network
failure is not permission to fall back to another destination. Preserve the
original binding when creating a sibling topic and journal creation intent before
the remote effect. An opted-in cross-channel parent is journaled as the requested
destination, and only the exact thread the adapter recorded for that parent
reconciles an uncertain creation; a source-parent thread or another thread in
the destination channel is not evidence of that attempt. A definitive adapter
rejection of the create request (for example Discord code 160004, a thread
already exists for the source message) proves nothing was created: the
creation marker is cleared so the head may retry or choose another destination.
An unconfirmed outcome, including a failed creation after a starter message
was posted, stays uncertain and is never replayed. Discord
`thread_inspect` reads actual thread and parent policy;
`lane_thread_update` uses the original user source, checks the route and
permissions, then reads back title, tags or archived state. Exact tag IDs and
required/moderated tag policy apply. Archiving a thread does not pause its lane,
and reopening it does not resume it.

For a bound Discord work thread, an owned run or queued lane input adds `⏳`
to the title. Outstanding inputs, approvals, or result delivery can keep that
marker. After the latest run succeeds and its final reply is confirmed sent,
the head automatically replaces it with `✅`. This marks the delivered request,
not independent verification of its acceptance criteria or closure of the lane.
Explicit `lane_close` completion also shows `✅`; pause and cancellation remove
the marker. A follow-up replaces the check with `⏳` again.

When startup recovery allows writes, the head reconciles managed work threads
from stored run and delivery receipts without launching unloaded lanes. It changes only the
prefix through the authorized thread API. Edits are best effort, require
Manage Threads, and skip archived threads. Twilight handles confirmed Discord
rate limits within the request deadline; an ambiguous write is not retried.

Slack `thread_inspect` verifies the exact root against the authenticated
account. A bot-created work starter has an editable label: explicit title
updates and automatic `⏳`/`✅` changes edit that starter using `chat.update`, not
an owner message or the Slack channel's name. Slack has no per-thread archive,
reopen, or forum tag API; those fields are not simulated.

`/help`, `/status`, `/context` and `/usage` are code-handled reads with no model turn.
The persistent [`dashboard`](../../src/runtime/dashboard.ts) projects existing
native lifecycle observations, body-free active queue states, masked quotas and
authorized `CronJobs.snapshot` entries into one bounded, image-free card. The
existing runtime maintenance pass publishes it every 30 seconds through the
authenticated Gateway `/dashboard` endpoint; the endpoint accepts only a display
snapshot from the currently connected, ready controller, never an outgoing route
or a model instruction. A five-minute display-only quota cache avoids repeated
CLI work. There are no extra Host probes or execution owners.

The native Discord adapter owns a private `sa-dashboard` channel per allowed
server and one durable message, with channel permissions for the owner and bot.
Its existing Twilight client performs channel discovery, creation and message
edits; channel/message metadata and creation intents survive restart. Unknown
creation outcomes are reconciled before any new post. Stale or absent controller
snapshots display a connection check; a current, identity-matched hibernation
checkpoint instead displays verified sleep without waking HEAD. The board includes authorized work across
conversations; ordinary `/cron` commands retain their exact original-source route
scope. Unknown quota or schedule reads stay unknown. The adapter renders the
five sections as native embed titles above one action row. Only the owner can
use the buttons on the saved private message. Refresh admits a deduplicated
`dashboard-refresh` event, not a chat input. Engine selection and the model
picker reuse command admission with the original interaction ID. Their route
binds `dashboard:<message ID>` to the saved bot, guild and channel. Only the
two button commands, a matching HEAD picker selection and their control
replies use this binding. The board channel does not gain general command access.
The text-section layout follows [Cataly's ops panel at ebccd489](https://github.com/vntrevx/Cataly/blob/ebccd489596f56b140651d5f617aaf780c737f9c/src/jobs/ops/render.rs),
independently implemented with this project's existing card renderer.
[`/usage`](../../src/omp/omp-usage.ts) invokes the configured executable and
profile with `usage --json --redact`, so OMP discovers built-in and extension-provided
usage sources. The coordinator also reads `agy usage --json` using the same
filtered environment as AGY sessions, without opening a session or granting
MCP access. Only recognized quota fields and reset timestamps are displayed.
Both OMP usage and reset preserve explicit `--no-extensions`,
`--extension`, `--hook` and `--config` inputs from the configured launch command.
Neither subprocess receives the Gateway bearer or configured messenger credentials.
The reply includes safe OMP-masked account names when available, never full
email addresses, raw IDs, or raw responses. Unrecognized meter names use
numbered labels rather than publishing provider-controlled text.
Unknown quota is not zero or an estimate of this session's usage. `/compact` uses native
compaction and requires an idle eligible head; status and priority stop remain
available while it runs. A bare `/stop` first targets an ordinary running or
pending HEAD request on the same route, before a lane bound there. Otherwise it
can pause that bound lane. An exact reply can select its original request,
placement or lane; ambiguous revisions or unresolved references require guidance
on the original route rather than guessing. A Slack question posted elsewhere
does not delay a stop for a bound lane when no same-route HEAD request takes
priority. Use `/stop head` for
the global control, or name a lane ID to pause it. Once admitted to the
head, priority controls and approval answers do not wait for an ordinary model
turn to finish. [Restart](../../DESIGN.md#explicit-restart)
is distinct from stopping a task or resuming a topic.

Owners can manage [schedules and PR automation](execution.md#scheduled-work-and-pr-observation)
in ordinary messages on the original route. `/cron` is an optional shortcut.
HEAD passes the original owner source to the management tools, not a command
constructed from the message. PR enrollment and changes require the configured
owner in an allowed Discord or Slack parent. Slack uses the physical message
timestamp, not a slash payload. A scoped status read changes nothing. Only
the runtime can confirm a staged change after native success and order checks.
Manual PR approvals still require the exact offer, thread and SHA.

## Approvals and owner decisions

Persist an answer attempt before streaming it to the head. Match the original
physical route, authenticated owner, remote card and native request plus session
and generation before applying it. A topic switch cannot retarget a card.
Reconcile ambiguous attempts against the original pending request; do not
resubmit them. The initial admission gate depends on approval reconciliation,
not merely a live adapter connection.

Telegram free-form input is an exact reply to the active original bot card;
partial responses are tracked and recover on that same card. A pending answer
can be looked up even for a queued, inactive card. Keep content-free identities
of closed cards so stale replies cannot become tasks, and drop closed-dialog
partial answer progress. Final Telegram button callbacks and Slack responses
are acknowledged only after durable admission. Slack buttons and modals validate
card/view identity and metadata, and the same Slack question card shows whether
an answer was submitted or the question was cancelled. Discord and Slack accept
free-form drafts in native modals without echoing their contents on the channel
card. Unsupported or secret input is not approximated or auto-approved: cancel
the native request and direct the operator to the appropriate local UI.

OMP 19.1 sends a built-in `ask` as one HTML `form`. The stdio owner cancels
that exact request because the messenger adapters do not render arbitrary HTML;
it does not forward the HTML, submit defaults or wait for a connected head.
[`decision_ask`](../../src/lane/decision-tool.ts) uses the separate native `askDialog`; it is not a
parallel approval engine. [Decision records](../../src/lane/decisions.ts) link the
native tool call, original source and original question/card. `answering` is an
attempt, not the `answered` state confirmed by native settlement. Every root-lane
`decision_ask`, including one in a bound topic, goes to HEAD first; `to: "head"`
remains a compatible explicit spelling. On admission of the valid source, the controller immediately
queues one durable HEAD review tied to the same pending native lane dialog.
Queueing is not an answer or a guarantee of when HEAD will reply. An unowned
native dialog after reconnect is held if its original topic cannot be verified.

The isolated HEAD review permits only `lane_review_decision` for that dialog.
For a routine reversible choice shown to be within the assignment, HEAD
returns an original option to the lane and records the reason internally,
without a separate messenger message. When the owner must decide or the
supplied evidence cannot establish scope, HEAD escalates that same dialog;
the original route gets the card with the unchanged questions and choices
and the reason for escalation. If HEAD stops during an existing
review, the controller may escalate that exact pending dialog to the original
owner. Recommendations are not preselected. This path does not change
assignment scope, grant tool permission or manufacture user consent. An owner
work instruction can revise the task through HEAD, but recommendation, silence,
normal text, quotes and reports are not replies to a native approval card.

On upgrade, a card that may belong to an interrupted legacy HEAD scope review
cannot be displayed or answered as an ordinary approval. Retire an already
presented card on its exact original route; a lost dismissal receipt is not
permission to send another dismissal or a native response. A later, verified
native goal resume can own a new dialog without reviving a previously held one.
The lane reopens in the same SQLite transaction that records the resume's native
owner and request ID. A failed ownership read or a duplicate cannot lift a pause.

## Content and delivery

- HEAD answers carry an optional immutable `answerModel` beside their original
  text in the existing output ledger. OMP uses the native assistant's provider
  and upstream model, with effort observed for that message or recovered from
  its journal prefix. AGY snapshots the public session's model and thought level
  with its public answer text; unreported provider fallbacks are not inferred.
  Changing HEAD or its model while an answer is queued cannot relabel it.
  Unknown model or effort data is omitted rather than guessed.
  Discord channel replies render `-# head) agy:model-effort` (or the OMP
  provider/model label). In a bound Discord thread, the same outbox transaction
  snapshots that exact route's last verified native lane selection as optional
  immutable `laneModel`: `-# head) agy:model-effort ▪︎ lane) omp:provider/model-effort`.
  The lane's informational `modelLabel` is refreshed from existing native
  readbacks/configuration events, cleared on unconfirmed selection or session
  changes, and never used as execution authority. A queued output retains both
  snapshots across retries, reopen and later model changes. An unbound thread or
  unknown lane model has only the HEAD label; no other route supplies a fallback.
  Labels appear below the final text part, escaping literal Markdown and
  reserving space inside the existing UTF-16 budget. A rendered card uses its
  final embed's native footer; text-attachment fallback uses its visible caption
  and leaves the file bytes unchanged. Controls and synthetic status notices
  without native answer metadata keep their existing presentation.
- The head, not a lane, chooses delivery. Preserve the originating route,
  immutable output ID and remote receipt. Never look for the last active chat.
  Discord replies use a real original message only in the same physical
  conversation; slash interactions and newly created threads are not that
  message. Do not retry an ambiguous send or attachment upload.
- Quoted/replied content and Discord channel context are observations, not
  commands. Snapshot a reference at first admission; a later edit or deletion
  does not change that snapshot. [Discord purpose notes](../../src/messaging/discord-context.ts)
  are local scoped context tied to a real owner input, not channel mutations
  or authority to choose a repository or dispatch work.
- A Discord or Telegram owner reply pins at most one previously admitted upload
  revision in the same account, conversation, thread and logical topic. Match
  the adapter's attachment IDs at admission, not filenames or quoted URLs.
  Only the referenced message's own files follow the reply, never a chain of
  earlier replies. Revalidate the original Gateway receipt and bytes before use.
  For older uploads without a saved receipt, only the original authorized
  adapter can resolve the stored resources. Never substitute a later revision.
- Resolve Telegram and Slack file references through original authorized
  API routes and metadata. Do not persist or surface credential URLs or
  follow redirects on private file downloads. Enforce byte limits end to end;
  an unknown size is not zero and a known size must match the bytes received.
  Rust stages the authorized batch under the instance's private attachments
  directory. The head receives file receipts, not a second copy of every
  download over the Gateway socket. If the images together exceed the 8 MiB
  prompt limit, HEAD checks every original's hash and decodability, including
  images that need no conversion. It tries OMP's `resizeImage` on the largest
  images first, keeping the original if a preview would shrink it too far.
  Only the combined inline size determines whether the batch fits. Files on
  disk stay unchanged. The engine may resize again, so HEAD does not attach
  coordinate conversions to intermediate previews.
  The adapters preserve audio metadata; they do not transcribe attachments.
  For an enrolled SSH lane, HEAD verifies the source receipt and transfers
  bounded chunks on the attested Host connection. Only that peer's matching
  prompt can claim the batch. The worker uses private generated filenames
  under its session directory and constructs the stock image input locally.
  For an optimized item only, `begin.files[].preview` declares the size and
  MIME type of bytes immediately following that original. The worker checks
  both signatures, saves the original and includes only the preview inline.
  Original files count toward 40 MiB; inline images count toward 8 MiB.
  Older workers reject the extended batch before dispatch.
  A slow transfer waits in its own lane. Pausing before prompt submission
  leaves the input pending for resume. If pause races an already-sent prompt,
  the controller still tracks its receipt: a pre-dispatch refusal is not an
  uncertain submission, and a lost acknowledgement without a native result
  keeps later work held even after resume. A matching terminal abort on that
  same Host connection closes only the interrupted request, without retrying
  it. A confirmed rejection before native submission can settle a timed-out
  request on its original connection; it does not authorize another attempt.
  The prompt carries neither messenger
  download locators nor head spool paths.
- An owner can authorize one specific result file with a standalone leading
  `attach: workspace/relative-file.ext` line. `result_attach` stages the exact
  allowed regular file from that source's working directory; arbitrary model
  prose cannot attach it. A lane calls this tool directly, including in code
  mode: the head matches the live native execution start and result before it
  queues the file. For SSH lanes the worker binds that nomination to its own
  workspace and the admitted request on its original connection. The owner may
  write the `attach:` line immediately after an explicit `worker-current:`
  directive; this authorizes a result only in that selected worker directory.
  A request from an existing thread does not authorize file delivery to a
  sibling thread, even in the same channel. A request from a parent
  conversation can use the child thread created for that exact request.
  For an ordinary remote handoff, moving the work or its text report to a sibling
  does not lose the result: the file goes back to the owner's original topic.
  Previously stored Telegram text without evidence for the whole written filename
  retains its local semantics, but does not grant a new worker copy.
  HEAD requests its bytes on the original connection without supplying
  a filesystem path. When several inputs join one run, each nomination belongs
  to its own request; HEAD copies the files one at a time in bounded chunks.
  Before staging a completed file into the local result spool, HEAD rechecks
  its request, session and authorized route. An Eval
  result or a replayed journal entry is not a delivery
  request. Files must be nonempty and at most 8 MiB; symlinks,
  hard links, dot paths and managed private state are excluded. Delivery uses
  the original authorized topic and stable outbox identity, with no destination
  override and no replay of uncertain sends. Restricted group rooms cannot
  use this feature. New outbox rows refer to a private snapshot made before
  admission. The Gateway verifies its recorded identity and contents rather
  than reopening the workspace path. Older queued inline attachments retain
  their original delivery identity; moving the bytes does not authorize a
  second upload after an uncertain send.
- Long outputs use a single bounded text attachment where supported. Discord
  first splits an over-limit reply at paragraph, line, then space boundaries
  into at most five ordered messages of up to 2,000 UTF-16 units, closing and
  reopening a code fence that crosses a boundary. Rendered table fields stay
  whole across message boundaries; when a field cannot fit, the bounded text
  attachment preserves its Markdown rather than cutting through it.
  Only the first message replies to the original. Each part has its own nonce,
  and the first message ID is the delivery receipt. For newly
  completed multipart sends the Gateway also records later message IDs for scoped
  reply lookup; partial or uncertain sends are not workspace evidence. The Gateway has
  25 seconds for the whole Discord output, including destination lookup,
  leaving time to return the result before the head's 30-second IPC timeout.
  No new parts are posted after that deadline. An in-flight POST at expiry or
  a failure after a visible part is uncertain; nothing is resent. Slack splits
  at paragraph, line, then space boundaries into at most five posts of up to
  3,000 UTF-16 units. It holds a partial send as uncertain and records later
  parts and the final timestamp only for a complete multipart send. Larger
  output uses upload URL → bytes → `files.completeUploadExternal`, not `files.upload`.
  Telegram and Slack do not automatically retry remote mutations. Discord renders
  ordinary Markdown pipe tables at delivery as stacked list items, with the
  column labels and each row's values on separate lines. This leaves links,
  emphasis and inline code available to Discord's Markdown renderer and lets
  prose wrap naturally. Existing code blocks and stored output are unchanged.
  [Delivery classification](../../src/messaging/delivery.ts) distinguishes
  definite rejection from uncertainty across the IPC boundary.
- Receipt/working indicators (message reactions and Discord's per-channel
  typing indicator) are best-effort decorations bound to the real source
  message. They neither delay nor prove admission, execution or delivery.
  Progress reports are coalesced before submission where safe; a final result
  takes precedence over undelivered progress. Already started external sends
  cannot be recalled.
- Pending outbox delivery runs concurrently across distinct physical routes
  (platform, account, authority, guild, channel, thread) while preserving
  strict sequence order within each physical route and never automatically
  retrying uncertain sends. Discord's SDK handles explicit 429 retries inside
  the original bounded effect. A returned confirmed `Retry-After` holds later output on
  that route only; the pending work stays visible to lifecycle guards. Slack
  joined links honor the original preflight rejection time even if HEAD loses
  the response or restarts before recording the delay. The exact completed
  Gateway receipt settles success or definitive rejection for a joined link,
  workspace question, kickoff, or restart acknowledgement, even if its IPC
  reply is lost. The controller does not replay definitively rejected plain posts. A delay
  the scheduler cannot represent is not retried and does not make the
  rejection uncertain. An unfinished or ambiguous send never authorizes a retry.
  Routes wake as soon as outputs become pending
  without waiting behind an unrelated command tail; restart checkpoints still
  wait for all in-flight route deliveries to settle before lifecycle handoff.
- In-place editing of progress reports is opt-in via
  `discord.editProgressInPlace` or `slack.editProgressInPlace` (both default `false`). By default, every progress
  update and HEAD lane progress summary posts as an ordinary new message so
  progress history stays visible. When enabled, nonterminal progress
  for one request—including direct HEAD progress and HEAD summaries of all lane
  progress keyed by the original lane input—uses
  a single `⏳` status message edited in place (`⏳\n` when the body begins
  with a code fence so card fences remain intact). Each update stays its own
  immutable output with `status: true`. On Discord, initial long status messages use the
  single-message text attachment fallback instead of splitting across multiple
  posts so later edits replace that single message cleanly. When an update is
  claimed for delivery, the controller fixes `editOf` to the physical message of
  the stream's first confirmed post and persists it with the output, so a
  redelivery edits that same message. An uncertain post never becomes an edit
  target. A rejected edit fails only that update and is never reposted; it
  releases the target so a later update posts a fresh status message. An
  ambiguous edit stays uncertain. Slack verifies its own status marker and
  exact destination before `chat.update`; an over-limit Slack status does not
  create a file or a second message. Final answers and lane completion reports
  remain separate. Other transports post ordinary progress messages.
- Discord turns a fenced ```` ```card ```` [json-render](https://github.com/vercel-labs/json-render)
  spec (`{"root", "elements"}`, root `Card`; `Card`, `Section`, `Text`,
  `Fields`, `Field`, `Table`, `Divider`, `Image`) into an embed at delivery.
  Table content becomes an aligned code block in the embed description. In a
  guild or thread, only use embeds when the bot has verified Embed Links
  permission at the parent channel; otherwise send the original fence as text.
  An Image needs a valid HTTPS URL. A spec that is
  invalid, uses another component, reuses an element or exceeds Discord's embed
  limits stays verbatim as its code block. Slack renders the same card format
  as non-interactive Block Kit with HTTPS-only images and its own block bounds;
  unsupported content stays literal. Telegram keeps the original text.
  The [Rust renderer](../../gateway/src/discord/embeds.rs) is exercised by the
  [Discord REST fixtures](../../gateway/src/discord/tests.rs) and
  [Markdown boundary tests](../../gateway/src/discord/markdown_tests.rs).
  Pulldown-cmark owns GFM table and code-fence recognition. Tables use standard
  escaped pipes, including inside inline code, and a blank line before following
  prose or indented code. Extra-column rows stay verbatim so GFM's discarded
  cells cannot lose user content. The application retains stacked-row rendering,
  output budgets and the card's domain-specific component whitelist.

## Discord voice

[Discord voice](../../gateway/src/discord_voice.rs) is optional Gateway functionality,
separate from voice attachments or the head model. A fresh original owner
`/voice start` in the configured guild text channel outside a restricted group
room can open one bounded OpenAI Live conversation in the configured voice
channel. Use channel permissions to exclude other participants. Live voice
controls do not require a bot mention when `discord.requireAddressing` is
enabled; confirmation still requires the exact active draft reply. Edits,
catch-up and restart cannot open or resume a call.

Songbird owns the Discord voice connection, reconnect, UDP/RTP, jitter buffer,
Opus conversion, transport encryption and DAVE negotiation/transitions. The
Gateway keeps the authenticated configured-room membership policy, owner SSRC
filter, third-participant cancellation and bounded PCM buffers. It does not
maintain a parallel DAVE membership/transition attestation or assert that every
negotiation state has end-to-end encryption. These are the public SDK's semantics;
the retired custom wire policy is not an additional guarantee. No live account
voice call or wire-level DAVE exchange is claimed by the offline consumer tests.

In subscription mode the [Rust Gateway](../../gateway/src/discord_voice/subscription.rs)
uses the installed Codex CLI to verify the active subscriber, then sends audio via
WebRTC and receives draft requests over the same call's sideband connection.
No Python worker or provider API key is required. API mode uses the separately billed OpenAI Live API
through the official `LiveWS` client in a private SDK child. That client owns the
WebSocket framing, connection and event stream; the Gateway retains bounded PCM
queues, model and voice settings, original-route draft approval and call lifetime.
Subscription rejection or connection loss never falls back to API billing or
retries automatically. Live answers ordinary conversation. For explicit work
requests it produces a text draft of the owner's speech, not a second task
answer. Draft posting is off by default in both modes. `/voice start work`
opens a new call with permission to post drafts to the bound text channel.
Subscription mode also supports `/voice start share` for one draft within a
minute after startup. Permission is fixed before audio reaches that provider
session and cannot be added to an existing call. `/voice work off` revokes it,
cancels still-queued posts and invalidates unconfirmed drafts without waiting for
ordinary intake; requests already transmitted cannot be recalled. Neither start
command submits or approves work. Only the owner's written
`/voice confirm` as a reply to the active draft enters normal durable head
intake; normal routing and approval rules still apply. Replies stay in normal
Discord text delivery, with no return path to Live. The Gateway stores no recordings
or full voice transcript; drafts are visible in Discord and confirmed tasks and
replies use existing records.
See the [voice operations guide](../discord-voice.md) for setup, costs, and limits.
