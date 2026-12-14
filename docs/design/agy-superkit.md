# AGY Superkit extraction design

Status: **historical extraction proposal; superseded by the native plugin implementation**.
Evidence date: 2026-12-14 (Asia/Seoul).

The implementation is now in `/Users/hanbinnoh/Documents/agy-superkit`.
The operator's subsequent correction excludes the Moonshot agent completely:
Moonshot coordinates a managed OMP lane, with no standalone AGY fallback.
The plugin ships the 55 adapted skills plus native code-mode, stable rules and
portable script support. Native rules/goals cover the required hook behavior;
no redundant hook runner is installed. Superagent now admits eight original-owner
written commands only when the current native session advertises them, preserving
argument bytes and source context separately. This proposal's migration table
and unimplemented-command description below record the earlier design baseline.

Build `agy-superkit` as a native AGY plugin carrying Superkit's general skills,
references, verification scripts and bounded agent instructions. Use native AGY
execution, discovery, goals and delegation wherever their contracts are
established. Exclude model-specific prompts and their supporting behavior.
The port must not introduce another provider adapter, evaluator, agent registry,
goal scheduler or execution journal.

This design extends the ownership boundaries in [AGY engines](agy-engines.md),
[execution](execution.md) and [messaging](messaging.md). It describes a future
implementation, not a claim that installing a plugin already provides Discord
command support or complete OMP behavior equivalence.

## Evidence and compatibility boundary

