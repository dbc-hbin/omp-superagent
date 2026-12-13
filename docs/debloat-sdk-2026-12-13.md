# Test retirement, latest OMP compatibility and Telegram SDK adoption

This is the previous phase snapshot at `48e4481`. See
[the subsequent complexity reduction report](debloat-complexity-2026-12-13.md)
for the current source count, SDK inventory ownership and voice test retirement.

Worktree: `/Users/hanbinnoh/Documents/omp-superagent-debloat`.
Branch: `debloat/moonshot-20261213`.
Original baseline: `9b831e82b1d773530657f7dc40eecb1fc2b2e719`.
First-phase commit: `0b2250b79c0ba907abafaa6315d9c5e3d8361d22`.

## Scope and decisions

This phase follows the explicit request to prioritize test removal, always check
current OMP and Superkit releases, and prefer SDK ownership even when it costs
some resources. Existing delivery certainty, permission checks, recovery,
attachments and user interactions remain the acceptance criteria.

The old transport implementations existed only to test another implementation.
Their retained observable contracts now run against the production native Gateway,
with real loopback HTTP/WebSocket boundaries and SQLite admission. Obsolete fake
SDK cache, promise instrumentation and error-hook mechanics are not presented as
native behavior. Compact TypeScript consumer tests retain controller-to-Gateway
behavior that Rust tests alone do not establish. Individual test counts change
because former fake-object cases are combined into behavior matrices; a lower
test count is not presented as a performance or coverage improvement by itself.

## Current versions

| Component | Verified release | Source and handling |
| --- | --- | --- |
| OMP | `19.6.0` | Official `can1357/oh-my-pi` release, published 2026-12-13 02:12:50 UTC; all six SDK dependencies use this exact version. |
| Superkit | `0.6.3` | Official `dbc-hbin/omp-superkit` release, published 2026-12-13 02:25:53 UTC; loading and behavioral tests use the same release. |

The ordinary `test:ci` and `test:baseline` commands resolve the latest official
OMP release. They reject SDK/release mismatches before testing and give an exact
update command, retaining a reproducible lockfile. Stock executables are checked
against official SHA-256 sums in a private installation. Current-release checks
do not silently replace the operator's global installation.

The verified macOS arm64 OMP binary SHA-256 is
`7766357b8afc38f3954371b4f873aad4cab09b85c441713bada035c3ad37e453`.
Superkit revision is `a973ea21c7f1372714151b2a7cfaecd5fe993cc0`, with managed
digest `e1e46d202889871750f5bfbe6c90993240a70bcb0e8fecf25d4adb7e49d0f5b6`.

Latest OMP no longer accepts the old explicit Bash `async` argument. The actual
native fixtures follow the public foreground window and observe real background
job state and settlement. The current RPC state includes `continueShortcuts`.
Superkit tests use the current discovered commands and active model presets.

Latest OMP owns native memory through its store worker. Local native memory is
verified with the current SDK. The already documented remote-import restriction
for worker-owned banks remains explicit: no second database owner is opened to
simulate atomic import support. Legacy transaction-capable memory contracts use
an explicitly named isolated compatibility fixture, not a claim that the latest
worker proxy exposes synchronous SQLite transactions.

## SDK boundary

`src/gateway/telegram-sdk.ts` uses grammY for Bot API requests and multipart file
serialization. Rust retains the existing event/effect ledger and strict outcome
classification. An HTTP status alone cannot establish whether a remote effect
was applied; raw response bytes and status return to the existing native parser
without JavaScript numeric conversion. That preserves large retry values and
the distinction between confirmed rejection and uncertain delivery.

Each request uses a bounded Bun child through the existing native subprocess
lifecycle. There is no persistent second Gateway or retry owner. Bot credentials
and request bodies travel over stdin, not process arguments. Child errors do not
print SDK causes, tokens, URLs or user payloads. Existing proxy environment
settings are forwarded narrowly, preserving reqwest's uppercase precedence,
explicit empty values and CGI suppression. The native binary verifies the installed SDK
script bytes at construction. File downloads retain the existing streamed,
origin-checked Rust path.

The child has a 45-second deadline and a 16 MiB response bound. Redirects are not
followed and no automatic-retry transformer is installed. Native lifecycle tests
observe process disappearance after cancellation, timeout and output overflow.

