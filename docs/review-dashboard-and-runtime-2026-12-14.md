# Persistent dashboard and functional bug review

Date: 2026-12-14 (Asia/Seoul). Worktree: `omp-superagent-debloat`.
Branch: `debloat/moonshot-20261213`. Baseline: `121ee750123b268e19f86ba29282ae4b7572e380`.

## Result

The on-demand dashboard command has been replaced by one persistent, image-free
`dashboard` message in a private `sa-dashboard` channel per allowed Discord
server. Existing controller observations provide HEAD and lane activity, remaining
account quotas, one-time reservations, and recurring jobs. Native Gateway owns
the channel, publication receipts, and edits through its existing Twilight client.

The controller uses its existing maintenance interval. It publishes at 30-second
intervals and reuses a display-only quota result for five minutes. It does not
start a model turn, probe or wake dormant lanes, advance schedules, or add a second
execution owner. The Gateway edits only changed content and retains creation
intent before a POST. An uncertain creation is reconciled from its owned channel
or message history; absence from an incomplete history page never permits another
post. Current ready-controller authentication is required for the internal
snapshot endpoint, which does not accept a destination.

At 90 seconds without a fresh controller snapshot, the next native refresh shows
unknown connection state. A current, matching hibernation checkpoint instead
shows "HEAD 절전 대기"; normal sleep is not reported as a connection failure.
The existing metadata proves the session/generation, cleared live HEAD,
operator-stop boundary, and absence of a reserved wake. No probe or wake is added.

The slash command has been removed from parsing, help, shared registration
catalogs, and the former command-specific tests. The native board has two focused
behavior tests; the existing runtime test now exercises periodic publication.
No dependencies, CI jobs, or parallel acceleration paths were added.

## Confirmed defects fixed

| Defect | Evidence | Change |
| --- | --- | --- |
| Live Discord menu was stale | Read-only live GET returned 12 global commands; 8 current names were missing and allowed guilds had no shadow registrations. Startup and self-update never called registration. | Run the same native registrar once in the existing background maintenance task after authentication. Exact definitions use GET only. A mismatch is read back after replacement. Unknown global commands and guild shadows block automatic writes; explicit CLI `--apply` retains its deliberate full-list replacement. |
| Slash option boundary disagreed with HEAD whitespace rules | A BOM-framed STRING argument failed the expected ingress assertion. Rust and JavaScript differ on BOM/NEL whitespace. | Use the existing ECMAScript trim character set; do not split, collapse or reconstruct the free-form argument body. |
| Collaboration revoke required one literal separator | `remove\t  BOT_ID` failed to produce its revoke card. | Share the same whitespace predicate for the verb boundary and ID trim. The existing behavioral test covers BOM plus tabs and NEL rejection. |
| Presets lost an upstream routing pin | Both freeze and role sync changed `openrouter/z-ai/glm-4.7@cerebras:high` to an unpinned selector. | Use OMP SDK `formatModelStringWithRouting` and `routedModelsAreEqual`. Preserve manual presets pinned to a different upstream. |
| HEAD could choose an ambiguous flattened model identity | Two advertised provider/model pairs flattened to the same selector; the old branch issued an extra native model mutation. | Require one exact match, as the lane path already did. Preserve the prior model when ambiguous. |
| Cron list disagreed with restart hold | A recurring job was shown as scheduled while the same restart fence prevented polling it. | Read the actual restart fence in the shared timing projection. Dashboard snapshots include only jobs whose original source remains authorized. |
| Repair rejected a supported SDK preset overlay | Real data-only repair preflight rejected a `null` preset with “Unsupported native owner policy shape”; installed SDK supports disabled-preset tombstones. | Preserve `null` preset entries without relaxing other profile shape checks. |
| Kakao changed literal shell paths in code blocks | Fenced `cd ~/project` was rendered as `cd ∼/project`. | Keep CommonMark code-block text literal while retaining ordinary prose range formatting. |

Each defect above was reproduced before the relevant fix. Regression assertions
extend existing suites except for the two essential new board lifecycle tests and
one Kakao code-literal case.

## Slash menu and arguments

The current catalog contains **20** top-level commands:

`help`, `head`, `new`, `main`, `resume`, `status`, `context`,
`compact`, `model`, `effort`, `fast`, `stop`, `restart`, `usage`,
`usage-reset`, `cron`, `resolve`, `repair`, `update`, `collab`.

