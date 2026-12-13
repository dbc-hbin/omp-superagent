# Execution and coordination

[Architecture](../../DESIGN.md) · [Messaging and authority](messaging.md) · [Operations](../OPERATIONS.en.md)

## Lane control

Use the current conversation for direct work, native `task` for bounded subtasks,
and a lane when context, repository isolation or independent lifecycle warrants
one. A lane is the implementer, not a second supervisor. The head resolves a real
absolute cwd from evidence; never retarget an existing lane to an unrelated topic
or repository. Prefer separate authorized checkouts for independent editing
lanes in one repository. Follow native checkout policy: use `ovnfs` where the
host requires it, unless the operator explicitly requests Git worktrees. No
checkout is needed just for a read-only lane or separate reporting; checkouts
do not isolate shared refs, services or integration effects.

### Remote placement

The head may bind a new lane to a verified SSH worker.
The durable binding includes the target enrollment, repository identity, revision
and subdirectory. Admission, approvals and messenger delivery remain head-owned;
the worker launches the stock Host and owns its Unix socket, processes and native
journal. An SSH disconnect is client detach, not cancellation, an exit receipt,
or authority to reassign work. Open and attachment are separate from sending
the first input. A pending or ambiguous launch must be reconciled on that
worker, never retried on another machine. If an already attached lane loses
only its connection, a verified clean exit for that exact generation and
session clears the connection hold. Reconnection itself never launches a
Host; new input can reopen the existing session through the ordinary queue.
The loss of transport and an earlier uncertain input are separate holds.
A verified exit can clear the transport hold without settling the input or
releasing its effects. Exact owner resolution then needs no second reconnect
command; no prior admission or approval is replayed.
Remote PIDs and session paths do not identify local processes or files.
See [worker enrollment](../OPERATIONS.en.md#add-a-remote-worker).

New worker journals retain stock OMP file modes in a newly created private
lane directory. The worker records the directory's identity in its private
ledger before session preparation and verifies it on attach and across
generations. An existing directory without that provenance keeps the original
file-permission checks; old journals are not automatically adopted.

When several workers qualify, placement accounts for both reported free slots
and the specific checkout reserved by each waiting head assignment. A worker
with a free slot still cannot start a second lane on a busy checkout. Concurrent
admissions reserve their selection before the next admission decides, without
serializing SSH probes.
On the target, a failure before native session preparation releases the slot.
If journal preparation has begun but the launcher proves it never spawned the
stdio owner, the exact attempt can release its checkout and slot without
adopting the journal. A lost launch response or missing socket is not that proof.
Worker inventory with a verified workspace, probes and new opens reconcile
existing reservations on demand. If the journal cannot be trusted, an attempt
that never admitted a remote attachment can release its checkout using a
matching private native exit receipt or the Rust owner's record of reaping
its own stock child. For a previously attached attempt, that record must also
confirm the exact session acknowledged guarded shutdown with no native owned
work outstanding. Both processes must be gone and no public socket may remain.
Checkout-only retirement restores capacity without granting session or
clean-exit proof. It fences reopening the original journal and does not repair
its permissions or delete any work. An attempt without sufficient proof stays
held, including an attached worker that crashed without a shutdown acknowledgement.
An absent socket alone cannot resolve a pending open: an SSH request may
still arrive. Explicit close or resume can seal that generation on the worker
before proceeding. A later open for the sealed generation is refused.

Ordinary first placement matches the exact clean commit on both machines.
An alternative binds the **worker's current checkout**: the worker operator
enrolls that specific repository for current placement, and HEAD only selects
it under current-workspace authority. This can be an exact directive in the
admitted original owner message, or `--default-current` for one operator-pinned
physical checkout on HEAD. Only omitted placement uses this new default;
an empty selector still uses ordinary placement. An explicit owner directive
selects the workspace for both a new lane and a handoff to an existing lane.
HEAD does not need to transcribe the selector. It cannot use a handoff to
substitute another worker, subdirectory, or execution mode.
If the requested path names that checkout but now resolves elsewhere, placement
stops; it must not run on the replacement as a local fallback. The local
directory establishes repository identity and subdirectory, not content
equivalence. The worker attests its own current base commit and the device/inode
identities of the root, Git directory and selected directory. That identity
travels with the durable lane, launch attempt, and generation seal. The worker
rechecks it at open and against the native session before admitting work.
On a new Host, the base must still match at the first prompt or goal resume,
not merely when the Host became ready. If the worker refuses before dispatch,
HEAD pauses the lane; it does not retry against a different checkout. Later
commits from the admitted task do not invalidate its original placement.
Result copies use the admitted directory identity, not a fresh lookup of the
pathname. A new commit or a replaced checkout is not interchangeable with the
original on a subsequent launch. No files, Git history or
credentials move during placement, and this selection cannot authorize a
cross-workspace project-memory pull.

Enrollment defaults to one resident worker Host. A larger operator-selected
capacity is bounded by the number of independent enrolled repositories.
An opening lane occupies one slot, even while HEAD is waiting for the worker's
acknowledgement. Capacity is a global admission limit within that enrollment, not permission
to use a busy checkout; the exclusive physical checkout claim still wins races
between enrollments. Direct SSH and opt-in `tailscale nc` transport enforce the
same known-host and dedicated-key checks and the same forced-command protocol.

An already released lane may reopen the same verified native session in its
original physical worker checkout even after ordinary file edits there. The
worker attests the same enrolled root, Git metadata directory, subdirectory,
origin and revision; checkout leases and startup restrictions still apply.
Older bindings with no recorded physical identity keep the clean preflight.
This does not transfer edits, adopt another checkout or substitute a new
session if the original cannot be verified.

Only an operator-approved head checkout may use a default worker implicitly;
Git origin and commit identify compatible contents, not permission to send a
task. Worker verification must not execute checkout-configured Git filters.
The remote native owner accepts only session-bound control, inspection and
ordinary prompts, not the full stock RPC surface. In particular, callers
cannot use attach to choose a different session or invoke native shell commands.
The target account and its explicitly approved extensions remain trusted;
OpenSSH command restrictions are not an OS sandbox for native agent tools.

#### Direct workers

A direct worker replaces only the SSH transport. The head reaches it through the
operator's own SSH client configuration (an `ssh_config` alias or Tailscale SSH,
never a destination supplied by a prompt) and runs `omp-sa worker serve --direct`.
Who may connect is the worker's SSH policy; no key, `authorized_keys` entry or forced
command is added, and serve reads the account's private direct policy instead of a path
named by `authorized_keys`. Enrolled checkouts, placement, the startup profile,
the native lifecycle and ledger, attach permits and the narrowed worker RPC allowlist
are those of a restricted worker.

A fresh direct policy may separately authorize explicit directory placement with
`worker init --direct --allow-paths`. An existing exact-only policy is not upgraded.
The operator's `worker add --direct --init-paths` runs that same no-repository init
and the ordinary describe in one worker invocation over a verified SSH login.
The policy has one slot unless the operator specifies `--capacity`. After HEAD has
verified the enrollment, the same command only reads its policy. An uncertain SSH exit
does not add the worker to HEAD's inventory or automatically repeat init.
The original authenticated owner names a specific worker and path in
`/head worker-path: WORKER_ID PATH` on the first physical line. Model arguments,
edits and derived inputs do not authorize this mode. The worker attests the
owned canonical directory's device and inode before launch, on attach and reopen,
and at the first native prompt or goal resume. Git directories keep their
metadata lease and must retain their effective worktree layout. The same worker
ledger excludes physically overlapping directory work, including Linux mount
aliases. Startup stays isolated by default. Directory placement alone does not
authorize project memory sync.