Five isolated loopback `getMe` children used 23,773,184–23,789,568 bytes of peak RSS
(about 22.67–22.69 MiB). Each sample issued exactly one request. The coarse wall
clock reported 0.01 seconds per sample. These are child costs, not whole-Gateway
memory, end-to-end latency or a claimed speedup. Raw samples are in
[telegram-sdk-current-resource.json](debloat-2026-12-13/telegram-sdk-current-resource.json).

The obsolete 105-line SDK experiment was removed after the production path
replaced it. The first-phase experiment output is retained as historical evidence.

The SDK migration itself is not a production line-count reduction: the existing
certainty parser remains, and the SDK adds request glue. The substantial removal
comes from retiring duplicate implementations and their tests. Discord and Slack
production adapters remain native; this SDK migration is specifically Telegram.

Seven isolated SDK proxy cases and five native environment cases passed. Each
native environment ran the existing 18-case HTTP certainty corpus (90 matched
outcomes, not 90 new tests). See the [SDK proxy evidence](debloat-2026-12-13/telegram-sdk-proxy-checks.json)
and [native proxy evidence](debloat-2026-12-13/telegram-sdk-native-proxy-checks.json).

## Contract transfer

| Removed reference responsibility | Actual consumer retained |
| --- | --- |
| Telegram raw API fake and update simulation | Native adapter through grammY against local Bot API: HTTP/envelope certainty, cursor/replay, approvals, attachment bytes, forum topics, activity and authentication. |
| Discord fake thread objects | Native REST/WebSocket matrix: exact source/route identity, fresh capabilities and tags, title/archive/tag PATCH followed by authoritative GET, one attempt and uncertain readback. |
| Discord approval mocks | Native interaction and SQLite admission contracts, including modal, select and question flows, generation replacement, durable-answer ACK/cleanup failures and readiness shutdown. |
| Discord attachment mocks | Native bytes and exact route identity, validation before HTTP, credential-free CDN requests, redirect/status refusal and cancellation without retry. |
| Slack SDK doubles | Native Socket Mode/REST boundaries for cards, ACK loss, private modal input, attachments, permission checks, exact history pagination and activity. |
| Pure dialog normalization hidden in a transport suite | Independent TypeScript dialog tests. |
| Queued approval restoration tested through the old transport | Real Superagent and TypeScript Gateway IPC client against the retained fixture server/Store and recording messenger. |

The final retirement review added previously missing observable combinations
before closing the migration. Telegram now directly covers durable cursor replay
after HTTP/SQLite failure, age expiry, reconciliation readiness and durable-only
approval dismissal. Discord directly covers uncertain approval restoration,
reply-preserving output failure and download boundaries. Slack directly covers
lost ACKs after durable admission, failed card updates, revoked route access,
history completeness, blocked-modal ordering and queued input during recovery.
These additions are test-only, apart from compile-time test routing hooks; their
source cost is included below. The native tests do not connect to live accounts.

## Source accounting

The original 50% goal is **not achieved**. Cumulative authored-source reduction is
**6,099 physical lines (3.220%)**, including all replacement native tests, fixtures
and SDK glue. This phase removes a net **4,863 lines** beyond the first-phase
commit. The nine retired transport/reference test files account for 7,668 gross
deleted lines, which must not be confused with the net repository reduction.

| Area | Original baseline | Current | Net change |
| --- | ---: | ---: | ---: |
| `src` | 39,955 | 39,980 | +25 |
| `host-owner` | 11,026 | 10,873 | -153 |
| `gateway` | 58,371 | 61,550 | +3,179 |
| `native-journal` | 396 | 396 | 0 |
| `test` | 78,228 | 68,973 | -9,255 |
| `scripts` | 1,408 | 1,513 | +105 |
| **Total** | **189,384** | **183,285** | **-6,099** |

Files: 607 to 612. Nonblank source lines: 179,018 to 173,262. The denominator
counts authored `.ts`, `.rs`, `.py`, `.sh`, `.mjs` and `.sql` source, including
new tests and experiment harnesses; file moves contribute zero reduction.
Dependencies, binaries, lockfiles, Markdown and recorded measurement data are
excluded. Charging the first phase's new 149-line HTTP JSON fixture as extra
implementation cost gives a conservative cumulative reduction of **5,950 lines**.
The source ceiling for a 50% reduction remains 94,692, requiring another 88,593
net source lines removed from the current tree.

