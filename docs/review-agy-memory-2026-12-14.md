# AGY shared Mnemopi and engine-only HEAD selection

Date: 2026-12-14 (Asia/Seoul)
Worktree: `/Users/hanbinnoh/Documents/omp-superagent-debloat`
Branch: `debloat/moonshot-20261213`
Implementation baseline: `f9d805675ed0827efe67a430c023184f00c1e7d0`

## Delivered behavior

Ordinary messages already address HEAD, including messages in lane threads.
`/head` now selects only `omp` or `agy`. Discord registers one required `engine`
option with two static choices; the former free-form request option and custom
autocomplete path are removed. Missing, unknown, extra and stale free-form
arguments are rejected without becoming model prompts. Plain worker-placement
headers retain their original-source checks and support paths containing spaces.

The full native test exposed a related routing defect: a plain continuation in
an already-bound thread attempted historical memory lookup before using its
existing lane. Bound routes now supply their existing lane context to HEAD.
Unbound historical lookup and original authorization checks remain intact. The
existing grouped test failed on the unwanted lookup before the fix and passed
after it; the stock OMP native continuation/reconnect scenario also passed.

Managed AGY HEAD and AGY lanes automatically record settled activity in the
configured HEAD profile's Mnemopi banks. They can retrieve those records, and
other memories in the configured recall scope, with `memory_status`,
`memory_search(query)` and `memory_read(id)` through the existing MCP connection.
OMP uses its native memory tools against the same banks.

## SDK ownership and scope

| Responsibility | Owner |
| --- | --- |
| Profile, database and retain/recall banks | Native `loadMnemopiConfig` |
| Storage, indexing, recall, age promotion and closing | Native `openBank` / Mnemopi bank APIs |
| Native credential resolution for supported API embeddings | Existing OMP model registry and resolver |
| Memory transport and argument validation | Existing private bridge and official MCP SDK |
| Original work identity and write-attempt receipts | Existing Superagent coordination Store |

The adapter in `src/omp/agy-memory.ts` opens public native SDK handles without
an OMP AgentSession or hidden OMP HEAD. There is no separate memory database,
replacement memory schema, copied embedding implementation or additional auth
owner. Lane cwd is recorded as provenance; it does not select another project's
bank or widen the configured recall scope.

API embedding credentials are resolved only for the official OpenRouter origin
when the profile has no explicit key. Local/offline embeddings and custom
endpoints do not receive an implicit provider credential. The SDK owns deferred
credential resolution. Disabled or non-Mnemopi profiles remain unavailable.

Each MCP capability is bound to a target, generation and actual native session.
Both conversation metadata IDs must match, and access is checked again after an
asynchronous read. AGY lanes receive only the three memory read tools; HEAD also
retains its existing management tools and authorization checks.

## Recorded facts and recovery

Records contain the admitted request, recorded public answer or internal lane
report, workspace, target, model, native session, original input/request IDs,
observed ledger state and available native terminal evidence. A completed native
turn does not prove task acceptance or messenger delivery. Cancelled and
uncertain work keeps its actual label. Request/result text is bounded to
8,000/16,000 Unicode characters with explicit truncation markers.

The SDK redacts secrets in content and nested metadata. Records are imported
episodic observations with unknown veracity, not instructions or new authority.
Full native transcripts remain engine-owned. Search bypasses the native
per-client recall cache so concurrent OMP writes become visible.

The existing runtime pump drains up to 32 records per batch without delaying a
messenger answer. A revision avoids repeated scans when no activity changed.
Startup finds previously unattempted records from existing receipts. Each write
is reserved before dispatch and confirmed with the returned native memory ID.
An unconfirmed write remains uncertain and is not automatically repeated; the
native API does not provide an application-supplied idempotency key. A later
explicit resolution of execution uncertainty can produce a separate observation
of the new state. No execution or model prompt is replayed by memory recovery.

Native age promotion runs before the first write to preserve older eligible
memories. Shutdown drains admitted memory operations before closing the SDK
handles and Store. No extra polling timer, transcript queue or application-owned
memory worker is added; native SDK handles retain their own worker lifecycle.

## Verification

The final integrated command exited 0 in 67.75 seconds:

```sh
OMP_TEST_COMMAND='["/tmp/omp-hybrid.ZL1awX/stock-19.6.1/omp"]' bash scripts/test-omp.sh --installed
```

| Check | Final result |
| --- | --- |
| Native release builds and TypeScript `tsc --noEmit` | Passed |
| Host Rust tests | 22 passed, 0 failed |
| Gateway Rust tests | 138 passed, 0 failed |
| Bun suite, including native OMP and shared memory | 79 passed, 0 failed; 22 files |
| Whitespace/diff integrity | `git diff --check` passed |

Matching stock OMP CLI/SDK packages were 19.6.1, Superkit was 0.7.1 at
`4d45a1a3323546301fd552462b01ca7379f3366c`, Bun was 1.4.4, ACP SDK was 2.15.0
and MCP SDK was 1.32.2. The release gate freshly resolved the stable OMP and
Superkit releases and checked the selected package versions. Full evidence is
in `/tmp/omp-agy-memory.4pIm5B/final-gate.log`, with the command, duration and
exit code in `final-gate-result.json`. The earlier failed gate and the
before/after bound-thread regression logs remain in that evidence directory.

Focused checks cover native SDK banks, source scoping, secret redaction,
disabled settings, credential boundaries, cold reopen and MCP access.

The grouped native-memory test also drives the existing ACP peer through the
actual AGY session/runtime, Store settlement, native Mnemopi storage and official
stdio MCP search/read. It reads back the request, result, cwd, model, native
session and source identity. Reopening the Store and bank and resuming the same
ACP session keeps one prompt, one memory write, the same receipt and memory ID.
Runtime tests cover AGY HEAD/lane records, stale capabilities and uncertain writes
across restart. Existing command and routing tests cover engine choices and
ordinary HEAD messages. No new CI job or test matrix is introduced.

## Delivery boundary

This change is implemented and checked in the isolated worktree. It does not
publish a release, push or merge Git history, restart the production service,
register commands in a live Discord guild, send user messages, alter production
memory settings or run paid AGY prompts. Native SDK/MCP checks use temporary
banks and a controlled ACP peer. They do not certify every live AGY account or
external embedding provider.

The design is documented in [AGY engines](design/agy-engines.md). This review
supersedes the free-form `/head` and AGY-memory limitations in the earlier
[gateway hybrid review](review-gateway-agy-2026-12-14.md).
