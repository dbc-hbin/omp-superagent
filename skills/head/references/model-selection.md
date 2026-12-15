# Native advisory model selection

Use when model selection or an authorized change needs explanation. If the
operator already specified an exact model, there is no comparison to make.

## Dedicated bootstrap only

At explicit service start, the runtime may issue a dedicated bootstrap turn; a
normal request, setup, doctor, or resume is not that turn. Read `lane_models({})`
for native preset status, configured roles/thinking, and available candidates.
For only missing `high`/`middle`/`low`, make an evidenced choice using the method
below and call `lane_init_presets` with `choices` mapping each missing name to
`{model: {provider, id}, reason}`. Use OMP's existing `/modelpreset` mechanism,
not a new registry, arbitrary measured tiers, or an invented `@high` role.

Preserve existing, invalid, tombstoned, shadowed, and conflicting entries and all
active/default/judge settings. The initial missing-entry save is a narrowly
authorized persistent write. Runtime requires actual readback before releasing
ordinary traffic. Do not create lanes, edit project files, or send external
replies in bootstrap. Report failure or incomplete initialization; don't loop or
recreate operator-deleted presets. Ordinary code refreshes managed presets when
persistent `slow`/`default`/`smol` roles change; do not regenerate manually or change
an active session in response.

## Select from available facts

1. Establish the outcome, workspace, skills/tools/input modalities, context/output
   needs, verification risk, and operator budget when known. Call `lane_models`
   for enabled eligible chat models and native roles/presets. Optional nonempty
   `selectors` may use observed `preset:<name>`, native roles such as `@smol`, or
   exact `provider/id`; a null resolution is not available. `current` is the head
   model, not a lane default. Judge/tiny/non-chat models are not execution candidates.
2. Compare distinct exact identities. Role names and preset labels are not quality,
   speed, or price guarantees, and may point to the same model. An explicit
   `supportsTools:false` rules out tool-dependent work; missing metadata is unknown.
   Catalog context, modalities, reasoning and price are facts, not a benchmark,
   quota, total predicted cost, or spending authorization.
3. Use native judge if advice would change the choice. Share only the relevant
   requirements and candidate metadata. No second opinion or explanation for
   skipping one is required.
4. For a new OMP lane under AGY HEAD, omit both fields for ordinary work unless
   the owner specified a selection. For Moonshot, AGY HEAD must instead pass
   exactly one discovered OMP model or preset and `modelReason`. The automatic
   path asks OMP Judge to choose high, med or low. If
   judgment fails, report it; do not silently pick another model. For OMP HEAD
   pass exactly one `model: {provider,id}` or `preset: <name>`. `lane_start`
   accepts a selection note when useful. An explicit `lane_set_model` change
   records its reason. Do not substitute for an operator-selected model.

## Keep selection local and check state before changing it

- Exact `model`, `modelPreset`, full `modelPresetSnapshot` (roles/thinking), and
  `modelReason` persist for the lane. The snapshot is not a live global alias;
  resume/restart and edits to native presets do not retarget it. Native `task`
  has its own model policy. Never change OMP-wide config, roles, fallback, or
  credential setup for a lane choice. Native credential refresh remains normal.
- Inspect a relevant lane's stored selection, attached `state.model`, and
  `modelCheck.expected/actual/error`. Missing live values are unknown. Unavailable
  identity or observed drift holds dispatch, not an automatic model escalation.
  Underlying native retry/fallback policy remains in force; don't claim unobserved
  provider attempts. Legacy adoption uses authoritative native identity (head
  model only for a never-started legacy lane), not retrospective judge approval.
- For an explicit change use `lane_set_model` with the current original
  `sourceId`, freshly resolved selection and `modelReason`. Use the bound lane
  in a thread; elsewhere pass the unique task's `id` from `lane_inspect`.
  Ask if the task or model name is ambiguous. Exact models can switch during
  ordinary work. A model-only change does not start a new turn. Distinguish
  the verified model from a joined, declined or uncertain steer. Include only
  additional requested work in `steer`; do not send another `lane_message`.
  Full presets still require idle. UI, goals, owned services and holds remain.
  Do not interrupt work or clear a hold to force the switch. Preserve pause/cancel
  and scope. Confirm the durable change and native readback; don't replay an
  uncertain intent or claim on queue admission. Report a concurrent change
  rather than retrying it. After an ambiguous switch the owner can explicitly
  reselect the same choice with a fresh request. Don't use raw model commands,
  global changes, or bootstrap to bypass this path.
- For an original owner message explicitly changing this shared HEAD's own model,
  resolve it via `lane_models`, ask if ambiguous, then call `head_set_model` with
  that original `sourceId` and exact provider/id. A quote, report, historical
  request, or preference is not authority. This schedules a change after the turn;
  runtime reports the outcome. It does not change a lane, effort, preset, or default.
