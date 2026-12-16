# Minimal worker memory and structural debloat — 2026-12-14

## Result and scope

This follow-up restores optional Worker→HEAD memory as native SDK observations and removes redundant implementation layers. The code lives in `debloat/moonshot-20261213`, starting at `722b7e35b9142f9d5627f7243caae123b266e7de`. It does not replace the running installation.

The [source count record](debloat-2026-12-14/minimal-source-counts.json) includes the restored implementation and its behavioral tests. All authored source falls from **170,003 to 169,264 physical lines**, a net reduction of **739 lines**. Against the original `9b831e82b1d773530657f7dc40eecb1fc2b2e719` baseline, the cumulative reduction is **20,120 lines / 10.62%**. The 50% target is not reached.

## Minimal native memory

Enable `remoteMemorySync: true` for the optional flow; the default remains false. Existing enabled configurations now use the new adapter.

| Boundary | Implementation and owner |
| --- | --- |
| Source observation | The root worker's public OMP `tool_result` hook records fully successful project-scoped `retain` and `learn` calls, including calls inside Eval. OMP's SessionManager persists the custom entries. |
| Transfer | The existing authenticated native `get_entries` path returns a journal snapshot. The controller checks native settlement, session identity and unchanged lifecycle version before accepting it. |
| Destination memory | HEAD's existing OMP `AgentSession` supplies `rememberScoped` and the effective retain target. OMP owns the bank, persistence, indexing, recall and secret redaction. |
| Provenance | An imported note identifies its original owner, repository or pinned directory, worker, lane, session, journal entry and tool call. It has `IMPORTED` trust and disabled extraction. |
| Deduplication | One hashed coordination receipt per owner/project/content is reserved before the write and confirmed after the native acknowledgement. No new memory database or import engine is introduced. |
| Scheduling | An independent per-lane operation runs after answer settlement or from the existing idle pump. It does not hold answer completion, the next prompt, worker preparation or controller stop. |

The implementation is [worker-memory-notes.ts](../src/omp/worker-memory-notes.ts), wired through the [Host extension](../src/host-extension.ts), [HEAD extension](../src/extension.ts) and [runtime controller](../src/runtime/controller.ts). The helper is 106 lines including types, comments and whitespace.

Each imported note has a unique marker around its provenance and fact. This avoids the native SDK's content deduplication changing an unrelated existing fact's source, scope or authority. The wrapper explicitly describes a source-project observation. It is not extracted into a context-free native fact.

A confirmed receipt skips repeat observations, including a new source entry containing the same fact. Deleting the imported note from HEAD does not cause a routine scan to recreate it. An attempted write without a confirmed receipt remains uncertain and is never automatically repeated. This is at-most-one automatic attempt, not a claim of exactly-once delivery.

Read or memory-open failures occur before a native write and can be retried on later idle pumps, at most once per second. An idle reattached lane is eligible even when its original prompt was already settled. The source snapshot is checked against its captured native version before import; after capture, immutable notes can finish while a later turn runs. Ownership is rechecked after a native write before accessing Store, so stopping the controller can close Store without waiting for memory persistence.

This is a one-way import of newly observed, fully successful explicit project-memory calls. It does not scan existing bank rows, transfer global facts or managed skill files, infer success from partially failed calls, or propagate source-side deletions. Existing worker banks, native profiles and historical proof files are preserved. The prior unsupported full-bank importer is not revived.

## Structures removed

| Area | Change | Behavior retained |
| --- | --- | --- |
| Optional HEAD FFI | Deleted the Rust DM timeline and mount-candidate library, Bun FFI loader, artifact verifier and shared-library build/release plumbing. | One TypeScript implementation now performs timeline selection and mount filtering. |
| DM timeline | Restored the exact TypeScript implementation from the parent of `f7def47`. | Existing getter ordering, duplicate/boundary behavior and malformed input semantics remain covered by the original tests. |
| Mount candidates | A small lexical filter on already canonical mount points replaces buffer encoding and native calls. | Component boundaries, traversal order, duplicate mount views and unknown-topology handling remain intact. |
| Store contracts | Derived public Store/DeferredRouting types from their sole implementations instead of maintaining duplicate method inventories. Moved behavioral comments to the methods. | Original coordination transactions and receipt semantics remain; the obsolete optional `queueStates` compatibility path is gone. |
| Discord voice | Collapsed Provider/Backend and Setup/Authorization wrappers; removed duplicated auth state and repeated setup/cancel cleanup. | Native connection cleanup, allowed speaker/room and written work consent remain unchanged. |
| Voice playback | Songbird `AsyncReadOnlySource`/`AsyncAdapterStream` plus Tokio's bounded duplex stream replace the custom queue, condition variable and Read/Seek implementation. | PCM format, nonblocking overflow failure, EOF and stop behavior are tested with the actual SDK reader. |
| Discord presence | Removed the pre-IDENTIFY REST identity query and duplicate saved-account plumbing. | The authenticated READY identity selects saved presence; IDENTIFY remains invisible. |
| Slack/Telegram | Removed destination-probe shared futures/maps, a private Slack method enum and reply wrapper, dead Telegram error fields and infallible Result wrappers. | Fresh authorization, platform SDK behavior, durable intake and uncertainty handling remain. |
| Telegram state | Removed an unused Api clone layer, its nested Arc and the derived file-base field. | The existing Core owns shared state; downloads use the same origin and original token. |

Git history separates performance mechanisms from product contracts. `f7def47` introduced the optional native hot paths as acceleration; this pass accepts their measured absolute cost to delete a duplicate implementation. `151cfd4` introduced the Gateway/Host Rust migration and destination-probe machinery; the removed probe sharing is an optimization, not authorization evidence. Fresh account/channel checks still run.

