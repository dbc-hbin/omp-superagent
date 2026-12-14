# Performance recovery with one resident SDK path — 2026-12-14

## Result

Implementation commit: `065e95b81f50834413268fd3e17cb36d315693b9`.

The matched OMP 19.6.0 comparison reduced local reply p50 from **185.955 ms to 15.252 ms** and Host state p50 from **34.697 ms to 1.107 ms**. All five paired rounds improved. The candidate also beat the original shipped implementation in this controlled workload, although that reference uses OMP 19.4.1 and therefore is not a patch-only causal comparison.

The change removes 88 production lines and keeps one SDK implementation path. No result cache, native inventory alternative, new runtime dependency, test file, or CI job was added.

These timings measure **real Rust Gateway admission → stock OMP with a deterministic offline model → a flushed offline-adapter receipt**. They do not measure production model inference or live Discord, Slack, or Telegram network latency. A common minimal managed-extension fixture was used for all timing arms. The complete functional gate separately used the actual latest Superkit 0.7.0 release.

## Implementation

| Area | Change | Responsibility retained locally |
| --- | --- | --- |
| Native service inventory | Read inside resident OMP through the public shared `daemonClient()`; delete the per-observation Bun helper, private inventory command, queue, semaphore, waiters, and serialization | Fresh ownership observation, ten-second deadline, and application settlement decisions |
| Compiled SDK loading | Existing launch preparation resolves the public daemon module/default directory; both launchers bind them; stock `loadLegacyPiModule(..., { reload: false })` loads the module | Passing verified launch metadata; no custom resolver or fallback loader |
| Recovery effects | Replace a materialized effect list plus six boolean reductions with `Store.headRecoveryEffectsSettled()` | Existing source/output/thread/approval relevance and uncertain-effect policy |
| Shared SDK HTTP body handling | Use native `AbortSignal.any`, one bounded stream, and native `Response.arrayBuffer()` | Existing 16 MiB limit and fully-read-before-return contract |
| SDK bridge replies | Transfer the owned JSON value/error with `Value::take()` | Correlation, error classification, timeouts, and no replay |

Each service observation still performs a fresh SDK list request. The SDK owns connection reuse, startup, upgrades, and reconnection; inventory results are not cached. Failure stays unconfirmed ownership and cannot report a false idle state.

Full SDK `UnitSnapshot` values stay in process. The drain barrier compares the original lifecycle fields, so SDK output counters and lease metadata do not introduce false changes. Public Host state and persisted service-generation evidence retain their existing narrow shape.

The short-lived `host-sdk-helper.ts` file still handles launch preparation and other non-inventory operations. Only its inventory operation and the corresponding owner/protocol machinery were removed.

The body helper keeps the same path for every HTTP status. This matters because the installed Slack SDK handles 429 from its headers without consuming the body. Every body is still bounded before the response reaches either SDK; an oversized or interrupted mutation response cannot become retry permission. Bodyless responses remain bodyless.

Relevant implementation files:

- [Resident SDK inventory](../src/omp/host-services.ts)
- [Native ownership and settlement](../src/host-extension.ts)
- [Recovery query](../src/storage/store.ts)
- [Shared SDK HTTP helper](../src/gateway/sdk-worker.ts)
- [Owned JSON transfer](../gateway/src/sdk.rs)
- [Execution contract](design/execution.md)

## Comparison conditions

| Arm | Source | OMP CLI and SDK |
| --- | --- | --- |
| Original shipped reference | `9b831e82b1d773530657f7dc40eecb1fc2b2e719` | 19.4.1 |
| Before this performance pass | `e86aff605954b015ef206fb3bba845c5502b0593` | 19.6.0 |
| Candidate | Runtime source identical to `065e95b81f50834413268fd3e17cb36d315693b9` | 19.6.0 |

Machine: Apple M5 Pro, 18 logical CPUs, 64 GiB, macOS 27.2.1. Bun 1.4.4; Rust/Cargo 1.100.1.

All arms used release-mode Gateway examples, the same request bodies, the same common managed fixture, separate private profiles, and identical completion checks. Each arm had five process runs, in alternating orders. No concurrent tests, builds, or other benchmarks were run during primary sampling.

Each run completed two reply warmups and ten measured replies, then two state warmups and twenty measured state requests. The state batch used the same verified native connection and session. Resource checkpoints were outside timed request windows.