[Machine-readable counts](debloat-2026-12-13/source-counts-current.json) retain
both the original baseline and first-phase checkpoint. No deleted behavior is
counted as a successful reduction, and new code is not hidden in another folder.

## Remaining boundaries

The reference Gateway/server/Store graph remains because existing ownership,
restart and controller-consumer scenarios depend on its connected synchronous
fixture. The voice/provider oracles also retain unmatched transport-specific
contracts. Removing those files before transferring their unique behavior would
weaken the current acceptance criteria. No new persistent owner or generic IPC
facade was added merely to hide this test infrastructure.

The 21,000-line runtime corpus already has 451 direct tests and 164 parameterized
test declarations. An additional read-only duplicate-window audit found only
three repeated nonblank eight-line setup windows, each occurring twice. The two
concrete remaining fixture opportunities save roughly 15–25 and 10–20 lines;
neither supports a large reduction without changing scenario ownership or
discarding distinct consumer assertions.

The unused `@slack/web-api`, `@slack/socket-mode` and `abort-controller` direct
dependencies were removed with their last executing imports. Voice and Discord
dependencies that still have callers remain. The existing OMP memory worker
limitation is recorded above and remains covered as a refusal, not a fabricated
successful remote import.

## Integrated verification

The final integration gate uses the verified unmodified installed OMP through
`bash scripts/test-omp.sh --installed`, which still resolves the official latest
release and rejects SDK mismatches. It prepares the latest Superkit in a private
test root, rebuilds/stages native artifacts, checks TypeScript, runs both Rust
suites, and enables native and PTY cases in the complete Bun suite.

The first integrated run exposed two stale test assumptions that the narrower
gates did not reach. OMP 19.6 returns native task admission before completion;
the chat model fixture now uses public `wait` and reads the exact `agent://` job
output, with an additional matching-completion receipt assertion. The real
setup PTY snapshot also omitted `releaseUpdates: false`, which the baseline
template already persisted. Its expected value was corrected without changing
setup or runtime behavior. Both targeted real-consumer reruns passed before the
final integrated gate. No completion, authority or delivery assertion was weakened.

| Gate | Result | Scope |
| --- | --- | --- |
| Latest stock OMP/Superkit integrated CI | **3,080 passed, 10 skipped, 0 failed; 50,713 expectations**, 447.69 seconds | Full Bun corpus with native and PTY cases enabled; native build and TypeScript check also passed. |
| Host owner in integrated CI | **22 library + 48 binary tests passed**, 0 failed | Final Host production source; no later Host edits. |
| Gateway in integrated CI | **350 passed, 7 ignored**, 0 failed | Before the final test-only retirement parity additions. |
| Final Gateway suite | **367 passed, 7 ignored**, 0 failed; 31.83 seconds | Complete final native test crate, including all late parity additions; binary/doc targets also passed. |
| Final default messenger gate | **3 passed, 0 failed**; 38.34 seconds | Default Bun tests invoke actual Discord, Slack and Telegram Rust suites and reject empty filter matches. |
| Final native release build/staging | Passed | Worktree Host, HEAD library and Gateway artifacts. |
| Final TypeScript and whitespace checks | Passed | `tsc --noEmit` and `git diff --check`. |

After the successful full CI run, changes were limited to native test cases and
compile-time test hooks. The complete affected native suite, default messenger
consumer gate, release build and type check were rerun on that final tree. The
unchanged stock-CLI/PTY integration corpus was not rerun a third time. Counts from
these overlapping gates must not be added together as distinct test coverage.

The ten Bun skips are nine opt-in SSH scenarios and one restricted-launch sandbox
scenario. The seven ignored native repair tests require separately prepared stock
packages, trusted executable variables and, in several cases, an outbound-denied
sandbox. Live messenger accounts, provider calls and remote SSH hosts were not
exercised. The report therefore records verified local/consumer behavior, not an
unbounded guarantee about external installations.

[Verification summaries and log hashes](debloat-2026-12-13/verification-current.json)
retain the initial two failures, their targeted fixes and the final green runs.
[Version provenance](debloat-2026-12-13/latest-provenance.json) records the official
releases and the installed binary hash. The original `release/0.2.2` checkout
remains clean; this work is isolated on the worktree branch.

Reproduce the full current-release gate from this worktree:

```sh
bash scripts/test-omp.sh --installed
```

This command checks the latest release even when selecting an installed stock
executable. Run Cargo gates sequentially when sharing the target directory.
