# Native recovery and SDK authority debloat

Date: 2026-12-13 (KST). Worktree: `omp-superagent-debloat`; branch: `debloat/moonshot-20261213`.

This pass starts at `73c967ee2873990850d0fb8f061854bca46abf4e`. The original 50% reduction baseline remains `9b831e82b1d773530657f7dc40eecb1fc2b2e719`. See the [previous SDK history audit](debloat-sdk-history-2026-12-13.md) for changes already present at the start of this pass.

## User-visible acceptance

The priority is reliable messenger answers, recovery of existing work, and model changes during a conversation. Private receipt formats and compatibility with retired Superkit commands are implementation choices, not product requirements.

Keep the original request's route and authorization, one native writer for a session, and no replay of an uncertain external effect. Accept native state as the authority where it satisfies the requested operation. Validate changed paths through real installed OMP with local test providers; these checks do not claim a live Discord account or external model-provider test.

## Upstream selection

The final combined gate refreshed the official stable release selection and uses [OMP v19.6.0](https://github.com/can1357/oh-my-pi/releases/tag/v19.6.0) with [Superkit v0.7.0](https://github.com/dbc-hbin/omp-superkit/releases/tag/v0.7.0). Earlier targeted checks and the first full gate selected Superkit v0.6.3.

All six declared OMP SDK dependencies match 19.6.0. Final Superkit selection at `2026-12-13T12:29:49.769Z` is commit `6d50692dccf662c62f3fdfb14d3719140692a1b5`; its published ZIP SHA-256 is `e1131014eaf587b5544d3ad7355d36e0a69109771ce946a8626fe0a24b32ff3f`. The earlier v0.6.3 selection was commit `a973ea21c7f1372714151b2a7cfaecd5fe993cc0`, ZIP SHA-256 `e1e46d202889871750f5bfbe6c90993240a70bcb0e8fecf25d4adb7e49d0f5b6`.

The [v0.6.3 to v0.7.0 delta](https://github.com/dbc-hbin/omp-superkit/compare/v0.6.3...v0.7.0) adds native MCP discovery and request-local catalog projection. Workflow registration, skills, goals and persistent state did not change. The selected package's Super workflow blob matches both releases (`8567432bf8d13488b9dc9a71fdc9cf276dcd6076`). No new compatibility adapter is required. Connected-MCP discovery itself was not separately exercised by this audit.

A fresh private immutable installation was prepared with the revised installer. It preserves the published manifest bytes and relies on SDK package skill discovery. It does not use the separate developer Superkit checkout, which contains unrelated changes.

## Implemented responsibility transfers

| Area | Previous responsibility | Current responsibility |
| --- | --- | --- |
| Local no-agent completion | Rust fabricated a `prompt_result`, recorded it through the extension, and waited on another acknowledgement | Forward OMP's actual `agentInvoked: false` response; retain actual native completion events |
| Lost Superstack on/off response | Required a synthesized completion receipt before considering branch state | The exact authorized, stable native branch can satisfy the idempotent requested state without replay |
| Ordinary lane model fallback and resume | Reconstructed fallback ancestry, journal cursors and a separate permission receipt | Trust the owning OMP session's available current model; show native readback in the model menu |
| Initial explicit model choice | Mixed initial choice checks with fallback exceptions | Keep a small durable unconfirmed choice until exact native readback or a committed explicit change |
| Process service inventory | Separate OMP 18 broker and OMP 19 daemon implementations | Current SDK daemon inventory only |
| Installed CLI metadata | Executable, shebang, environment and file-identity cache | Fresh bounded CLI capability inspection |
| Superkit activation | Legacy aliases, retired Loop, older command descriptions and skill layouts | Current command names with managed-module attestation and native skill discovery |
| Installer metadata publication | Private temporary-file and rename routine | SDK `writeFileAtomically` |
| Current SDK object surfaces | Old mounted-tool and copied-entry API fallbacks | Current public SDK methods |

### Completion and reconnect behavior

The owner no longer maintains `prompt_receipts`, `NoAgentPrompt`, or `prompt_acknowledged()`. A response that OMP completes locally does not become an invented model completion.

If an extension handles an input locally and OMP returns only `agentInvoked: false`, without a genuine SDK `prompt_result`, there is no durable completion receipt to recover. A lost response remains uncertain and is not replayed. An exact operation-specific native postcondition, such as the requested Superstack branch setting, can resolve that narrower case.

Genuine SDK `prompt_result` frames still pass through the existing durable observation path. They are consumed by HEAD recovery, restart continuations, topic-history completion and exit verification. Removing that path in isolation would remove real recovery evidence; this pass does not do that.

Superagent also retains its custom `rpc_agent_start` observations and run ordinals. Exit verification requires every expected terminal observation and every owned start ordinal in the verified journal, with matching instance identity and no duplicate starts, before reporting flushed persistence. These obligations are not yet delegated entirely to OMP.

Superstack enable/off is a useful narrower simplification. Under the existing exact session/generation/source checks and stable full-idle observation, the native branch's matching setting satisfies the request. The reply states the observed setting. It does not claim that an unobserved dispatch happened. An opposite or unknown setting does not authorize replay; contrary completion needs actual native evidence.

Native tests cover a disconnected client reattaching to the same process and session, retained approval state, an approval answer executed once, and persistence of genuine native completions.

### Model changes and recovery

An already-owned ordinary lane follows the available model reported by its native session. A native retry fallback, cooldown or resumed selection no longer needs a custom fallback-chain exception to pass Superagent's drift checks.

The saved last explicit choice remains information about user intent. Explicit model changes retain source authority and native default-persistence verification. Preset snapshots, static PR review restrictions, requested initial model validation and effort settings remain enforced. A small unconfirmed selection survives controller recovery until exact readback; it is not a second fallback engine.

For an attached lane, the model menu uses verified native readback. For an unloaded lane, it shows the last recorded explicit selection rather than a fresh native reading. A native model event invalidates the attached lane's cached display; a state response that crossed the event must not restore a stale checkmark. Informational model notices remain bound to the lane's original authorized route and do not grant dispatch permission.

### Retired Superkit surfaces

Current workflow choices are `super`, `super-plan`, `super-run`, `super-graph`, `super-research`, and `jevify`. Superstack remains its separate branch-local surface. Native magic keywords still used by current Superkit remain.

The following upstream history determines the removals:

| Upstream change | Meaning |
| --- | --- |
| [7078efa](https://github.com/dbc-hbin/omp-superkit/commit/7078efa1488ae7013665425a002cfffbbe8b312a) | Retired ULW aliases |
| [362f314](https://github.com/dbc-hbin/omp-superkit/commit/362f31427a1a1c72eda8168473cb1d753ae9e5a1) | Removed legacy OMO workflows |
| [e4594fe](https://github.com/dbc-hbin/omp-superkit/commit/e4594fe9294b8597f69f8810fc31e08027b49f63) | Removed Super Loop; retained native Plan/Run ownership and standalone Research checkpoints |

There is no Loop-to-Research remapping. A pending stored retired activation is cancelled through the existing transaction and produces a user-facing notice. Already submitted work retains its original native ticket and existing completion recovery. Historical JSON and completed records are not rewritten.

The installer accepts only the `omp-superkit` package ID. A configured retired `omp-ulw` copy is still recognized for exclusion, so removing compatibility cannot accidentally load the retired plugin. Persisted ownership markers and immutable directories retain their existing names; they are storage identities, not active workflow aliases.

The old source-URL equivalence is removed. Automatic updates require the same recorded repository. Existing immutable files are not modified or pruned, including files still referenced by running hosts.

## What Git history establishes

| Commit | Original reason | Decision in this pass |
| --- | --- | --- |
| [151cfd4](https://github.com/dbc-hbin/omp-superagent/commit/151cfd4f6f1cfca9aa961a2136e05e17ce116569) | Rust resident owner and Gateway reduced dependencies and retained native ownership; synthetic no-agent bookkeeping arrived in this port | Keep actual ownership and genuine completions; remove fabricated local completion and its acknowledgement |
| [9b7fb55](https://github.com/dbc-hbin/omp-superagent/commit/9b7fb55361dfae183cc7d89e052ec98cb2cf8f67) | Supported both OMP 18 broker and OMP 19 daemon | Delete the retired backend and selector plumbing |
| [1e304dd](https://github.com/dbc-hbin/omp-superagent/commit/1e304ddd3062331005ded6fc10b778f036ec3a86) | Reduced repeated CLI inspection spawns through executable/environment caching | Accept fresh metadata probes to remove cache invalidation complexity; retain the combined discovery/preparation helper |
| [4819ab1](https://github.com/dbc-hbin/omp-superagent/commit/4819ab1cf761f56a0c5b840cee89afbc5314dd7b) | Fixed a real outage: strict drift policing blocked native fallback and subsequent resume | Remove the drift-policing premise for owned ordinary sessions; preserve explicit selection and preset policy |
| [cd84d6b](https://github.com/dbc-hbin/omp-superagent/commit/cd84d6b2464e52b986ffa1b91e0cbf1a0d55fd82) | Moved ordinary model availability to the executing Host | Complete that responsibility transfer for current model selection |
| [211ba71](https://github.com/dbc-hbin/omp-superagent/commit/211ba71ecdd4bfcf19c894b59f1977f3f0ab455c) | Supported a renamed package and preserved old immutable releases | Retire active legacy package acceptance while retaining exclusion of obsolete configured copies |
| [589e5ff](https://github.com/dbc-hbin/omp-superagent/commit/589e5ff825e7a13f7dd99f8d631d60b1a017592f) | Added verified official release ZIPs, provenance and atomic activation | Keep integrity and activation behavior; delegate the atomic file writer and skill discovery |

The large structures therefore have different origins. Several protect actual messenger ownership or recover interrupted work. The broker layer is obsolete compatibility; the CLI cache is an optional accelerator. The fallback ledger once solved a real bug, but trusting native model ownership removes the condition that required that ledger.

## ACP feasibility: verified experiment, not a production claim

A private probe used public `createAgentSession`, `createAcpConnection`, `ClientSideConnection` and `ndJsonStream` over a Unix socket. One persistent SDK connection outlived individual socket clients. Connection-epoch request IDs separated old responses from a new client's reused IDs.

The observed result was:

- A client disconnected during a held prompt; its local request rejected.
- The same SDK session completed that prompt exactly once while detached.
- A new client loaded the same native session and received native history.
- The public SDK model configuration changed the model to a second fixture model.
- A second distinct prompt executed; total fixture model calls were two.

All outbound fetches were blocked. One SDK package-metadata lookup was attempted and rejected. No external model provider or other outbound fetch succeeded.

This proves same-process detach/reconnect, native history replay and native model changes. It does not establish process-crash recovery, approval handoff over ACP, worker placement, autonomous goals or production extension integration.

### Next substantial deletion boundary

The next useful candidate is one coordinated migration of recovery consumers to native history and settlement. A durable mapping can retain the original source-bound request ID, exact session, pre-dispatch cursor and native user-entry identity or exact prompt digest. Ambiguous or nonterminal effects must remain uncertain.

These consumers must migrate together before deleting the custom native-result observations:

1. HEAD recovery evidence and isolated recovery decisions.
2. Restart checkpoints and later native continuation outcomes.
3. Topic-history completion gates.
4. Native exit persistence verification.
5. Worker lifecycle exit and recovery proof.

A full ACP host also changes `RuntimeHost`'s early admission, raw events, state, goal and UI contracts. Keeping all of those behind a new ACP compatibility layer would add another implementation. No unused ACP bridge or second prompt tracker was added.

The public `RpcPromptResults` class cannot adopt the live tickets, callbacks, queue identities or extension-message tracker privately owned by stock `runRpcMode`. Extension input events do not carry the RPC request ID. This is a concrete API boundary, not a requirement to preserve the existing private receipt format.

## Verification findings that affected the implementation

An eager SDK atomic-file import loaded native dotenv before profile selection. Three existing real launch/profile tests caught it. Loading that SDK helper only during installer writes fixes the ordering; all three failure cases then pass.

Cross-review identified a crash gap between generation advancement and an unconfirmed model marker, and a stale menu readback race. The model implementation keeps the unconfirmed choice independently of that transient generation boundary and invalidates readback across native events.

A proposed SDK writer replacement for restricted group files was withdrawn. Its target-derived temporary filename can exceed the existing accepted basename limit, and its explicit chmod changes the previous umask behavior. The current small synchronous writer preserves those supported semantics. Installer metadata has short fixed names and private modes, so its SDK writer replacement remains appropriate.

The first retirement attempt moved submitted old workflow records to uncertainty too early and lost native completion recovery. The final implementation cancels pending requests only. Submitted native work still completes through the existing owner.

## Final verification and size

The final frozen source passed `bash scripts/test-omp.sh --installed` with exit code **0**, using installed OMP **19.6.0**, six matching SDK dependencies, and freshly selected Superkit **v0.7.0**. The [verification record](debloat-2026-12-13/native-recovery-verification.json) records the selected release, complete summaries, skipped cases, log digest and prototype limits.

| Check | Final result |
| --- | --- |
| Native build and TypeScript | Passed; `tsc --noEmit` |
| Rust head-core | 5 passed, 0 failed |
| Rust host-owner | 39 passed, 0 failed |
| Rust gateway | 374 passed, 0 failed, 7 ignored |
| Bun suite | 3,010 passed, 0 failed, 10 skipped; 3,020 tests across 100 files; 50,473 assertions |
| Source and whitespace | Tested source digest unchanged; `git diff --check` passed |

The ten Bun skips are nine opt-in SSH cases and one unavailable native restricted-launch capability case. This gate covers installed stock OMP with local test providers, including actual replies, reconnect, approval and restart consumers. It does not claim a live Discord account or external model-provider run.

The first combined gate reported 3,007 Bun passes and four failures. The failures exposed old fixture APIs, the deleted cache's spawn-count expectation, the retired broker flag, and a historical workflow-decoder expectation. Those four cases were corrected or, for the cache-only oracle, removed. The final complete gate above was then run on the frozen result.

The [source counts](debloat-2026-12-13/native-recovery-source-counts.json) compare identical tracked source suffixes against both baselines. Moves, Markdown reports, generated artifacts and dependencies do not count as removed implementation.

| Source measurement | Original baseline | Start of this pass | Final |
| --- | ---: | ---: | ---: |
| Authored source files | 607 | 590 | 589 |
| Source lines, including tests | 189,384 | 178,259 | 177,739 |
| Runtime paths, including inline Rust tests | 109,352 | 109,823 | 109,337 |
| Separate test paths | 78,228 | 66,965 | 66,931 |

This pass removes **520 net source lines**: 486 from runtime paths and 34 from separate test paths. The cumulative reduction is **11,645 lines (6.15%)**. Charging the previous pass's 149 lines of executable contract data back to the total gives a conservative cumulative reduction of **6.07%**. The tested source digest is `da199e152f971dcf847b31d87458e5531476077c98dd4852d7afbca9a9bf66c9`.

The original 50% target remains **94,692 lines**, requiring another **83,047 lines** of measured reduction. The original checkout remains clean at `9b831e82b1d773530657f7dc40eecb1fc2b2e719`. Changes remain on the local debloat branch; no release was deployed or published.