Reply timestamps were taken in the Gateway process immediately after durable input admission and after the adapter's accepted receipt had been written and flushed. The fixture's 25 ms inbox/verification polling was excluded from the measured delta. Validation still required the input to be done, the output to be sent, the exact persisted remote ID and original reply route, accepted Gateway ingress, one output per input, and the native transcript.

### Verified workload totals

- 15 process runs: five per arm.
- 150 measured replies; 180 verified replies including warmups.
- 300 measured Host state requests.
- Same request hash and harness hash in every run.
- Exact-route, exactly-once, transcript, and cleanup checks passed in every run.
- Zero native provider network attempts.
- Every successful run proved its exact owned processes exited and removed its private profile.

## Local response and state latency

Values are the median of five per-run statistics, with the run-level minimum–maximum in brackets. Units are milliseconds.

| Metric | Original 19.4.1 | Before 19.6.0 | Candidate 19.6.0 |
| --- | ---: | ---: | ---: |
| Reply p50 | 20.145 [18.962–21.362] | 185.955 [181.528–188.553] | **15.252 [14.866–17.580]** |
| Reply p95 | 23.693 [21.570–25.384] | 194.509 [188.945–197.546] | **20.138 [17.415–21.919]** |
| Mean reply | 19.668 [19.447–21.644] | 187.569 [182.249–189.464] | **15.783 [15.578–17.800]** |
| State p50 | 1.719 [1.474–1.888] | 34.697 [33.784–36.255] | **1.107 [1.068–1.147]** |
| State p95 | 2.117 [1.669–2.834] | 36.398 [34.733–38.137] | **1.452 [1.334–1.604]** |
| Fixture ready | 2872.927 [2667.245–3885.126] | 2354.839 [2243.667–2458.632] | 2324.586 [2216.290–2417.112] |

Median same-round before/candidate ratios were **12.194×** for reply p50 and **30.863×** for state p50. Both improved in all five rounds. Original/candidate reply p50 ratios were 1.079–1.401×, median 1.336×.

Ready-time ranges overlap substantially in the matched comparison; no material startup acceleration is claimed. With ten measured replies per run, each reported reply p95 is that run's maximum. It is not a production tail-latency estimate.

## Observed resources

The four measured roles were Gateway, native HEAD, native owner, and the private SDK daemon. Their PIDs remained present and unchanged across each run's checkpoints. The harness and launcher were excluded.

| Metric: median [range] | Original | Before | Candidate |
| --- | ---: | ---: | ---: |
| Known-process CPU over ten-reply interval | 400 [380–410] ms | 450 [430–460] ms | **350 [330–370] ms** |
| Known-process CPU over state-batch interval | 50 [40–70] ms | 80 [60–90] ms | **40 [30–40] ms** |
| Summed RSS after ten replies | 732.42 [685.94–758.20] MiB | 721.59 [707.86–730.52] MiB | **666.11 [660.70–685.80] MiB** |

CPU is derived from macOS `ps -S` cumulative TIME, including exited-child time attributed by that command, at 10 ms reporting resolution. It is known-process accounting, not total machine CPU; unobserved or detached processes are not assumed included.

The state CPU interval includes connection opening, settling polls, two warmups, and checkpoint work in addition to twenty measured requests. RSS is an endpoint sum, not peak memory or physically unique memory; shared pages can appear in more than one process.

The matched observation shows approximately **22% lower known-process reply-interval CPU** and **7.7% lower post-reply summed RSS**. These are controlled-workload observations, not universal resource guarantees.

## Recovery-history component

A separate corpus populated 50,000 completed historical outputs and 50,000 completed Gateway effects. Each of five runs per arm completed 25 observations without modifying the completed original input, sent answer, counts, or database data version.

All 36 parity cases matched across the three versions, including terminal/nonterminal/unknown states, active and retired handoffs, decoded NUL/malformed-UTF-8 identities, cross-output references, thread identity, and HEAD approval scope.

Values below are median [range] across five per-run averages.

| Per observation | Original | Before | Candidate |
| --- | ---: | ---: | ---: |
| Wall time | 35.154 [34.908–36.701] ms | 38.465 [38.186–39.158] ms | **12.443 [12.160–12.912] ms** |
| User + system CPU | 37.880 [37.770–39.646] ms | 40.916 [40.580–41.910] ms | **12.482 [12.223–12.982] ms** |

The matched median paired speed ratio was 3.091×; all five pairs improved. There were 375 measured checks in total. No new index or cache was added. This is a large-history recovery component workload, separate from the ordinary reply timing above.

## HTTP-helper component