The same owner directive accepts `--empty` instead of a path for a new lane.
HEAD names the durable lane ID on the selected, verified direct enrollment; it
does not send a path or create a second Host owner. The worker allocates a private
leaf under `~/.omp-sa-workspaces` and commits its physical identity in private
worker storage before confirming placement. Distinct lanes publish separate
folders and receipts. The same request can return an exact existing receipt;
an unreceipted, missing, or replaced directory cannot be adopted or recreated.
No allocation starts a Host or replays a prompt. Follow-ups use the ordinary
directory lifecycle and the same pin. Other lanes cannot claim that directory
through either the managed ID or ordinary direct path placement. A managed
empty workspace does not authorize project memory sync. Its files remain on
the worker after the lane stops; this operation does not clean them up.
The stored selector is spelled as a home-relative path inside the worker's
protected storage so older HEAD readers can still enumerate lanes. The actual
`cwd` is separate, and an older worker cannot launch against that selector.
After a verified clean exit, a scratch lane may acquire its first ordinary
`.git` directory at the same pinned cwd. Reopening requires the normal Git
lease and pins that metadata for subsequent generations.

A fresh direct policy may also opt in to the account's existing native OMP profile
for explicit worker-path lanes with
`worker init --direct --allow-paths --native-profile`. Like path placement, the
flag is recorded in the private policy, requires `--allow-paths` and a fresh
enrollment, and never widens or narrows an existing policy. It applies only to a
lane opened with an explicit worker path, even when that path is inside an enrolled
checkout; exact-checkout lanes and restricted workers keep the isolated startup
profile. The stock child runs as the same OS user with the account's existing
settings and locally stored auth and loads the project's stock OMP extensions
and `.env`. Treat those extensions as ordinary code running on the worker account.
The project dotenv cannot redirect the managed bootstrap, profile roots, or auth
broker. Project-specific provider keys follow stock OMP's usual credential
precedence; provider keys from the SSH login are not inherited. Only stock OMP
starts in the physically pinned working directory; SDK and Rust lifecycle
helpers start privately. The stock session must confirm its effective memory
backend before admission. Checkout verification and lifecycle rules still apply.

### Idle remote memory pull

`remoteMemorySync` is an opt-in HEAD config setting, not a lane tool. The privacy
boundary is a newly negotiated, paired worker lane in the **same project as
HEAD**. Exact checkout placement retains its revision check. Explicit direct
directory placement allows different revisions, but both ends must prove the
same unambiguous network Git origin and tracked relative path in ordinary
checkouts. Non-Git directories and linked worktrees still run normally without
this pairing. Both ends must use Mnemopi's `per-project` mode, not
`per-project-tagged` or `global`. A participating worker lane starts with a private native
bank and no previously shared project memories. Older sessions keep their
original native store; neither it nor its contents are moved or removed.
The controller never searches the worker's normal profile for historical records.

| Native backend | As worker source | As HEAD destination |
| --- | --- | --- |
| Mnemopi | Explicit project `retain`/`learn` facts in the isolated lane's native project bank. Exclude global writes, automatic transcripts, synthesized episodes, scratchpads, context/metadata and skills. | The live HEAD's matching project write bank only. Import text, not vectors, using the local bank's indexing policy. |
| Local | No session-bound record iterator for the shared rollout summary / `learned.md`. | No independent non-overwriting, searchable record import; the summary is developer-instruction input. |
| Hindsight | Remote bank listing and project tags are not a lane-owned export. | A queued remote retain is neither a local import nor a confirmed index. |
| Sharpshooter | Shared project files, not a lane-owned native record stream. | No supported isolated record import with replay confirmation. |
| Off, unavailable, unknown or older peer | No pull. | No import. |

Both ends must qualify; a mixed pair is not converted in either direction.
An unsupported pair keeps its ordinary lane lifecycle, including the existing
managed-memory launch preflight. Sync does not enable memory, change auth,
silently create a vector provider or upgrade the peer.
Stock OMP's worker-backed Mnemopi bank, introduced in 19.4.8, does not
expose the in-process transaction used by this pairing. Native memory still
works locally on each side, but Superagent neither exports nor imports project
facts for a pair using that bank.