The source queue, original requester/route binding, generation fences, uncertain-effect receipts and voice consent remain because SDKs do not atomically commit messenger admission, OMP execution and external delivery as one transaction. Removing these would change recovery or audience semantics. There is no replacement abstraction added around those mechanisms.

The npm file list now includes Host executables and notices explicitly, preventing an old ignored shared library from being packed by an incremental checkout. CI/release checks continue to verify the two native executables. Historical experiment scripts can still inspect an explicitly selected old checkout; production no longer loads HEAD-core FFI.

## Accepted resource and latency tradeoffs

The [routing measurement record](debloat-2026-12-14/routing-cost.json) contains one current absolute-cost sample and the historical native reference. All ten DM/mount result digests match the historical runs.

| Operation | Current sample | Historical native median |
| --- | ---: | ---: |
| DM write / admission, 64 boundaries | 0.0094 / 0.0082 ms | 0.0037 / 0.0029 ms |
| DM write / admission, 1,024 boundaries | 0.1990 / 0.1841 ms | 0.0261 / 0.0228 ms |
| DM write / admission, 8,192 boundaries | 1.5527 / 1.3310 ms | 0.1779 / 0.2062 ms |
| Mount filtering, 512 mounts and 64 queries | 1.5469 ms | 0.4105 ms |

These numbers are not a contemporaneous paired benchmark, statistical non-regression finding or live Discord latency result. The native accelerator was faster on the larger synthetic DM cases. The decision accepts roughly millisecond-scale absolute work in those cases in exchange for deleting the separate native path and packaging requirements.

Removing in-flight destination sharing can issue more concurrent read-only Slack/Telegram lookups; successful and negative authorization results are not cached. Songbird owns its internal read-ahead in addition to the application duplex bound. The change does not claim an exact end-to-end 20-second audio allocation or lower memory consumption.

## Verification

The final `bash scripts/test-omp.sh --latest` gate exited **0**. It selected and verified stock OMP 19.6.0 and Superkit 0.7.0, built the two native executables, and passed TypeScript checking. Rust: **403 passed, 0 failed, 7 ignored** (Host 37; Gateway 366). Bun: **2,903 passed, 0 failed, 10 skipped, 49,581 assertions** across 100 files in 564.00 seconds. The source and dependency hashes matched before and after the gate. See the [original commands](https://github.com/dbc-hbin/omp-superagent/blob/d4b6842bca6a43f6cc4ecb8129b91ab57465705f/docs/debloat-2026-12-14/minimal-verification.json) for literal environment names. Results, normalized commands and log hashes are in [minimal-verification.json](debloat-2026-12-14/minimal-verification.json).

Completed focused checks on the affected boundaries:

| Check | Result |
| --- | --- |
| Existing timeline, mount boundary, Store and release-stage consumers | 264 passed, 0 failed, 1,854 assertions |
| Runtime memory lifecycle | 4 passed, 0 failed, 32 assertions |
| Actual OMP SDK memory consumer | 1 passed, 0 failed, 23 assertions |
| Actual SSH memory/cold reopen on final independent lifecycle | 1 passed, 0 failed, 53 assertions |
| Discord voice consumers | 47 passed, 0 failed |
| Slack/Telegram native SDK behavior and recovery slice | 15 passed, 0 failed |
| Slack operator/command registration consumer | 20 passed, 0 failed, 1,658 assertions |

The SDK memory test uses the real AgentSession, extension runner, SessionManager, native store worker and recall API. It covers source filtering, source provenance, unchanged preexisting same-content memory, repeated delivery, destination forget, lost receipt acknowledgement and Store closure during a write. The SSH consumer checks real retain/learn plus Eval-contained learn, no import during active work, three notes/three receipts, and the same worker bank after cold reopen across a Git revision. The runtime tests cover a second answer and stop during a pending write, idle recovery, a transient read failure without prompt replay, and changed-epoch snapshot rejection.

The final local npm pack contained no retired HEAD-core artifacts. Both darwin-arm64 executables had executable mode and matched their current staged bytes; the memory module also matched its current source. This is a package-content check, not a publication. The separate SSH memory run covers one scenario skipped by the default gate; the other skipped scopes remain unrun. Some deterministic native fixtures use a fixture Superkit package, while the SSH memory proof uses real 0.7.0.

OMP 19.6.0 and Superkit 0.7.0 are the verified stable pair. Superkit revision is `6d50692dccf662c62f3fdfb14d3719140692a1b5`, archive SHA-256 `e1131014eaf587b5544d3ad7355d36e0a69109771ce946a8626fe0a24b32ff3f`.

## Counting and limits

| Scope | Original baseline | Before this pass | Current |
| --- | ---: | ---: | ---: |
| Authored source, including tests | 189,384 | 170,003 | 169,264 |
| `test/` directory | 78,228 | 64,792 | 65,098 |
| Outside `test/`, including inline Rust tests | 111,156 | 105,211 | 104,166 |
| Authored source files | 607 | 579 | 575 |

The outside-test total decreases by 1,045 lines while the test directory grows by 306 lines for the restored behavior. Dependencies, lockfiles, documents and generated binaries are excluded. The source hash uses the explicitly documented sorted path/file-hash algorithm in the count record; its encoding differs from older reports, while the extension set and physical line totals are unchanged.

No live messenger login, provider inference, external message, deployment, push or restart of the user's running service is part of this pass. Offline and loopback results establish the checkout's tested behavior, not the latency or availability of a deployed bot.