The live app was missing `head`, `repair`, `update`, `cron`, `resolve`,
`fast`, `usage-reset`, and `collab`. Existing live `model`, `effort`, and
`stop` already had the optional STRING `text` field: ordinary-space failures
cannot be attributed to a missing option on those commands. The dry-run drift
report also includes option descriptions.

Tests cover every argument-bearing definition, repeated spaces, tabs, quotes,
multiline bodies, BOM/NEL, invalid or duplicated options, original route and
interaction identity, and the removed dashboard command. Downstream review traced
`model --lane`, preset selection, effort, quoted cron schedules and prompts,
`head`, `new`/quoted workspaces, `main`, resume, and compact instructions.

Discord's top-level slash picker is distinct from argument autocomplete. This
change restores the top-level menu. Free-form text remains available for arbitrary
models, lane IDs, quoted schedules, and prompt bodies. Empty `model` and
`effort` retain their existing selection menus.

## Review coverage

| Feature area | Review and checks |
| --- | --- |
| Discord | Shared catalog/build output, actual live registration metadata, adapter ingress, source provenance, interaction options, collaboration grants, startup/reconnect, native REST, persistent board, and exact controller bridge. |
| Runtime and storage | Feature paths through admission, deferred routing, DM timeline, original input identity, settlement, model and effort controls, approvals, restart/quota holds, native outcome/journal interpretation, hibernation/rotation interfaces, and migrations. |
| Cron and PR automation | All cron and PR modules: scheduling/overlap, source authorization, immutable repository/SHA/material proof, review/fix/comment/merge boundaries, manual approval, policy revisions, durable attempt receipts, unknown-effect reconciliation, and tool-less native review. |
| Native host and Gateway | RPC validation and framing, SDK worker lifetime, private socket and process ownership, startup/reaping, wake retry, readiness, restart, admission/receipt boundaries, attachments, and graceful shutdown. |
| Other messengers | Slack SDK reconnect/timeout/ACK and output routes; grammY polling and durable cursor; Telegram callbacks/entities; Kakao routing/cursors/delivery/rendering. Existing essential tests exercise voice consent/stop and provider transport, without live audio hardware. |
| Models, memory and workers | SDK preset and profile ownership, upstream pins, native session discovery, worker ledger/capacity/generation/checkout custody, repository and profile boundaries, result transfer, minimal memory import and SDK partial-failure behavior. |
| Repair and installation | Repair TypeScript and relevant native launch boundaries; all managed Superkit/probe paths; provenance/checksum/ancestry/activation, credentials, config, release handoff, setup and CI entry points. |

The large controller and coordination store were reviewed by feature paths, not
claimed to have been exhaustively verified line by line. Some enrollment, remote
bridge and native repair custody permutations remain covered by existing tests
and focused source inspection rather than independent live execution.

## Live readiness and deployment boundary

Read-only metadata inspection found one configured Discord server, the configured
owner present, bot Administrator permission (therefore channel creation permission),
and no existing `sa-dashboard` channel. No credentials or message bodies were
printed. No live registration, channel/message creation, bot restart, deployment,
GitHub effect, provider turn, or remote worker mutation was performed.

The live app still exposes its previously registered 12 commands. The new menu
and board take effect when the reviewed Gateway and HEAD are deployed together.
Discord server administrators retain their platform-level access to a private
channel. A fully offline Gateway cannot update its existing Discord message until
it returns.

## Validation

The final integrated gate passed with stock OMP **19.6.0**, Superkit **0.7.0**,
Bun **1.4.4**, and matching SDK packages:

- TypeScript: passed.
- Host owner: 22 passed, 0 failed, 0 ignored.
- Gateway: 137 passed, 0 failed, 0 ignored.
- Bun: 59 passed, 0 failed, 2,357 assertions across 17 files.

The unauthenticated Superkit metadata request initially returned HTTP 403.
Repeating through the installer's supported authenticated metadata path, using
the existing GitHub credential without printing it, succeeded. The stock CLI,
release checksums, release selection, and tests were unchanged.

The full command was `CARGO_BUILD_JOBS=4 bun run test`. The exact final source,
including the hibernation display follow-up, passed with exit 0; its log is
`/tmp/omp-dashboard-review.87HmHY/full-gate-final.log`. The native Gateway suite
took 35.21 seconds and the Bun suite 25.01 seconds in this run. These are test
durations, not messenger latency measurements. `git diff --check` also passed.

Passing these checks is evidence for the listed behavior and regressions, not a
proof that all future bugs, live Discord client propagation delays, provider
failover, remote SSH races, or hardware/OS restart scenarios are impossible.