**Why not an OMP export or an SSH file copy?** In
[OMP 19.2.1 at `b55cd1b`](https://github.com/can1357/oh-my-pi/blob/b55cd1bb664d8ab46ddc77f2a34eb47555dbf1ac/packages/coding-agent/src/memory-backend/types.ts),
the generic extension API exposes `status`, `search` and `save`. Search is ranked,
clipped and scoped for recall; it is not iteration. Mnemopi opens its project
store [with the bank as the BEAM session ID](https://github.com/can1357/oh-my-pi/blob/b55cd1bb664d8ab46ddc77f2a34eb47555dbf1ac/packages/coding-agent/src/mnemopi/state.ts);
that ID alone does not identify the OMP lane. Its
[snapshot and import](https://github.com/can1357/oh-my-pi/blob/b55cd1bb664d8ab46ddc77f2a34eb47555dbf1ac/packages/mnemopi/src/core/beam/store.ts)
operate on a bank, not an authenticated lane; a snapshot includes scratchpad
and consolidation data. Superagent neither calls a full export nor accepts a
database, filesystem path, table selector, provider option or command over SSH.

Children can share the parent's native bank and edit a row without replacing its
creation metadata. The worker therefore also requires a content digest witnessed
at a successful **root, built-in** `retain` or `learn` call. It correlates
the root execution start, effective tool result and terminal execution event.
If stock presents `retain` or `learn` as a Bash command, only a single literal
foreground invocation with a successful typed native dispatch receipt counts;
command output, file- or stdin-backed arguments, help, compound commands and
background jobs do not. A root, built-in `eval` cell can also call them through
the stock tool bridge, which emits the extension `tool_call` and `tool_result`
events with the cell's `parentToolCallId`. Such a nested write counts only when
both events name a cell this root execution started, carry the same input and a
successful native result, and the root tool returns a completed foreground cell.
Background admission is not completion; this witness does not follow background
jobs. Writes from a failed or child-agent cell, writes that finish after their
cell has ended, and Bash commands run through the bridge do not count.
Only matching project text is sealed in the form of a digest, never a second
copy of the text. Other indirect calls, partial successes, oversized
batches, skill writes, replaced text and facts predating enrollment remain local.
The worker caps the witness at 65,536 entries per private bank; after that it
still retains ordinary native memories but does not attest additional facts.

After an admitted run has settled, the existing controller pump can pull one
bounded page per minute while the native lane remains resident. It gives
queued work priority, uses a single in-flight pull, rechecks enrollment and
native identity, and discards a page if its authority or destination changed
before import. The live Git root, repository-relative path and revision must
still match after native idle confirmation. Preparing a private bank makes
that worker eligible for a later readiness check, not for a read: its native
backend may initialize after attachment. Idle eviction permits one bounded final attempt; release does
not wait indefinitely for indexing, retry a missing acknowledgement or wake a
Host just to copy memory. Capacity eviction bypasses maintenance for a queued
lane. Stop or expiry cancels the pull's SSH probe without disconnecting the
lane's normal control channel. A short residency can leave records on the worker
until a later eligible run. Memory is never removed on either side by sync.

The durable cursor is bound to the native session, worker enrollment and
placement, and the HEAD destination. A bounded, cyclic scan can rediscover an
edited row or a reused SQLite row ID. Each page examines at most 64 working
rows plus one lookahead and returns at most 16 facts, 2 KiB each, in a 24 KiB
page. After a complete scan with one stable bank-change stamp the worker can
answer without reading or transmitting the same facts. A new Host attempt
invalidates that stamp, not the destination's record IDs. Native import IDs bind the
logical destination, origin and fact text, not the source row number or ID: two
rows with the same witnessed text in the same lane represent one imported fact.
Replay cannot overwrite existing records
or schedule another embedding for unchanged text. HEAD keeps a destination-scoped
digest receipt, not the fact text: forgetting an imported fact locally does not
make replay recreate it. A crash after reserving the digest but before native
commit leaves that uncertain fact on the worker rather than replaying it.
This is an append-only
transfer of observed facts, **not** a replica of updates or deletions. Neither
the cursor nor an SSH acknowledgement proves a vector exists. `lane_inspect`
reports page-level counts; only readback of a matching local model/vector
counts as indexed. `pending` counts a running native embedding task; `deferred`
means the text is present but no current task or vector was confirmed;
`disabled` means the configured policy is text-only. Imported records
are marked `IMPORTED` and receive lexical indexing. The HEAD adapter calls the
live BEAM `importFromDict({ working_memory: … }, false)`, never the worker's
export or a vector insert. Only new records are submitted for native
[embedding](https://github.com/can1357/oh-my-pi/blob/b55cd1bb664d8ab46ddc77f2a34eb47555dbf1ac/packages/mnemopi/src/core/beam/store.ts).
An active-model vector is checked locally
after the native task settles; a missing vector is not proof of provider
failure or an instruction to send the text again. The adapter uses the
pinned SDK's document embedding and conditional live-vector insert for just
the new rows. It never rewrites fact text or starts a whole-bank reindex.
The package's normal postinstall prepares `.upstream/worker-memory-sdk.mjs`
from the locked dependencies for stock CLIs that cannot import those helpers
directly. This does not build or replace OMP; a missing supported capability
does not switch the lane to a shared memory store.
Coordination receipts, text inserts and delayed vector writes all defer on
lock contention rather than blocking HEAD's event loop.
HEAD must have a persistent profile that remains safe on a normal bank reopen:
`mnemopi.noEmbeddings: true` for lexical-only use, or `models.offline: true`.
Immediate vector indexing requires an embedding provider already scoped and
authorized on the live HEAD bank. A local model name or cached weights alone
are not such a handle: text is searchable and the vector is reported as
deferred. The importer does not initialize an unscoped model, download one or
launch another CLI. A temporary offline or text-only override alone is not sufficient.

An online HEAD with embeddings enabled is **not** a destination, even if its
model name is local. The pinned stock [reopen repair](https://github.com/can1357/oh-my-pi/blob/b55cd1bb664d8ab46ddc77f2a34eb47555dbf1ac/packages/mnemopi/src/core/beam/store.ts)
embeds missing vectors and, on any stale model stamp, the whole bank. Other
native sessions can write stamps into the same project bank. The [embedding
resolver](https://github.com/can1357/oh-my-pi/blob/b55cd1bb664d8ab46ddc77f2a34eb47555dbf1ac/packages/mnemopi/src/core/embeddings.ts)
can use a process-wide provider before the named local model. Sync cannot bind
a future stock reopen to a provider per imported row. An enabled HTTP profile
is also ineligible; stock does not authorize redirect targets individually.
Changing the operator's durable policy later can change how native OMP uses
facts already stored.

No transferred text is submitted as a prompt, published to a messenger or
included in a sync diagnostic. Once stored, the destination's normal OMP
recall and compaction policies still apply to it as memory data. Anyone with
access to that native repository/profile can potentially recall those facts.
Only enable transfer for a trusted workspace. Secret-pattern checks reject
recognizable credentials; they cannot determine whether an arbitrary
natural-language fact is confidential.

### Management tools

The [head extension](../../src/extension.ts) restricts manager tools to
the managed root. Use live tool schemas for arguments and [head role
references](../../skills/head/SKILL.md) for operating policy.

| Tools | Authority and outcome |
| --- | --- |
| `lane_start` | Requires a durable user source, title, existing absolute cwd, exact model or native preset, and kickoff. A model selection note, brief, acceptance criteria, destination and workflow are optional. At most one new lane per source. Returns the durable ID and admission state, not completion. |
| `lane_message` | Explicit follow-up with a real authorized `sourceId` and the target lane. Deduplicate by source and lane; check destination, attachment/quote scope and identity compatibility. For a physical Discord work thread and a source from its exact guild parent, pin the HEAD-reviewed report route to that thread per handoff. This does not rebind the source or resume a paused lane. The same source may reach existing lanes only where those routes and reporting are authorized. |
| `lane_inspect` | Lists records without a live probe; inspecting a specific lane adds live status where observable, model readback, queue blockers and observed progress. Null actual state is unknown, not a match. |
| `lane_pause` | Takes a managed lane ID. Persists pause intent and requests an interrupt without claiming owned services or earlier effects are gone. |
| `lane_resume` | Takes a managed lane ID and an authorized original `sourceId`. May reopen a paused native goal after checking native state; never releases an uncertain submission or revives cancelled work. |
| `lane_close` | Records verified completion or cancellation. Not permission to merge, publish, deploy, spend, or delete a checkout. |
| `lane_models`, `lane_init_presets`, `lane_set_model` | Inspect native candidates, initialize missing presets, or explicitly change one idle lane; see [Models and presets](#models-and-presets). |
| `thread_inspect`, `lane_thread_update` and the `decision_*` tools | Use the [messaging and authority contract](messaging.md) for scope, original thread/approval identities and readback. |

Send only the original task, relevant evidence, constraints and acceptance
criteria to a lane; never copy the full head transcript. Controller-created
topics start with the exact observed head model, while explicit manager
handoffs use the model or preset selected at `lane_start`. Subsequent work
uses the topic's own saved model and session. Ordinary bound-topic work replies
in the operator's language through the controller outbox. Explicit manager
handoffs and their internal reports use English. No lane gains messenger
credentials. Distinguish dispatch acceptance, actual execution, native
settlement, verified acceptance criteria, and user delivery.

### Direct lane coordination

Lanes can work and deliver a final answer without a preliminary workflow read or
an intermediate status report. The [`lane_report` tool](../../src/lane-extension.ts)
records selected observations in the native journal. It hashes files in bounded chunks, verifying their identity
and metadata before accepting the digest, or hashes successful work tool results.
Tracked decisions and other coordination receipts are not work evidence. Duplicate
content and repeated waits do not refresh evidence timestamps; ordinary
commentary is not verification. Resolve only the exact tool/approval/job or
dependency wait. Direct-topic observations are inspectable and do not notify HEAD.
Changed manager-handoff evidence or wait transitions are queued for HEAD as
nonterminal observations. Queueing does not guarantee a new model turn or a
messenger message.
Lane observation reads request only the entries appended
after the source-bound journal cursor (`get_entries` with `since`). A missing
cursor fails the observation rather than replaying another request's history.
When only a starting position is needed, the extension reads the SDK session
leaf directly. The owner does not append or drain a separate observation journal.
Already-running owners without that capability keep using their stock response.
Ownership and outcome checks that need the full journal still read it. The
runtime exposes observation timestamps and `ownerCurrent`, not a guarantee
that a reported dependency is still live. Native children cannot use the
manager, report as the lane, or request tracked decisions.

A manager handoff returns its final result to HEAD for review. State a blocking
conflict in that result if no authorized work remains. If HEAD needs to choose
between in-scope options (for example, which lane owns a shared edit),
use [`decision_ask({to:"head", questions:[…]})`](messaging.md#approvals-and-owner-decisions)
even from a bound topic. It immediately queues one durable review of the same
pending native dialog. Omitting `to` keeps the default: a topic-owned question
goes directly to its authorized topic; a manager-handoff question goes to HEAD.
HEAD answers with an original option or escalates the same card on its original
route via `lane_review_decision`. Do not use a decision to change scope or
grant native approvals. A direct bound-topic owner instruction can revise
the assignment without a HEAD decision.
HEAD uses `lane_message` for a specific authorized follow-up; neither an
observation nor a decision supplies fresh dispatch authority. Do not poll or
schedule a model just to check for updates.

### Direct owner changes to bound-topic work

An authenticated owner's direct, explicit work instruction in a lane's own
bound topic supersedes conflicting task scope or acceptance in an earlier
HEAD brief. The lane applies the change inside its selected workspace when the
native session consumes the input, whether as a new ordinary prompt or as an
eligible steer. Apply only what the owner changed. A binding by itself does not
authorize work; quoted or forwarded content, attachments, historical excerpts,
child reports and sibling assignments do not acquire the owner's authority.
The original brief and acceptance remain available as prior context even if the
opening prompt never ran. They are not a veto over the owner's later instruction.

The [ordinary topic routing rules](messaging.md#topic-routing-and-controls)
still apply. Keep the original source, session and delivery identity; steering
does not change an existing manager handoff's reporting mode. There is no
separate HEAD approval, scope-review turn or replayed handoff. HEAD can still
coordinate shared edit ownership, dependencies and integration, and answer or
escalate a genuine tracked decision on its original route.
If a direct instruction joined a manager run, its decision keeps the opener's
card and destination. HEAD receives the question, not private steer text or a
claim that the original brief still represents current permission.

The instruction does not move the lane to another workspace or checkout,
take over sibling work, change operator settings, bypass tool restrictions or
native approvals, resume paused work, or clear an uncertain effect. It does
not undo completed work or authorize repeating a denied or uncertain action.
Old pending records from the retired review path are not a source of work or
permission and must not dispatch or replay on upgrade. This does not discard a
verified completed result still waiting for its first delivery on the original
route. An interrupted send is uncertain, not a reason to send again.

### Failed lane requests

Confirmed provider quota exhaustion is an operator decision, not a recovery
prompt. The controller sends one notice on the authorized reply route and holds
new prompts on that lane until the operator selects a model in its bound topic
with `/model --lane <provider/id>` or the current-lane option on Discord's
`/model` card. If the model-change acknowledgement is lost, selecting the same
provider and model on a fresh card in the original conversation can reconcile
the pending change against the original session. A cold lane's subsequent
native application does not replace the receipt for the operator's original
choice. This does not change HEAD or replay the failed request. A transient
HTTP 429 or model-capacity error alone is not evidence of
exhausted account quota.

Other native execution errors, including in topic-owned work, go to HEAD for
recovery. Before forwarding a lost-response report, the controller checks the
original attached session for an exact settled receipt. If HEAD was busy, it
checks again before forwarding; if a settlement state read fails, the next
wake retries the read, not the prompt. A verified result supersedes the obsolete
report, including an informational report from an older session without a
verified owner. Such a report cannot authorize corrective work. Neither a
missing ACK nor a detached client authorizes resubmission.
A failed run proven to have started no local or provider-executed tools can close
as failed and permit HEAD to select an eligible fallback and send a fresh,
scoped correction. Recovery authority comes from HEAD's active report, not a
source ID supplied in a tool call. Cancellation of the original request or a
newer operator model selection invalidates the report, even if the model was
changed back. A correction keeps the original approval route. If a dialog is
first seen after reconnect and cannot be tied to that request, it stays on the
native Host rather than appearing in the lane thread. Uncertain effects stay
fenced; the report does not authorize a replay or a move to another lane.

## Execution budget and Host lifecycle

[`maxHosts`, `maxSubagents`, and `idleMs`](../../src/config/config.ts) are explicit
operator inputs. `maxHosts` includes the head; the per-Host native child
concurrency budget is `floor(maxSubagents / maxHosts)`. This bounds configured
execution concurrency, not machine memory, CPU or provider spend. Lanes wait
durably when slots are full. Prioritize authorized follow-ups; approval and
stop controls remain reachable. A queued lane, a resident Host, an active turn
and an accepted work result are different states.

The separate [`headIdleMs` policy](../../DESIGN.md#idle-head-hibernation) can
unload HEAD when there are no resident lanes or controller obligations. It
does not reassign the HEAD slot to a lane. The Gateway retains admission,
not model or lane authority; waking resumes the same journal.

Each resident lane is an independent OMP process. Detaching the head's control
connection or replacing the head does not end that process. Reconnect only to
the matching owned socket, PID, native session ID/file and execution generation.
Hold unrecognized or unobservable owners against capacity rather than deleting
sockets or opening a duplicate writer. After idle timeout, eligibility to
unload requires actual native quiescence, no queued/admitted work, pending UI,
children, async wakes, unresolved submissions or owned services, and confirmed
journal persistence. An enabled native goal, including a paused one, can prevent
shutdown. Do not infer eligibility from `agent_end`, an RPC disconnect, a saved
file, or a lease alone. Release ownership and the slot only after actual native
exit; a shutdown ACK is not exit. Reload the same native session when authorized.

For a local lane, a socket left on disk is not itself a resident Host. HEAD
keeps the local handshake's native/owner PIDs, session and socket identity.
For older lanes without that identity, only a newer private exit receipt for
the recorded native PID and session can identify the owner. If both PIDs are
gone and the unchanged private socket refuses a connection, HEAD records a
durable journal fence and stops charging that inode against `maxHosts`. This
is not clean-exit or observation-flush proof. HEAD does not unlink the socket,
restore that journal, settle an input or change the lane's work state. A
replacement endpoint counts as unresolved; removing the residue does not
remove the journal fence. Worker retirement uses its own evidence, as above.

A read-only ownership snapshot may resample the full evidence for the same
root after native child registration and attachment invalidate successive
reads. After at most two resamples, another change leaves ownership
unverified. Root mismatches, other failures and maintenance drains do not retry.

The resident Rust owner owns the reconnectable socket and stock child. Bun and
the published SDK prepare and publish the native session under its exact
profile. One short-lived [SDK helper](../../src/host-sdk-helper.ts) per launch
reports native discovery before the launcher supplies its manifest. Only then
does the helper prepare the session. A worker records its launch fence before
sending the manifest. Discovery and preparation have separate deadlines, which
inherited output pipes cannot extend.

Configuration inspection uses `Settings.loadReadOnly`. Authorized mutations use
[SDK Settings persistence](../../src/omp/native-settings.ts), including normal
AgentStorage initialization or migration in the selected profile. The application
checks conditional edit authority before staging; OMP owns validation, conflict
handling, YAML formatting, merging and flush. Inspection does not open writable storage.

The Gateway and Host owner use that SDK helper for journal interpretation.
[Header identity](../../src/omp/native-journal.ts) uses stock
`sessionHeaderFromPrefix` with a bounded prefix. Full exit proof uses
`visitEntriesFromFileStream` through the retained descriptor's `/dev/fd` alias.
The SDK owns title slots, UTF-8 decoding, BOM and final-record acceptance, JSON
framing and malformed-record detection. The reader checks the same device,
inode, size and nanosecond modification/change timestamps after parsing.
Memory scales with the largest record; a missing descriptor alias or changed
journal cannot prove persistence.

Guarded shutdown calls the native session's `ensureOnDisk` and `flush`, then
captures its activation ID and leaf after checking the same root is idle.
The Rust owner verifies that exact checkpoint in the native journal after its
event channel has drained and the native child has been reaped. Only this proves
the affirmative graceful-flush receipt. An abrupt exit can release an ordinary
pipe owner when the latest activation in the stable same-session SDK journal
matches its captured activation and the event channel has drained. Gateway replacement
retains its exact child, owner and socket identity fences; original request completion and
uncertain external effects are reconciled separately without replay. Remote worker
result admission still requires the guarded checkpoint. There is no custom
start/result observation queue or persisted RPC completion ledger. The
[Rust publisher](../../host-owner/src/exit_receipt.rs) binds the private exit
receipt to the actual owner and child identity and publishes it atomically.

On the private v2 interrupt channel,
queue restoration uses the SDK's reassembled-frame byte limit: this is the value of
[`maxResponseBytes` in OMP 19.0](https://github.com/can1357/oh-my-pi/blob/v19.0.0/packages/coding-agent/src/modes/rpc/rpc-frame.ts#L341-L347)
and [`maxIntactFrameBytes` in 19.1](https://github.com/can1357/oh-my-pi/blob/v19.1.0/packages/coding-agent/src/modes/rpc/rpc-frame.ts#L341-L347).
An intact queue must not be reported as truncated. No second Bun runtime stays resident per Host.
For SSH workers the enrolled forced command, or a direct worker's `worker serve --direct`, hands its stdio to the Rust relay.
Admission and Host attestation can use a short-lived helper; no Bun process
stays just to forward bytes. SSH EOF detaches only that connection.
Gateway supervision reads the exact session, process and socket identity from a fresh handshake
instead of fetching the same full state again on the new connection.

The stock CLI's ordinary event stream reaches clients unchanged. The managed
controller uses the public SDK's `readRpcInputFrames` and frame codec; it keeps
persistent caller-ID correlation and requires a final newline before accepting
a response. Native and private commands share the SDK's `RpcOutputWriter`, which
owns ordered backpressure, disk spooling and write-failure cleanup. The installed CLI owns `set_event_filter`; Superagent does not
change it implicitly. Model and recovery reads use ordinary stock `get_entries`
after pending observation persistence, without private projection modes.
The [native owner contract test](../../test/owner-contract.test.ts) checks
reconnection, independent request IDs and exit evidence at this boundary.

The [Host extension](../../src/host-extension.ts) uses the exact registered
`AgentSession` and native persistence/lifecycle guards. Use native `wakeSources`
where available, or the older public `hasPendingAsyncWork()` where appropriate;
owned services, child work and unconfirmed completions still need separate
checks. The configured CLI must advertise the OMP 19 daemon process interface.
The [SDK daemon observation](../../src/omp/host-services.ts) uses the public
`daemonClient("startup-only")` and closes that connection after its inventory
request. OMP owns daemon startup, upgrades and service restoration under the
native profile. Inventory or authentication failure never becomes an empty result.
The retired OMP 18 broker interface is refused before launch.
The existing SDK helper owns each inventory query; there is no separate native
daemon-protocol shortcut or inventory manifest.
The SDK owns daemon connection retries. The Host bounds the entire inventory
request, including queueing, helper startup and daemon connection, to its existing
ten-second budget; a connection or upgrade exceeding that budget leaves ownership
unconfirmed.
A terminal service row is not confirmation that its native completion was
delivered. Reconcile exact ownership and matching completion journal evidence
with the yield queue. Name collision checks do not make service launch atomic
against another process using the same name.

For on-disk completion evidence, the Host extension reads the file once through
[the SDK parser and completion index](../../src/omp/head-completion-index.ts).
The same JavaScript index handles live session entries, including values that
cannot be represented by JSON. Topic history also uses the stock journal parser
directly, retaining its separate file-integrity and active-branch checks.
The optional [Rust HEAD core](../../host-owner/src/head_core.rs) contains only
DM timeline metadata/boundary operations and worker mount-candidate selection.

### Native memory preflight

Resolve the effective OMP memory backend for the selected native profile,
workspace, and launch settings. Any supported backend other than `off`
satisfies the managed configuration requirement; retain it unchanged. If the
effective setting is unconfigured or globally `off`, the fallback persists
only the selected profile's global `memory.backend: mnemopi`. Setup discloses
this before final save and applies it only after successful publication.
Gateway start/restart check the head profile before activating adapters; a
new head or lane Host checks its own workspace before launching stock OMP.
`doctor` only inspects the effective configuration. A workspace dotenv file can
select a different profile for native reads, but cannot authorize a global
write there. Lanes also honor the profile bound in the head's private launch
manifest, rather than treating its post-dotenv environment as operator input.

A restart runner checks eligibility without writing while the predecessor can
still accept a stop. If the fallback is needed, the runner applies it after
the predecessor exits and the runner obtains the lifetime lock, before spawning
the validated successor. A failure to write at that point fails the restart;
it does not restart the predecessor or activate adapters. Head and lane extension
composition must be valid before either launch can persist a fallback.

For a release update, the native `started` receipt identifies the replacement
Gateway and Host but does not select a version for the next launch. HEAD
records separate readiness evidence only after checking the original session,
presets and model/effort checkpoint. The same Gateway commits the version
pointer against that receipt, the live controller, and the unsuperseded stop
boundary. HEAD reports completion only after reading back the exact pointer.

The [guarded native writer](../../src/omp/native-settings.ts) rechecks the expected
configuration under the native lock, preserves unrelated settings, and reads
back the effective value. It does not overwrite stale values, higher-priority
disables or unsets, or unverified legacy/unknown settings. If enabled memory
cannot be verified, launch stays blocked. This preflight does not initialize
memory or verify live search. [Historical topic search](messaging.md#topic-routing-and-controls)
still specifically requires an active, searchable Mnemopi backend on the head.

### Native discovery and resume

[Native discovery](../../src/omp/native-sessions.ts) publishes symlinks to the
original journal and artifact directory in the active profile's native project
bucket. It does not copy transcripts, transfer a writer lease or wake unloaded
lanes. Use normal OMP discovery and `/resume`; native rules govern concurrent
writers and forks. An ordinary resume does not load managed role extensions or
attach to the running managed Host.

### Goal continuity

Within the entrusted objective, continue from verified intermediate results
without asking for per-step permission. Reuse one native goal or durable
workflow owner rather than creating competing aggregate goals. Goal controls
use native RPC continuation where enabled, preserving explicit tool exclusions,
`goal.enabled`, and operator approvals. The head waiting for a lane ends its
turn and wakes on actual events; it does not run a watchdog model. An idle
unloaded session does not execute a saved goal.

Explicit source-bound resume uses its own receipt, distinct from the ordinary
handoff for that source. Check outcome after native acknowledgement; an aborted,
failed, or zero-run resume is not successful continuation. A newer pause/cancel
invalidates older queued or in-flight resume claims. Head replacement only
resumes an eligible head goal as described in the [restart contract](../../DESIGN.md#explicit-restart).

## Models and presets

[`lane_models`](../../src/lane/lane-models.ts) derives the shortlist from native
availability and exact provider/model IDs. Model capabilities and prices are
catalogue fields, not measured quality, total cost or permission to spend.
The [model-selection skill](../../skills/head/references/model-selection.md)
can consult native judge when there is a real tradeoff. Starting a lane requires
an exact selection, not a judge call or a written justification. A subsequent
explicit model change still records its source and reason.

`lane_models` describes HEAD's profile, not the worker's. For an exact remote
selection, the lane's Host reports its active, available chat model from its
own profile. HEAD checks that readback before dispatch; a model absent from
HEAD need not be installed there. A missing or different worker model is not
permission to choose a replacement. Named presets still use their stored snapshot.

At startup, [preset initialization](../../src/omp/native-presets.ts) inspects native
`high`, `middle`, `low` presets. If needed the existing head gets one tracked
bootstrap turn; do not repeat an uncertain turn after reconnect or restart.
Create only missing presets and verify native readback before ordinary work
starts. Invalid, tombstoned, shadowed or operator-edited entries are not
overwritten. Managed presets follow the native `slow`, `default`, and `smol`
roles respectively when their available selections change. Refresh only the
entries still under management; do not switch existing sessions. Preset role
synchronization uses stock OMP's `pollFile` primitive at its 500 ms cadence,
with 150 ms debounce. OMP owns file replacement, missing paths and symlink
change detection. Startup reconciles once after registering the pollers.
A slow reconciliation every 120 seconds also observes permission-only changes
and recovered availability that need not change native polling metadata.
Errors and explicit `"deferred"` outcomes retain bounded retries; later
availability continues to be checked. Stop disposes the pollers and keeps the
existing write gate. These labels are preset names, not custom roles or
measured performance/cost tiers.

Each lane records a resolved model, any selection note, and the complete native
role/thinking preset snapshot if a preset was selected. A later preset/global
change does not change that snapshot. The public SDK owns preset validation,
role replacement, model/auth selection and effort precedence through a
nonpersistent Settings overlay. Snapshot capture uses `saveModelPreset` on an
overlay; application uses `applyModelPresetOverrides` and `applyModelPreset`.
The thin setter retains temporary-model journal semantics and the implicit
startup preserve-active-model path. Only the private launch config is persisted.
Resume and reconnect use the authenticated native owner's current available
model. OMP owns ordinary model changes, retry fallback, context promotion and
cooldown; the coordinator does not scan fallback journal rows or maintain a
second permission ledger. Native readback supplies the model shown in the
bound conversation's menu. A deduplicated notice reports a changed current
selection on the original route without claiming which model produced an
answer. The saved lane model remains the last explicitly requested choice.
Unavailability still holds dispatch. A new launch must confirm the exact
requested model before its first prompt; that unresolved selection remains
held across reconnect or owner replacement. Frozen presets and static PR
review selections retain their model/settings constraints. An authorized
`lane_set_model` can change one eligible idle lane with durable intent and
returns that change's own readback. The managed Host fences ordinary lane
model switches as maintenance and rechecks native activity before invoking
the setter; a menu click cannot use an earlier idle observation to switch a
lane that has since started work. If the selected model is already running as a
temporary fallback, its presence in `get_state` is not proof that it will be
restored as the lane's selected model. `config.model` is a head launch default,
not the lane default or a reason to overwrite a saved head's model on restart.
Managed Hosts use private settings overlays, with native session-scope
readback. Legacy lanes without a recorded selection adopt their authoritative
native model rather than assuming the current head default; only an unstarted
lane with no journal can adopt that default. Do not recreate a missing journal
to recover a recorded session.
This preserves existing native provider fallback and retry policy; it is not a
guarantee about every lower-level provider request.

Direct `/model <provider/id>` and `/effort` target the shared head even in a
lane topic. Discord's `/model` card and the explicit `/model --lane` command
can instead target the lane bound to that conversation.
Read-only queries can run while busy; mutations require native idle and session
scope, record intent and report the actual applied model/effort. A current
owner's explicit natural-language request can use `head_set_model` after its
successful turn settles. An ambiguous mutation is not retried. Only explicit
`/model preset <name> --global` saves the verified settings snapshot as global
default roles/thinking; ordinary head and lane changes leave global configuration
and other lanes alone. Native preset bootstrap/refresh and native auth updates
have separate scopes.

`/fast` displays the current mode and opens a menu on shared HEAD, even while
busy. A change requires Confirm on the original sent card and the same HEAD
session, generation, model and selected mode shown as current when it opened.
HEAD must be idle to change the active model family's tier; the owner serializes it as
maintenance, and the extension uses native `AgentSession` fast/ultrafast
controls and flushes the native journal. These APIs were checked in the
[pinned OMP SDK](../../DESIGN.md#stock-omp-and-verification-scope). No lane, global default
or provider request is involved. Readback distinguishes the selected mode
from whether OMP can use a fast tier for the current model, not whether a
provider accepted it. Uncertain mutations are held, not replayed.

Argumentless `/model` and `/effort` use the same read-only native catalogue and
effort capabilities to construct menus. A selection is a new owner control on
the original topic, not a model turn or native approval. The head validates
the menu's session and generation before applying it, and an effort selection
also requires the model for which the options were shown.

## Owner-facing reply voice

[SOUL](../../src/omp/soul.ts) is an instance-wide presentation preference, not a
role, workflow, or OMP profile. The default and the one saved override use
bounded choices for presentational concept (plain, editorial, or mentoring),
tone, register, detail, answer order, and emoji. The HEAD
contract still defines its identity. The `soul_update` native tool checks the
current root HEAD session and a fresh, explicit original owner request. The
controller derives the supported combination from that exact message, not from
model-supplied fields. A plain request already addressed to HEAD does not need
a command or a SOUL keyword. Questions, one-off requests, quotes, edits,
derived input, and restricted-group messages cannot authorize a change. The
instance ledger owns the revision and readback. Choosing a concept does not
change any other setting by implication or establish a new role.

The controller supplies the current voice on new, eligible owner-facing
HEAD turns (including synthesis from a normal lane report) and on direct
topic-reply lane turns. It uses the admitted run's delivery scope, not message
content or the current channel. A steer inherits the opening run's scope:
joining an active manager handoff does not give the lane the reply voice.
The private owned Host takes only the closed voice profile and renders a
root-only, temporary system block. An opaque admission token is removed at
the stock input boundary; neither token nor style enters the user history,
lane brief, or global `PERSONALITY.md`. Native task children, internal control prompts,
structured replies, and code-generated notices do not use it. Settings apply
to the next eligible run on a capable resident Host, without reloading its
session or changing SUPER activation. Hosts advertising reply voice v2 also
receive the concept; v1 Hosts continue receiving the original style fields
without the concept. Hosts with no capability continue unstyled.

The prompt boundary was compared with [Cataly `d2cb7078`](https://github.com/vntrevx/Cataly/blob/d2cb7078033ccab27895515d4c566fe7ed4078de/extension/index.ts#L1274-L1295),
[OpenClaw `6978b40e`](https://github.com/openclaw/openclaw/blob/6978b40e9d3812083064c97e24de00454d6bf868/docs/concepts/system-prompt.md#L166-L185),
[Hermes `242315ce`](https://github.com/NousResearch/hermes-agent/blob/242315ce571cde721e717a544cf8ae6c343315cf/agent/system_prompt.py#L547-L553),
and [Dori `3b5487df`](https://github.com/vntrevx/omp-dori/blob/3b5487df12540cdd428ebcf7455375d72921e2dc/skills/dori-mode/SKILL.md#L65-L74).
These are design references, not prompt or code reuse. The stock OMP extension
and RPC contract was inspected at [v19.1.1](https://github.com/can1357/oh-my-pi/commit/31ffee513f27a01bba7d4dfbe12bae239cdc646a);
the installed Host advertises the optional bridge rather than inferring it
from a CLI version.

## Workflow selection

The root role extensions add their own role instructions to native context.
They identify required role references by package path, not by the workspace's
skill aliases. For managed SUPER work, the roles receive only the native
skill-command paths from that Host's selected Superkit package. A same-name
project skill or filtered entry cannot supply a managed workflow procedure.
Use the [routing skill](../../skills/head/references/routing.md) and
[supervision skill](../../skills/head/references/supervision.md) for detailed
procedures. Native children do not inherit manager authority. General model
profiles can guide methods, not redefine the topology, routing or approvals.

Use direct work, native `task` or an ordinary lane unless a workflow has a
concrete advantage. `jevify` uses native Eval to classify independent
homogeneous items under a fixed rubric; it is not a SUPER workflow or a verification
substitute. Select SUPER only when its specific durable plan, evidence gates,
dependency handoff, or recovery artifacts justify the extra work. The head
may select a method inside an already authorized objective without claiming the
operator selected it. Read the installed skill and preserve its approval and
artifact ownership requirements.

[Workflow dispatch](../../src/lane/workflow.ts) binds each choice to the original
source and an explicit `workflow: {name, reason}` on every workflow-selecting
`lane_start` or `lane_message`, even when forwarding a user selection. A brief
or report is not the selection field. Preserve the original text and native
keyword interpretation; keep generated metadata fenced. Selection is
serialized, not injected as steering. A conflict or missing advertised
capability does not silently downgrade a selected SUPER request to ordinary work.
Managed Hosts attest which registered commands actually resolve to a loaded
Superkit module. Dispatch requires that attestation and the native extension
advertisement. Human help wording cannot substitute for package ownership;
a Host without the attestation cannot dispatch a selected workflow.

HEAD supports native Superstack as a separate branch-local mode, based on
[omp-superkit v0.6.3](https://github.com/dbc-hbin/omp-superkit/tree/a973ea21c7f1372714151b2a7cfaecd5fe993cc0).
For an original owner request routed to HEAD, a leading `/superstack` or
`superstack` is pinned at admission before checking the native Host's command
advertisement at dispatch. Discord's physically written text must corroborate
the selector. Telegram must corroborate it independently of the arguments,
which may contain protected formatting. Redaction cannot turn a task into a
toggle. Existing receipts without a selection stay ordinary across replay.
It is not a messenger control, a lane `workflow` value, or a native goal.
The native task prefix is followed immediately by the original route envelope,
so later task prose cannot establish background job ownership. A pending
selection fences later HEAD prompts and steers. Bare enable and exact `off`
wait for full native idle and carry no task or envelope. The current native
branch state can satisfy these idempotent controls after a lost response, under
the same exact session, generation and source authority. A contrary state needs
an actual native completion before cancellation; unavailable evidence holds
later work without replay. Native flags still govern whether the policy is applied; edits, quoted
text and reports do not select it. An older Host without the command holds the
explicit request instead of running it as ordinary work.

The owner forwards stock `agentInvoked: false` responses without inventing a
`prompt_result` or a second receipt acknowledgement. Actual OMP completion
events still use the native journal. A lost non-durable local response requires
an authoritative native postcondition, native completion evidence, or explicit
owner resolution; it never authorizes resubmission.

SUPER's commands and defaults are based on
[omp-superkit v0.6.3](https://github.com/dbc-hbin/omp-superkit/tree/a973ea21c7f1372714151b2a7cfaecd5fe993cc0).
Use a leading invocation; the `/` is optional in request text. These are OMP
extension commands, not registered messenger controls.

| OMP command | `workflow.name` | OMP skill | Default native keyword |
| --- | --- | --- | --- |
| `/super` | `super` | `skill://super` | None |
| `/super-plan` | `super-plan` | `skill://super-plan` | `ultrathink` |
| `/super-run` | `super-run` | `skill://super-run` | `orchestrate` |
| `/super-research` | `super-research` | `skill://super-research` | `workflowz` |
| `/super-graph` | `super-graph` | `skill://super-graph` | `workflowz` |

Plain SUPER arms the session without selecting a specialty workflow or implicitly
creating a goal in RPC. SUPER Graph selects the graph workflow, not plain SUPER
activation. Defaults apply only when the original request has no native keyword;
leave quoted and negated keywords to native OMP interpretation. `jevify` uses
the native notice, subject to native settings and Eval availability, with no
extension-command preflight. Installation, profile load, skill application,
actual native activation, goal creation, and work completion are separate facts.

Use only these current workflow values or `jevify`. Superkit removed ULW aliases
in [7078efa](https://github.com/dbc-hbin/omp-superkit/commit/7078efa1488ae7013665425a002cfffbbe8b312a)
and replaced Super Loop with native Plan/Run ownership and standalone Research
checkpoints in [e4594fe](https://github.com/dbc-hbin/omp-superkit/commit/e4594fe9294b8597f69f8810fc31e08027b49f63).
The bridge neither recognizes retired selectors nor maps them to another workflow.
On opening coordination storage, queued retired selections are cancelled with a
notice. Already submitted work retains its native receipt and follows the existing
owner's completion recovery without replay. Original JSON remains immutable,
and completed records remain readable. No old command, skill, flag, or
journal format is used to dispatch new work.

## Managed omp-superkit integration

[Preparation](../../scripts/prepare-super.ts) runs during `postinstall` or
`bun run prepare:superkit`, even if OMP is not installed. The
[declared source](../../upstream/super.json) is the official `omp-superkit`
repository's GitHub latest stable release. The installer uses the packaged ZIP,
not GitHub's source archives or the default branch. It accepts a renamed sole
ZIP asset and finds the package manifest at the archive root or under one wrapper
directory. [Managed installation](../../src/omp/managed-super.ts) accepts only the
current `omp-superkit` package ID. Discovery excludes configured copies of both
that package and retired `omp-ulw` packages, so an obsolete extension cannot
reactivate alongside the managed release.
Release metadata is public. CI authenticates only the metadata request to the
official latest or exact stable tag endpoint to avoid the shared runner's
anonymous quota. The token is not sent to asset, Git, or dependency downloads,
and is removed before CI starts the native test suite. Every CI run uses the production latest-release selector
once and passes its exact tag and digest to the source and packaged installers.

Verify the ZIP against the release asset's SHA-256 and stage it in a project-owned
immutable package keyed by that digest. Record the release tag, digest and tagged
commit in the active pointer and provenance. Git resolves the tag and verifies
ancestry but does not provide installed files. Existing commit-based pointers
remain readable; the first eligible release is prepared separately, even if it
tags the same commit. Ignore arbitrary dependency lifecycle scripts and run an
[offline native load probe](../../src/managed-super-probe.ts). One unstarted,
isolated OMP SDK session loads the package root and verifies that every
manifest-declared extension binds and is active, using the same check as a
stock Host. Installation does not run workflows or model turns, or require
specific Superkit commands, skills, prompt markers or session entries. The SDK
discovers package skills directly; the installer never rewrites a release
manifest to add resource declarations. CI runs private workflow/prompt assertions
with a separate checksum-verified release fixture.
The HEAD and lane contracts follow the native routing of
[Superkit v0.6.3](https://github.com/dbc-hbin/omp-superkit/releases/tag/v0.6.3):
Superstack controls access to pstack procedures; standalone Moonshot does not
inherit that gate or start a goal. Superagent keeps its own route and approval
rules and does not ship copies of those procedures. At
[upstream `7078efa`](https://github.com/dbc-hbin/omp-superkit/commit/7078efa148)
Superkit removed the legacy aliases and switched pointer tags to canonical
names. Native command discovery resolves enabled skills during prompt
composition. Serialize preparation via the update lock and publish
`active.json` with the SDK atomic writer only after validation.
Once installed, activate only releases from the same source whose tagged commit
matches or is a descendant of the active commit. Retain the last valid active
package and report failures. Do not delete older
packages or rewrite a user's checkout or global settings.

A production Gateway requires a valid active installation before adapter
activation. With that installation in place, startup does not wait for the remote.
Startup and periodic update checks run in ordinary code, not a model turn.
The Gateway selects the official latest stable release with `--latest` on its
startup check and every ten minutes while running, independent of CI test pins.
Every **new Host** resolves the active revision; a running Host or reconnect
keeps its existing immutable package. Before the owner exposes its socket, the
root session checks every manifest entry against the active extensions in its own
OMP `extensionRunner`, after deferred binding if necessary. The owner requires
the resulting canonical package path to match its immutable launch selection.
An import or factory failure, a disabled module, or an unavailable runner cannot
produce a ready Host. Reattaching a managed session requires its startup receipt,
not a match against a newer active pointer; an unverified older Host can still
be inspected and stopped. Gateway status distinguishes `head.loadedSuperkitPath`
(the attached head's startup receipt) from `ulw.packagePath` (next launch).
This is not a continuous check of workflow mode or prompt execution. Managed discovery preserves
unrelated native resources and avoids loading a duplicate omp-superkit instance. Refuse
configurations the stock CLI cannot express without silently changing scope,
discarding custom commands or enabling disabled extensions.

## Scheduled work and PR observation

- [Cron jobs](../../src/cron/cron-jobs.ts) run through the head's existing maintenance
  loop, not a Gateway scheduler or a second agent. `/cron` is a code-handled
  control scoped to the original owner's full route. `cron_create` requires
  an explicit request in the current admitted owner turn and the native tool
  policy. Edits, lane reports, native children and scheduled runs cannot
  register schedules. For tool registration, one source gets one durable
  receipt, which survives removal; command admission uses the normal input
  identity. During restart holds, list/show remain readable but changes are
  fenced.
- Persist the due-run ID and schedule advancement together. Check the original
  route and pending Gateway ingress before native submission; drain recovered
  stop/management controls first. Each job has at most one outstanding run;
  coalesce missed recurrences rather than replaying them. Scheduled work is not
  an interactive user source and adds no steering, workflow, delegation or
  approval authority. An unresolved run is not repeated; a head stop fence
  requires explicit per-job resume. Pause and removal can cancel a queued
  run, not interrupt submitted or uncertain work. Delivery uses the normal
  head outbox. Direct shell schedules are disabled: an authenticated route and
  scrubbed credentials are not a runtime capability boundary. Legacy shell
  jobs remain inspectable and removable; pending runs are cancelled rather
  than forwarded to a model, and queued shell output is not sent. Verify any
  previously started legacy run on its original host before resolving it.
  See the [operator reference](../OPERATIONS.en.md#scheduled-jobs-cron) for syntax and controls.
- [Repository PR intake](../../src/cron/cron-pr-intake.ts) is a typed cron job, not
  an executable prompt. Only original configured-owner controls from an allowed
  Discord or Slack parent enroll a repository. Slack PR mutations need a real
  owner message ordered by its physical `ts`, not a native slash invocation.
  Discovery pins the authenticated GitHub owner
  and repository, filters old/self-authored PRs, and records each offer before
  delivery. The separately authenticated registration/mode action sets a bounded
  unattended ceiling: review/comment, safe fix, or protected merge. The confirmed
  bot offer's Discord snowflake or Slack root `ts` identifies the one thread
  for that PR. Slack reuses the verified bot alert without an extra root post.
  Manual Slack mutations must follow the final confirmed message part; a file
  receipt alone cannot prove this order. A
  noninteractive controller receipt admits an exact SHA to a tool-less native
  lane; it is not owner input and cannot serve as a source for manager tools.
  No ordinary scheduled prompt, observed PR text or model answer grants authority.
  Older discovery-only registrations remain manual until the owner opts in.
  [Review control](../../src/pr/pr-intake-review.ts) binds subsequent actions to
  that lane, route, enrollment epoch, review input, delivered answer and SHA.
  A manual Slack review must be a fresh original message physically sent after
  the control that opened the current enrollment epoch, even on history replay.
  An edit to the same verified owner starter does not change its thread identity
  or authorize another command.
  Static review uses a trusted workspace without a contributor checkout. Unlike
  ordinary coding lanes, this restricted local Host must attest a tool-less
  session on a supported native provider before the controller submits patch
  data. The stock launch explicitly selects an empty built-in tool list
  (`--tools=`) and loads only the trusted lifecycle extension. Activation then
  checks the native tool sets before admission. No manager, coordination,
  shell or editing tools are available. Fix
  proposals and merge verdicts are data, not standing write authority. Each
  effect checks the enrolled repository, original route and policy revision;
  higher stages require an explicit policy or a fresh SHA-bound owner command.
  An uncertain write permits read-only reconciliation, not resubmission. See [operator commands
  and supported GitHub protections](../OPERATIONS.en.md#reviewing-new-external-prs-cron-pr-add).
- [PR watch](../../src/pr/pr-watch.ts) reads only explicitly registered GitHub PRs
  through existing `gh` authentication and GETs. Establish a quiet baseline,
  then record changed observations and their cursor together. Work only while
  the head runtime is available; a watch cannot recover every remote event
  between reads. A head stop holds old watches; a merged PR ends observation,
  while a non-merged closure can later reopen. GitHub content is untrusted, not
  a new owner source or authority to dispatch, resume, or perform effects.
  The same PR may be watched by different conversations without transferring
  registration or notifications. The original operator can inspect and remove
  their conversation's watch. A pass means the observed checks on the current
  head succeeded, not that branch policy permits merging.
- Lane watches observe the controller's existing records, not a second Host
  session. Status, stop, and notifications are scoped to the registration's
  original route; stopping observation does not pause or cancel the lane.
  An unloaded Host, an empty socket, and an `agent_end` event are not proof
  that the work stalled or finished. Clear observation requests may route to
  HEAD from a bound thread. Routing text alone changes no subscription.
