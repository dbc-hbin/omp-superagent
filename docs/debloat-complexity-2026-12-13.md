# Complexity reduction and SDK ownership

Historical snapshot at `5db5ce9`. See
[the subsequent structural consolidation report](debloat-structure-2026-12-13.md)
for the current source count and helper/error ownership changes.

Worktree: `/Users/hanbinnoh/Documents/omp-superagent-debloat`.
Branch: `debloat/moonshot-20261213`.
Original baseline: `9b831e82b1d773530657f7dc40eecb1fc2b2e719`.
Previous phase: `48e4481`.
Evidence date: 2026-12-13.

## Result

This phase removes **3,660 net authored source lines**, including the cost of
all new native tests. Cumulative reduction from the original baseline is
**9,759 lines, or 5.153%**. The 50% target is not met: another **84,933 lines**
would have to disappear while preserving behavior.

The changes remove duplicate ownership and optional fast paths, rather than
compressing formatting or moving implementation outside the counted tree.
Inventory and session parsing use the stock OMP SDK. Voice contracts now test
the production Rust implementation instead of maintaining a second TypeScript
voice implementation.

The complete installed-stock-OMP integration command exited successfully:
**3,007 Bun tests passed, 10 skipped, zero failed**. Rust gates reported
**5 + 42 + 376 passed, zero failed**, with seven environment-dependent Gateway
tests ignored by the ordinary Cargo gate. These counts overlap with native
tests invoked by Bun and must not be added into a unique-test total.

## Source accounting

| Area | Original baseline | Previous phase | This phase |
| --- | ---: | ---: | ---: |
| Gateway | 58,371 | 61,550 | 61,974 |
| Host owner | 11,026 | 10,873 | 8,988 |
| Shared native journal | 396 | 396 | 396 |
| Scripts | 1,408 | 1,513 | 1,471 |
| TypeScript runtime | 39,955 | 39,980 | 39,773 |
| TypeScript tests and fixtures | 78,228 | 68,973 | 67,023 |
| **Total physical source lines** | **189,384** | **183,285** | **179,625** |
| Nonblank source lines | 179,018 | 173,262 | 169,817 |
| Source files | 607 | 612 | 597 |

The fixed scope is Git-tracked authored `.ts`, `.rs`, `.py`, `.sh`,
`.mjs` and `.sql`, plus new unignored files of those types. It includes
tests, fixtures, SDK bridges and benchmark source. Dependencies, binaries,
documents, lockfiles and recorded measurements are excluded. Source moves
receive no reduction credit. Blank-line removal is not used as an optimization.

The previous phase also introduced a 149-line executable JSON contract corpus.
Charging that data against the reduction gives a conservative cumulative
**9,610 lines, or 5.074%**. The source-extension figure and this extra charge
are both retained rather than hiding the fixture cost.

The current source digest is
`c82ece8beec544eacbde257aceb9e8e4e95c06a0e88aed6e8ab59ea9bcdec297`.
The digest hashes sorted relative paths and file bytes, each NUL-delimited.
See [machine-readable source counts](debloat-2026-12-13/complexity-source-counts.json).

## Simplifications

### Inventory has one SDK owner: 791 lines removed

Removed the Rust inventory shortcut and its manifest. It independently
implemented daemon authentication, probing, listing and XDG root selection.
The existing short-lived SDK helper now handles every inventory query.

Request coalescing, concurrency bounds, the ten-second queue/startup/query
budget and compatibility with the older broker remain. The adapter still
requires confirmed absence before reading offline units. In the tested OMP
19.6.0 SDK, plain `probeDaemon()` defaults to `spawn: false`,
`upgrade: false` and `reconnect: false`.

This deliberately accepts SDK-helper startup and resource cost for requests
that previously used the native shortcut. No inventory speedup is claimed.

### Six optional accelerator paths removed: 1,335 lines removed

Removed native PR CI projection, complete-patch verification, group-delta
compaction, Git-index prefix skipping, topic-journal projection/rehydration
and the session-header scanning FFI export. Existing JavaScript consumers or
stock SDK implementations now own those operations.

Session headers use OMP's `sessionHeaderFromPrefix`; topic history uses its
`parseSessionContent`. The adapters retain caller-specific file identity,
size, UTF-8, active-branch and admission checks. The header wrapper still
distinguishes missing from invalid data and bounds reads to 1 MiB. Damaged
body bytes after a valid header do not invalidate that header.

The native shared journal scanner remains because actual Rust owner/Gateway
consumers use it. The optional FFI library now exports exactly three kernels:

- `omp_head_dm_boundary_v1`
- `omp_head_dm_metadata_v1`
- `omp_worker_mount_candidates_v1`

Their retained value is supported by the earlier phase's measurements; this
phase does not claim a fresh latency or throughput benchmark. The built library
was inspected and all three entry points were loaded and called through Bun.

Model and recovery journal projections also remain. Existing consumer tests
assert raw recovery data above 5 MiB becomes less than 64 KiB, and a
cursor-scoped response below 4 KiB replaces an unscoped response above 1 MiB.
Those bounds imply reductions above 98.75% and 99.609% respectively. They are
deterministic payload-size assertions, not new timing samples. Removing these
paths would discard material transfer savings.

### Voice contracts exercise the production implementation: 1,534 lines removed

Removed four obsolete TypeScript voice reference implementations and their
four test suites: 1,959 gross lines. Added or expanded 424 lines of direct
native checks and a shared connection seam, plus one gate comment line.
The new 178-line `gateway/src/discord_voice/api_tests.rs` is included in
the source count.