Ten process runs—five per version—fully consumed and validated deterministic loopback JSON bodies. There were 200 measured requests and 240 including warmups; server request counts matched. Timed memory sampling was disabled.

| Body payload | Before wall/request | Candidate wall/request | Interpretation |
| --- | ---: | ---: | --- |
| 1 MiB | 0.5518 ms | 0.5505 ms | No consistent improvement; candidate faster in two of five paired rounds |
| 8 MiB | 3.6155 ms | 3.5519 ms | Small directional change; paired median ratio 1.0222× |

This component includes loopback HTTP, JSON parsing, and full-content validation. It does not exercise the real messenger SDK clients or Rust `Value::take()`. Endpoint RSS varied with GC, so no peak-memory reduction is claimed. The helper change is retained for simpler ownership and fewer manual allocations/listeners, not a material messenger-latency claim.

## Functional verification

The existing gate ran with the latest stable releases checked at execution time:

- [OMP 19.6.0](https://github.com/can1357/oh-my-pi/releases/tag/v19.6.0): CLI asset checksum verified; matching SDK dependencies.
- [Superkit 0.7.0](https://github.com/dbc-hbin/omp-superkit/releases/tag/v0.7.0), revision `6d50692dccf662c62f3fdfb14d3719140692a1b5`.
- TypeScript check passed.
- 22 owner tests, 134 Gateway tests, and 57 Bun tests passed.
- Bun suite: 17 files, 2,301 assertions, zero failures.

The single existing native ownership smoke now verifies a real named bash service, busy→settled observation, exact daemon identity, unavailable/timeout behavior when that daemon is paused, fresh state after it resumes, approval reconnect, and graceful persisted shutdown.

Existing Slack/Telegram consumers also verify that oversized 429 responses remain uncertain and cannot authorize mutation replay; bodyless responses retain the same uncertainty contract. Model changes, native reconnection, Gateway restart, and minimal SSH memory synchronization passed the existing integration gate.

Early validation found a compiled-extension module-resolution mismatch. Resolving the public export during launch preparation and loading it through OMP's own loader fixed it. Failed setup/cleanup smoke runs were excluded from all performance summaries.

Private benchmark cleanup uses the SDK's public resume-lease grace constant plus five seconds. The source SDK can upgrade a stock daemon in place, and its 15-second resumed-lease timer can keep an acknowledged-shutdown process alive briefly. Cleanup waits for actual exit without sending a termination signal. This teardown wait is outside all reported reply/state timings.

## Code and deployment scope

Implementation accounting, before this report/evidence archive:

| Scope | Changed files | Added | Removed | Net |
| --- | ---: | ---: | ---: | ---: |
| Production | 14 | 105 | 193 | **−88** |
| Existing tests | 5 | 96 | 13 | +83 |
| Existing design documentation | 1 | 12 | 9 | +3 |
| Total | 20 | 213 | 215 | −2 |

No test file, CI matrix, dependency, standalone accelerator, or result cache was introduced. Manual measurement scripts are preserved in the evidence archive and are not registered in CI.

All 388 tracked files under `src`, `host-owner/src`, and `gateway/src` are byte-identical between the measured candidate and the implementation commit: 4,257,212 bytes. The fingerprint includes Rust test modules within those directories.

Runtime-source SHA-256:

```text
16d60dd81c99176ab46aea22e996ded39150ba889cbb7d63546c4564a4d537ef
```

Fingerprint algorithm: sort relative paths, concatenate each UTF-8 path, NUL, unsigned eight-byte big-endian content length, and raw bytes; hash with SHA-256.

The original `/Users/hanbinnoh/Documents/omp-superagent` checkout remains clean at `9b831e82`. Work is in `omp-superagent-debloat` on `debloat/moonshot-20261213`. The running installation was not replaced and no live messages, deployments, or pushes were performed.

## Live-latency limit and evidence

A read-only scan of the existing original installation found only one eligible ordinary direct Discord reply in the seven-day window: original-publication→reply-publication 13.666 seconds, local Gateway admission→publication 13.487 seconds. There were no eligible samples in the last 24 hours. This single historical observation cannot establish a production p50/p95 or a before/after effect, and publication clocks include model/tool/queue work and potential platform skew.

[Evidence archive](performance-2026-12-14-evidence.zip) contains the raw process runs, summaries, exact commands/settings, CLI/source fingerprints, manual harnesses, disposable instrumentation patch, and verified gate logs. The local response measurements substantiate application-overhead recovery with simpler code. Production model/network latency remains outside this measurement.