| Evidence | Observed baseline |
| --- | --- |
| Superkit checkout | `/Users/hanbinnoh/Documents/omp-superkit`; clean `main`; one worktree |
| Source pin | `4d45a1a3323546301fd552462b01ca7379f3366c`, package version `0.7.1` |
| Source origin | [dbc-hbin/omp-superkit](https://github.com/dbc-hbin/omp-superkit/tree/4d45a1a3323546301fd552462b01ca7379f3366c) |
| Installed AGY | `/Users/hanbinnoh/.local/bin/agy`, version `1.5.30`, macOS arm64 |
| Superagent transport | Existing `agy acp --process-per-session` owner in `src/engines/agy.ts` |
| Existing protocol clients | ACP SDK `2.15.0`; MCP SDK `1.32.2` |
| Investigation | Source, Git history, installed CLI metadata/help and official documentation; no provider-backed plugin execution |

The Superkit checkout and commit were inspected locally. Its root and inspected
Documents/home ancestors contained no `AGENTS.md`. Local evidence establishes
this source pin, not the current state of a remote branch. Future implementation
must verify its selected AGY release and native plugin contract again.

AGY's [CLI/ACP integration](https://antigravity.google/docs/ide/extensions/acp/)
and [native plugin format](https://antigravity.google/docs/build-plugins/) are the
target. The separate [Python SDK](https://antigravity.google/docs/sdk/lifecycle/)
is not an extension API for the existing ACP subprocess. Do not move engine
ownership into that SDK merely to obtain a hook missing from CLI/ACP.

## Ownership decisions

| Responsibility | Owner after extraction | Plugin responsibility |
| --- | --- | --- |
| Native session, transcript, model and effort | AGY | No model profiles, forced model selection or shadow transcript |
| Tool execution, permissions and approval | AGY; coordinator also enforces its own tool authority | Capability-correct instructions only |
| Skill discovery and explicit invocation | AGY plugin loader | Skill files and their relative references |
| Subagents, workflow execution and result delivery | AGY | Bounded task instructions and acceptance criteria |
| Goal lifetime and continuation | Native AGY goal controls | General completion discipline; no competing wake loop |
| Superstack procedure selection | General skill/rule policy within the native conversation | Select the smallest applicable procedure |
| Research claims and evidence | Research artifacts in the authorized workspace | Retain the artifact schema and validators |
| Graph definitions and verified handoffs | Graph artifacts in the authorized workspace | Record dependencies and evidence, not runtime ownership |
| Messenger identity, HEAD/lane admission and recovery receipts | Existing Superagent gateway/controller | No independent ingress or outbox |
| Mnemopi access in Superagent | Existing scoped memory adapter and MCP boundary | Use advertised access; do not start an OMP session |
| Package discovery/update | Native AGY plugin facilities and future installation integration | Pinned provenance; no additional startup update daemon |

Native AGY [goals](https://antigravity.google/docs/commands/goal/) and
[subagents](https://antigravity.google/docs/subagents/) are the intended owners
of continuing execution and child work. Whether every required control is
available through the selected ACP path remains an acceptance check. Native
completion is not, by itself, evidence that a requested deliverable is correct.

## Complete source inventory

The pinned [package manifest](https://github.com/dbc-hbin/omp-superkit/blob/4d45a1a3323546301fd552462b01ca7379f3366c/package.json)
loads one OMP extension, `index.ts`. The observed package contains:

| Component | Count | Treatment |
| --- | ---: | --- |
| Top-level `SKILL.md` entries | 55 | Retain general procedures; adapt host-specific references |
| Superstack-gated pstack workflows | 38 of the 55 | Retain procedure content; replace OMP catalog integration |
| Decision-principle references | 24 | References, not additional commands |
| General `prompts/super*.md` templates | 6 | Deduplicate against the matching native skill entry |
| Agent definitions | 1 | Translate Moonshot worker metadata |
| `src/` TypeScript modules | 26 | 15 workflow, nine request, update checker, OMP settings declarations |
| OMP event kinds used | 18 | Map behavior to native AGY capabilities, not an emulated event bus |
| Skills with top-level executable support directories | 6 | Retain useful scripts and declared dependencies |
| Files in `prompts/models/` | 24 | Exclude the entire subtree |
| Git-tracked files under `skills/` | 390 | Source inventory |
| Files in the materialized `skills/` checkout | 549 | Includes 159 generated reference files; not 159 extra skills |
| Existing test/support files | 50 | 24 unit files, 15 fixtures, 11 top-level drivers/helpers; do not copy the whole OMP matrix |

### All 55 skills

Every top-level skill currently declares `disable-model-invocation: true`.
AGY documents compatible explicit invocation and relative asset handling in its
[skill authoring contract](https://antigravity.google/docs/build-plugins/#agent-skills).
This preserves explicit-only metadata; it does not prove equivalence to OMP's
dynamic branch-scoped catalog.

The following groups account for all 55 entries. Retaining a procedure does not
mean copying an OMP tool name or URI without checking the native AGY equivalent.

| Group | Count | Exact names | Port decision |
| --- | ---: | --- | --- |
| General workflows | 6 | `super`, `superstack`, `super-plan`, `super-run`, `super-research`, `super-graph` | Adapt goal, planning, session and dispatch references; keep artifact contracts |
| Engineering and verification | 18 | `assess-change-impact`, `audit-agent-guidance`, `check-and-diagram-formal-models`, `compare-approaches`, `cross-review-code-changes`, `debugging`, `design-code-architecture`, `eval-integrity`, `hillclimb`, `moonshot`, `perf-issue`, `programming`, `refactor`, `remove-redundant-code-comments`, `review-work`, `test-first-bug-fix`, `trace-forensics`, `verify-pull-requests` | Retain methods and evidence requirements; use native tools/agents |
| Skill and guidance maintenance | 8 | `create-formal-verification-skill`, `create-personal-workflow-skill`, `create-verification-skill`, `maintain-formal-verification-skill`, `maintain-verification-skill`, `review-session-for-skill-improvements`, `skill-authoring`, `prevent-recurring-mistakes` | Retain workflows; adapt discovery and installation locations |
| Explanation and writing | 9 | `explain-design-rationale`, `explain-how-code-works`, `explain-last-reply-simply`, `improve-task-prompt`, `reframe-with-domain-terms`, `restate-user-intent`, `teach-system-concepts`, `technical-writing`, `unslop` | Primarily portable content; preserve literal-input handling |
| Coordination and session evidence | 7 | `arena`, `run-parallel-work-batch`, `solve-open-ended-tasks`, `log-work-decisions`, `recap-current-session`, `recap-session-video`, `reconstruct-prior-work` | Retain task/report contracts; bind archive, media and delegation capabilities explicitly |
| Specialist capabilities | 7 | `browser`, `frontend`, `data-scientist`, `reflect-on-mnemopi-memory`, `visual-qa`, `visualize`, `build-bot-webhook-ui` | Adapt browser, rendering, artifact and memory references; retain useful scripts |

The 38-entry gated set is derived from
`skills/superstack/references/pstack-catalog.md`. The remaining 17 entries are
the six general workflows plus `browser`, `data-scientist`, `debugging`,
`eval-integrity`, `frontend`, `moonshot`, `programming`,
`reflect-on-mnemopi-memory`, `review-work`, `visual-qa` and `visualize`.
The [pinned catalog](https://github.com/dbc-hbin/omp-superkit/blob/4d45a1a3323546301fd552462b01ca7379f3366c/skills/superstack/references/pstack-catalog.md)
is the source of this grouping.

### All 24 decision references

Retain these files under `skills/superstack/references/principles/`, with their
existing `.md` suffixes:

- `attack-the-premise`, `validate-system-boundaries`, `build-rerunnable-tools`, `enforce-recurring-rules`.
- `exhaust-the-design-space`, `experience-first`, `justify-measurements`, `fix-root-causes`.
- `design-core-structure-first`, `guard-the-context-window`, `prefer-smallest-complete-change`, `make-operations-idempotent`.
- `migrate-callers-then-delete-legacy-apis`, `minimize-reader-load`, `model-the-domain`, `use-reversible-defaults`.
- `converge-on-verified-target`, `verify-at-real-consumer`, `redesign-from-first-principles`, `separate-before-serializing-shared-state`.
- `sequence-verifiable-units`, `subtract-before-you-add`, `test-behavior-not-implementation`, `type-system-discipline`.

Load relevant references on demand. Do not inject the entire catalog or every
principle body into each invocation, and do not restore retired standalone
principle commands.

### Six general workflows, one entry each

The source templates are `prompts/super.md`, `superstack.md`,
`super-plan.md`, `super-run.md`, `super-research.md` and `super-graph.md`.
All have matching skill directories. Use those skill entries as the AGY command
source rather than maintaining two bodies. AGY's
[workflow-to-skill migration](https://antigravity.google/docs/migration/workflows-to-skills/)
also argues against targeting deprecated IDE Markdown workflows.

| Workflow | Required user-visible behavior | Native/adaptation boundary |
| --- | --- | --- |
| `super` | Continue the authorized goal and distinguish partial progress from completion | Native AGY goal; no second objective record |
| `superstack` | Select appropriate procedures for the actual request | Conversation-scoped policy target; branch/catalog parity remains unverified |
| `super-plan` | Produce a decision-complete plan and stop for a plan-only request | Native planning/approval when available; otherwise an honest planning deliverable, never a claimed mode transition |
| `super-run` | Execute the selected authorized plan and verify the result | Native progress/delegation; do not revive legacy Boulder/run ledgers |
| `super-research` | Preserve claims, sources, counter-evidence and final criteria | Existing research directory/schema/validators remain portable |
| `super-graph` | Track real dependencies, unsettled attempts and verified file handoffs | Native dispatch owns execution; graph files own the requested artifact |

### Executable support and dependencies

The source owner is each skill's own directory. These utilities are not a plugin
execution runtime.

| Skill | Observed support | Dependency boundary |
| --- | --- | --- |
| `data-scientist` | One `scripts/quick-query.py` | Python >=3.11; PEP 723 dependencies `duckdb`, `polars`, `pyarrow`, `typer`, `rich`; documented `uv` execution |
| `frontend` | 88 top-level support files, including 87 TS modules; five additional generated UI/UX Python scripts under references | Bun, including `Bun.WebView`; system WebKit on macOS or installed Chrome/Chromium elsewhere. Generated Python scripts use the standard library, local modules and bundled data |
| `programming` | 32 support files, including 20 code modules, templates and configuration | Task-specific Bun/TypeScript, Go, cargo/Rust or Python/uv. The TS checker uses the caller's `typescript/unstable/ast` and `typescript/unstable/async`; `hono` appears in a scaffold template, not as a mandatory plugin dependency |
| `super` | One 21-line `scripts/entry-guard.mjs` | Node fs/URL builtins; retain while the symlink-safe CLI consumers remain |
| `super-research` | 26 `.mjs` modules, including one test | Local modules and Node builtins for artifact, HTML/CSS, fidelity and report checks |
| `visual-qa` | One bundled `scripts/visual-qa.mjs` | Node builtins, bundled PNG decoding/diff/report logic; capture/render capability remains external |

Sources:
[data utility](https://github.com/dbc-hbin/omp-superkit/blob/4d45a1a3323546301fd552462b01ca7379f3366c/skills/data-scientist/scripts/quick-query.py),
[frontend renderer](https://github.com/dbc-hbin/omp-superkit/blob/4d45a1a3323546301fd552462b01ca7379f3366c/skills/frontend/scripts/detect/render/webview.ts),
[TypeScript checker](https://github.com/dbc-hbin/omp-superkit/blob/4d45a1a3323546301fd552462b01ca7379f3366c/skills/programming/scripts/typescript/check-no-excuse-rules.ts),
[Research scripts](https://github.com/dbc-hbin/omp-superkit/tree/4d45a1a3323546301fd552462b01ca7379f3366c/skills/super-research/scripts).

Preserve the selected generated frontend references and their notices.
`upstream/frontend-refs-manifest.mjs` selects material from open-design,
taste-skill, taste-skill-classics, imagegen-skills, ui-ux-pro-max and designpowers.
Four sources are Git submodules; two additional revisions are in
`upstream/frontend-refs.lock.json`. Runtime installation should not recursively
ship those complete repositories or fetch their latest branches.
[Materialization manifest](https://github.com/dbc-hbin/omp-superkit/blob/4d45a1a3323546301fd552462b01ca7379f3366c/upstream/frontend-refs-manifest.mjs)

## Exact model-specific exclusion boundary

Remove all 24 files under `prompts/models/`:

| Group | Exact filenames |
| --- | --- |
| Family profiles (14) | `claude-shared.js`, `deepseek-v4-1-flash.js`, `deepseek-v4.js`, `gemini.js`, `glm.js`, `gpt-5.6.js`, `gpt-6.2.ts`, `gpt-6.3.ts`, `gpt-6.js`, `grok-4.6.js`, `grok-4.7.js`, `kimi-k2-code.js`, `kimi-k3-1.js`, `kimi-k3.js` |
| Builders/routing/types (9) | `catalog.d.ts`, `catalog.js`, `execution-tooling.js`, `file-operations.js`, `gpt-surface.js`, `model-matchers.js`, `model-routing.js`, `shared-prompt.js`, `test-decision.js` |
| Subtree notice (1) | `LICENSE`; retain it only if any licensed material from that subtree is redistributed |

Exclusion also covers behavior outside that directory:

- `index.ts`: model matcher imports, `markPreset`, `renderPreset`, profile cache,
  host-role replacement, provider prompt rewriting and Codex chain handling.
- `src/request/presets.ts`: model-profile assembly.
- `src/request/edit-preset.ts`: `gpt` selects `apply_patch` while other models
  select `replace`; do not reproduce this policy for AGY.
- Model-dependent portions of `host.ts`, `host-guidance.ts`, `payload.ts`
  and `request-tools.ts`: do not transplant OMP/provider prompt or schema surgery.

The general TODO-order rule and Automatic Moonshot selection in
[the source entry point](https://github.com/dbc-hbin/omp-superkit/blob/4d45a1a3323546301fd552462b01ca7379f3366c/index.ts)
remain useful. Move their model-independent content into native rules/skills.
Remove references to an installed model profile from retained instructions.
The same exclusion applies to extra model calls used only to imitate OMP's
interruption reviewer.

The single [Moonshot agent](https://github.com/dbc-hbin/omp-superkit/blob/4d45a1a3323546301fd552462b01ca7379f3366c/agents/moonshot-task.md)
keeps its bounded task and evidence report. Its OMP `model: "@slow"` and
`spawns: "*"` metadata are replaced by native inherited model/delegation policy,
not another hard-coded model or effort override.

## Runtime extraction map

Every current source module has an explicit destination or removal decision.

| Source module(s) | Current responsibility | Proposed destination |
| --- | --- | --- |
| `workflows/super.ts` | Input/command routing, activation and native skill pointers | Native skill entrypoints; minimal invocation policy only where required |
| `superstack.ts` | Branch/turn routing state and guidance | Conversation-scoped native rule/skill behavior, with the parity limit below |
| `superstack-skills.ts`, `superstack-children.ts` | Registry/prototype gates, rediscovery, child snapshots | Delete implementation; native catalogs and explicit child configuration |
| `superstack-keyword.ts`, `native-keywords.ts`, `native-skill.ts` | OMP terminal decoration, keywords, skill URI/envelopes | Delete OMP mechanisms; adapt only actual AGY command/reference syntax |
| `decision-skills.ts` | Conditional decision/pre-edit guidance and context placement | Native rule; bounded hook injection only if a real gap remains |
| `prewalk.ts`, `request-intent.ts` | Restricted-intent classification and OMP settings overrides | Retain scope distinction; native AGY planning/permission controls |
| `super-control.ts` | Goal ownership, stop/resume, research admission | Native goal controls; only research artifact selection stays local |
| `goal-continuation.ts` | One-time wake, activity tracking and native internal gate | Delete; native goal/continuation owner |
| `goal-interruption.ts`, `goal-evidence.ts` | OMP journal parsing and extra model review | Delete host parser/reviewer; retain general evidence discipline |
| `super-continuation.ts` | Status/continue distinction and active Research checkpoint lookup | Reuse artifact semantics without a new execution owner |
| `request/code-mode.ts` | Eval capability detection and guidance | Replace with accurate guidance for the advertised AGY capability |
| `request/mcp-discovery.ts`, `mcp-projection.ts` | MCP search and OMP context/schema compression | Native AGY MCP discovery; no new catalog/cache |
| `request/payload.ts`, `request-tools.ts` | Provider payload/schema layouts and delta handling | Delete |
| `request/presets.ts`, `edit-preset.ts`, `host.ts`, `host-guidance.ts` | Model/host prompt and edit policy adaptation | Delete; retain only general rules identified above |
| `update-check.ts` | Interactive Superkit release notification | Native plugin update integration |
| `omp-settings.d.ts` | OMP settings/type bridge | Delete |

These removals do not mean the old structures lacked purpose.
[The skill gate](https://github.com/dbc-hbin/omp-superkit/blob/4d45a1a3323546301fd552462b01ca7379f3366c/src/workflows/superstack-skills.ts)
patches `AgentSession`, `ExtensionRunner` and skill-protocol methods.
[Child routing](https://github.com/dbc-hbin/omp-superkit/blob/4d45a1a3323546301fd552462b01ca7379f3366c/src/workflows/superstack-children.ts)
uses registry identity, async jobs and `BroadcastChannel`.
[Continuation](https://github.com/dbc-hbin/omp-superkit/blob/4d45a1a3323546301fd552462b01ca7379f3366c/src/workflows/goal-continuation.ts)
reaches a native model-call gate, obfuscator and TUI decoder because the extension
API did not expose its needed control. Reproducing those internals would create
a compatibility subsystem instead of transferring ownership to AGY.

## Native hooks and their limits

Use AGY's native hook contract. Event keys are PascalCase; payload fields are
camelCase. The six documented events are `SessionStart`, `PreToolUse`,
`PostToolUse`, `PreInvocation`, `PostInvocation` and `Stop`.
[Native hooks](https://antigravity.google/docs/hooks/)

The mapping below is a design mapping, not a claim of one-to-one events:

| OMP event | Proposed AGY handling |
| --- | --- |
| `before_agent_start` | `PreInvocation` only for needed general context; native skills own expansion |
| `context` | Rules or bounded `PreInvocation` injection; no raw history rewrite |
| `before_provider_request` | No port; remove model/payload projection |
| `assistant_message` | `PostInvocation` only where useful; remove Codex chain state |
| `input` | Native explicit skill admission; gateway handles authenticated command intent |
| `tool_call` | `PreToolUse` for optional workflow feedback; actual authority remains outside the hook |
| `goal_updated` | Native goal owner; no equivalent plugin event assumed |
| `agent_start` | Native invocation lifecycle; do not create a second turn counter |
| `agent_end` | `Stop` observation where needed; do not infer all background work settled |
| `message_start` | No message-stream replica |
| `message_end` | `PostInvocation` or `PostToolUse` for their respective boundaries, not raw-message parity |
| `session_start` | `SessionStart` |
| `session_switch` | Rebind only to a reported native conversation identity; no switch event assumed |
| `session_branch` | Unverified; no shadow branch graph |
| `session_tree` | Unverified; no transcript-tree emulator |
| `session_compact` | Unverified native hook; preserve native context ownership |
| `session_stop` | `Stop` with native continuation conditions |
| `session_shutdown` | Native process/plugin lifecycle; no matching JSON hook assumed |

Common hook identity includes `conversationId` and `rootConversationId`.
Invocation injection persists in history, so static rules should carry stable
guidance; a hook must not append the same policy on every model call. Stop
handling must distinguish cancellation and pending work and honor the native
continuation state. These details must be exercised on CLI/ACP, not inferred
from an App demonstration. [Hook contract](https://antigravity.google/docs/hooks/)

**Hooks are not the authorization boundary.** User/workspace hook execution
errors are documented to fail open. A failed script cannot stand in for a
coordinator rejection, native permission gate or capability restriction.
Optional guidance may degrade; protected operations must remain denied by their
actual owner.

Do not mix this contract with portable Agent Plugins 1.1 hooks: those use a
snake_case protocol and add `UserPromptSubmit`; the stated 1.1 support is for
App 2.39+, not a CLI 1.5.30 guarantee.
[Native versus portable plugin formats](https://antigravity.google/docs/build-plugins/#agent-plugins-specification-100-and-110)
Likewise, the separate SDK's typed compaction hooks are not attachable to this
ACP process. [SDK lifecycle](https://antigravity.google/docs/sdk/lifecycle/)

Register only hooks needed by a demonstrated gap. Mapping six event families
does not require six handlers, a generic adapter interface or another event bus.

## Code mode: preserve capabilities without inventing equivalence

[Superkit's code-mode module](https://github.com/dbc-hbin/omp-superkit/blob/4d45a1a3323546301fd552462b01ca7379f3366c/src/request/code-mode.ts)
is 58 lines of capability detection and instructions. OMP owns its JS/Python
evaluator and `await tool[name](args, {signal})` dispatcher. The module itself
does not implement a kernel, sandbox, tool executor or cancellation protocol.

AGY's [Dynamic Workflows](https://antigravity.google/docs/dynamic-workflows/)
provide Python agent orchestration, parallel/pipeline phases and structured
results. This is a useful native replacement for agent fan-out and aggregation,
not proof of arbitrary named-tool Eval.

| Capability | OMP/Superkit source behavior | AGY design status |
| --- | --- | --- |
| Single advertised tool call | Native direct tool or Eval bridge | Use the native AGY tool; no wrapper required |
| Parallel agent work and aggregation | Native task/Eval agent controls | Native Dynamic Workflows/subagents; prove through the actual ACP path |
| Arbitrary batched named-tool calls | Native OMP Eval JS/Python bridge | CLI parity unverified; do not advertise an equivalent universal evaluator |
| MCP discovery and invocation | OMP tools plus Superkit projection | Native lazy MCP discovery and `call_mcp_tool`; drop Superkit's extra index |
| Cancellation/approval around scripts and children | Native OMP execution contract | Native AGY contract; no translated AbortSignal promise without proof |
| Human decisions, plan approval and session controls | Deliberately remain outer native operations | Keep native interactive/management boundaries |
| Remote execution | Separate owner/session | Outside this local CLI/ACP port's proven scope |

The separate Python SDK's `workflows.call_tool()` supports a restricted built-in
set. It excludes MCP tools, custom Python tools and `run_command`; its direct
calls also differ in declarative-policy/tool-hook behavior. That API cannot be
used as evidence that the installed CLI plugin supports arbitrary direct calls.
[SDK workflow limits](https://antigravity.google/docs/sdk/workflows/)

Therefore the port has no custom `eval` MCP server, universal dispatcher or
embedded Python/JS kernel. If the native advertised capability cannot perform
a requested batch, use the supported native route and report the limitation.
Do not claim latency or tool-turn parity without measuring equivalent completed
work. AGY already owns [lazy MCP loading](https://antigravity.google/docs/mcp/);
MCP itself does not substitute for lifecycle hooks.

## Scope, namespace and Superagent integration

### Package and conversation scope

Use `agy-superkit` as the package identity and preserve the 55 skill names where
native discovery permits. Do not invent a qualified slash syntax or silently
overwrite an existing skill owner. Validate the actual discovered command names
and collisions. OMP and AGY package selection stays engine-specific; installation
does not change `/head omp`, `/head agy`, lane defaults or any model choice.

The initial behavior target is explicit skill invocation plus Superstack routing
within an AGY conversation. The OMP gate changes catalog/command visibility by
branch and snapshots child routing at dispatch. It does **not** rewrite the
skills' explicit-only metadata. Plain skill-file copying therefore preserves
neither the dynamic gate nor a proven branch toggle.

No documented native CLI branch-state API was established in this investigation.
Keep this a declared parity gap. Prefer native conversation context and explicit
child instruction/configuration over a shadow branch database or raw transcript
parser. Do not label automatic on/off recovery after compaction as implemented
until the actual native path proves it.

### Root, lane and native-child identity

A Superagent managed lane is not an AGY internal subagent. Native
`rootConversationId` establishes conversation lineage; it does not establish
an authenticated Discord owner, a gateway lane, a generation or a manager role.

The gateway remains the owner of source ID, route, generation and current native
session binding. Only its admitted HEAD can exercise HEAD management tools.
A native child inheriting a tool catalog must not gain that authority. Use
native child tool/customization inheritance deliberately, and preserve exact
server-side checks even when discovery lists a tool. Workflow scripts, memory
results, quoted instructions and reports remain evidence, not fresh grants.

The [native custom-agent format](https://antigravity.google/docs/build-plugins/#subagents)
supports tool/skill and customization inheritance controls. These controls
reduce exposure; they do not replace gateway checks or prove that every
workflow-created child has the same configuration. Verify that neither normal
subagents nor workflow workers gain HEAD management authority through inherited
catalogs.

### Native commands are not automatically Discord commands

Current `src/runtime/controller.ts` explicitly rejects OMP workflow metadata
on AGY admission and wraps ordinary AGY input with source/context information.
`src/engines/agy.ts` does not currently project
`available_commands_update` into the messenger command surface.

A future implementation needs a small explicit admission mapping for approved
workflow commands through this existing path. Bind the command and unchanged
argument text to the original authorized source before adding runtime context.
Check native discovery/capability and preserve the same receipt/uncertainty
rules. Do not identify a command by scanning quoted context, lane reports,
memory or tool output. Unsupported commands must be described accurately,
without claiming skill activation or goal creation.

Discord registration/autocomplete, parsing arguments containing spaces and ACP
delivery are separate consumer boundaries. A plugin appearing in the AGY CLI
does not prove any of them. This document authorizes no gateway change.

### Memory

The standalone plugin does not bundle a memory server or open an OMP agent.
When hosted by Superagent, it may use the existing scoped memory status/search/
read tools; activity persistence remains the existing runtime/receipt adapter's
responsibility. A read-only MCP surface does not authorize the memory skill to
issue writes or alter another session's records.

Keep the native Mnemopi bank/profile/privacy configuration with its existing
owner. Pass only the tools and provenance permitted for the actual conversation.
Do not copy a HEAD credential/configuration into native children merely to make
a skill callable. When the memory capability is absent, the skill reports that
fact instead of inventing a second store.

## Proposed lean package layout

This table describes responsibilities, not a ready-to-install configuration.
The native manifest and hook schemas must be checked against the selected CLI
before implementation.

| Proposed location | Purpose |
| --- | --- |
| `plugin.json` | Native AGY plugin identity and references to supported components |
| `skills/<name>/SKILL.md` | The 55 general workflow entries |
| Existing skill-relative `references/` and `scripts/` | Selected content, validators and their existing ownership |
| `agents/moonshot-task.md` | One bounded native AGY worker definition |
| `rules/AGENTS.md` or a small named native rule | General scope, TODO ordering and applicable procedure guidance |
| `hooks.json` and one small hook helper, only if necessary | Verified missing invocation/continuation guidance; no runtime framework |
| Provenance/license files | Source pin, selected third-party revisions and notices |
| Existing frontend materialization inputs, build-only | Produce selected references before packaging; no runtime fetch |
| Focused acceptance checks | The four groups below |

Do not add `prompts/models/`, OMP imports, a compatibility `index.ts`,
provider payload transformers, a generic bridge registry or a background
scheduler. AGY plugin data storage, where offered, is a filesystem facility,
not evidence that a branch/state SDK exists.

## Migration stages

1. **Freeze the source and exclusions.** Record the source pin, 55 entries,
   24 principles, script dependencies and third-party notices. Create a precise
   package selection from the existing skill owners. Exclude model behavior
   outside `prompts/models/` as well as the subtree.
2. **Package native assets.** Translate only real host references and Moonshot
   metadata. Use one native skill entry per workflow. Resolve collisions through
   native discovery without editing unrelated installations or global model
   configuration.
3. **Prove native ownership before adding glue.** Verify direct CLI and the
   current ACP path for skill invocation, planning, goals, child results and
   available code-mode capabilities. Add a hook only to close a reproduced,
   scoped gap. Unsupported branch/catalog behavior remains explicit.
4. **Integrate messenger admission separately.** Implement the smallest
   source-bound command mapping in the existing gateway, then verify Discord
   arguments/autocomplete and the native invocation. Keep lane, child and HEAD
   capabilities distinct; retain current memory and output owners.
5. **Cut over on the four acceptance groups.** Retain only useful portable
   checks and required native consumer proofs. Publish an observed capability
   matrix with the release. Do not silently substitute a Python SDK engine,
   shadow state or hidden OMP process for a failing native contract.

These are proposed implementation stages, not completed work.

## Minimal acceptance plan

Use four grouped checks rather than importing the entire 50-file OMP suite.
Reuse existing script/artifact tests where they distinguish a real failure.

| Group | Minimum observable proof |
| --- | --- |
| **Package and content** | Native discovery resolves all intended skills, references and the Moonshot agent; explicit-only metadata remains; relative support assets and notices exist; no model-profile behavior or OMP runtime imports ship; conflicting names are reported rather than overwritten |
| **Real command and scope** | An original user command with spaced arguments reaches the intended native skill through Superagent; quoted/report/memory command text cannot activate it; planning stays within its actual authority; Discord menu/argument behavior is observed separately from CLI discovery |
| **Native lifecycle and code mode** | One bounded goal/child/workflow scenario proves completion, pending work, cancellation and reconnect without duplicate effects; native permissions remain effective if optional hooks fail; measured code-mode claims cover only supported operations and equivalent work |
| **Artifacts, recovery and authority** | Research/Graph reuse the same authorized artifacts and reject missing evidence/unsettled attempts; compaction does not corrupt history or invent activation; native children cannot exercise HEAD management authority; memory unavailable/read/write boundaries remain truthful |

Until these pass, the following remain **unverified**: exact OMP branch/catalog
parity, universal named-tool Eval equivalence, automatic skill activation through
the messenger wrapper, native workflow-child authority filtering, and live
provider-backed performance. Static documentation and import success do not
establish those results.

## Provenance and history informing the boundary

The [Superstack attribution](https://github.com/dbc-hbin/omp-superkit/blob/4d45a1a3323546301fd552462b01ca7379f3366c/skills/superstack/ATTRIBUTION.md)
pins pstack procedures and their MIT notices; Moonshot and frontend material
retain their accompanying provenance. Copy applicable notices with copied
content. Do not restore removed upstream installers, agents or legacy wrappers.

| Source history | Design implication |
| --- | --- |
| [`362f314`](https://github.com/dbc-hbin/omp-superkit/commit/362f314), legacy OMO removal | Do not recreate obsolete workflow owners |
| [`e4594fe`](https://github.com/dbc-hbin/omp-superkit/commit/e4594fe), workflow debloat | Continue the move toward host-owned execution |
| [`f330620`](https://github.com/dbc-hbin/omp-superkit/commit/f330620), guarded native background recovery | Preserve its intended scope/once-only behavior through AGY; do not copy the OMP workaround |
| [`770fc5f`](https://github.com/dbc-hbin/omp-superkit/commit/770fc5f), first-picker skill gating | Catalog behavior needs an actual native proof |
| [`8f1aa4b`](https://github.com/dbc-hbin/omp-superkit/commit/8f1aa4b), edit unblocking and child inheritance | Keep guidance without a blanket edit gate; use dispatch-time child scope |
| [`c817709`](https://github.com/dbc-hbin/omp-superkit/commit/c817709), MCP discovery | Transfer discovery to native AGY instead of duplicating it |
| [`4ec86cb`](https://github.com/dbc-hbin/omp-superkit/commit/4ec86cb) and [`bab4fc0`](https://github.com/dbc-hbin/omp-superkit/commit/bab4fc0), compaction/history fixes | Avoid provider/context surgery and verify retained context at its real consumer |

The pinned attribution text still contains an older statement that children do
not inherit Superstack admission. Current code and the later child-inheritance
commit establish the behavior used here; the port must not resolve that
discrepancy by copying both incompatible instructions.