| Former reference responsibility | Native verification |
| --- | --- |
| Provider startup, models, authentication, recording policy, PCM and completed function calls | Actual loopback WebSocket through the production API connection body |
| Literal Korean/code/multiline drafts, duplicate/partial/cancelled/failed responses and budgets | Native API event matrices and correlated result packets |
| Exact author, channel and card; one-time consent; expiry, cancellation and late receipts | Native draft/service paths with actual loopback REST publication |
| Fragmented stereo output, owner-only input, barge-in, silence and bounds | Real native Opus encode/decode and existing RTP sender checks |
| DAVE membership and unexpected participants | Actual MLS exchange and Voice Wire WebSocket frames |
| Graceful close and missing acknowledgement | Actual provider close, observed socket closure and bounded timeout |

The only production API change extracts a private connection function:
`Api::open(config, key)` calls `Api::connect(config, key, LIVE)`.
The production endpoint remains fixed. No endpoint setting or new retry policy
is exposed.

The default Bun native contract gate already selects `discord::`, which
includes `discord::voice::`. Its existing runner rejects zero matching tests
and nonzero exits, so no parallel voice-only default gate was added.

A pre-existing reference discrepancy remains explicit: the deleted TypeScript
oracle rejected a receipt with `guild_id: null`; the shipping Rust
`Option<Id>` already treats explicit null as absence. The native code still
checks the authenticated bot, exact channel/text and any non-null guild.
This phase preserves production semantics rather than changing them to match
the obsolete reference.

These checks cover actual protocol/media components and service boundaries.
They are not one end-to-end `Voice.command -> Discord handshake -> provider
-> media -> stop` run, and they do not establish live-account compatibility.

### Dependency graph

Removed development dependencies `discord.js`, `@discordjs/voice` and
`opusscript` after the obsolete voice implementation stopped needing them.
Fixtures now import official protocol types and route builders directly from
exact `discord-api-types@0.38.59`, which was already present transitively.

Lockfile package entries fell from **151 to 107**: 44 removed, zero new package
entries, and no version or entry changes among retained packages. A final
`bun install --frozen-lockfile --ignore-scripts` reported no changes.

## Verification and provenance

| Check | Result |
| --- | --- |
| `bash scripts/test-omp.sh --installed` | Exit 0; release builds, typecheck, Rust and full Bun/native/PTY gates |
| Full Bun suite | 3,007 passed; 10 skipped; 0 failed; 50,433 expectations; 520.72 s |
| Head-core Rust tests | 5 passed; 0 failed |
| Host-owner Rust tests | 42 passed; 0 failed; 8.21 s |
| Gateway Rust tests | 376 passed; 7 ignored; 0 failed; 31.83 s |
| Affected PR/group/topic/worker Bun suites | 254 passed; 6 opt-in native tests skipped in this targeted invocation; 0 failed |
| Native-journal Bun suite | 54 passed; 0 failed; 254 expectations |
| SDK inventory consumer suite | 2 passed; 0 failed; actual socket startup and confirmed-offline store |
| Delayed SDK inventory deadline test | 1 passed; 0 failed; 8.22 s |
| Native voice namespace | 51 passed; 0 failed; 0 ignored; 2.01 s |
| Revised voice receipt deadline test | 1 passed; 0 failed; 1.02 s |
| Final head-core artifact consumer | All three retained symbols loaded and called with Bun 1.4.4 |
| Frozen dependency installation | Exit 0; 107 package entries; no changes |

The full Bun skips comprise nine opt-in SSH scenarios and one
capability-dependent unsupported-OMP scenario. The seven ordinary Cargo
ignores require explicit stock-OMP/Bun paths, disposable profiles and/or an
outbound-denied repair sandbox. They are not counted as passed by that gate.
See [verification evidence](debloat-2026-12-13/complexity-verification.json)
for the exact skipped names and artifact hashes.

OMP **19.6.0** and Superkit **0.6.3** were resolved from their official latest
release endpoints before validation. All six OMP SDK dependencies match
19.6.0. The installed Darwin ARM64 OMP binary was separately matched to the
fresh official SHA256SUMS entry. Full integration used Bun **1.4.4** and a
private Superkit installation at revision
`a973ea21c7f1372714151b2a7cfaecd5fe993cc0`.

The full log remains at
`.upstream/debloat-complexity-20261213/full-ci.log` (2,788,758 bytes).
Its SHA-256 is
`8ce33f77482ecf7abf13f32bff7e7fc474d408ab3870470dcb1c9fa0079a8f21`.
Large synthetic fixture payloads are not copied into committed documentation.

A supplementary `tsc --noEmit --noUnusedLocals --noUnusedParameters` audit
returned nonzero for existing unused bindings in unchanged
`gateway-protocol.ts`, `operator.ts` and `runtime.test.ts`. These flags are
not the project gate. The required `tsc --noEmit` gate passed; unrelated
cosmetic edits were not added to make the optional audit green.

## Remaining target and scope

The 50% ceiling is **94,692 source lines**; the current count is **179,625**.
The remaining 84,933-line gap cannot be closed by the small accelerator and
oracle removals verified in this phase. Large remaining regions implement
actual lifecycle ownership, delivery uncertainty, recovery, remote placement
and their consumer contracts. A coordinated ownership/protocol redesign and
test-scenario consolidation would need its own demonstrated equivalence.

No evidence from this phase establishes a safe 50% rewrite, and no such result
is claimed. The changes preserve the earlier Telegram SDK migration and prior
worktree commits. The main checkout remains at the original baseline.
No live installation, external account or remote branch was changed.
