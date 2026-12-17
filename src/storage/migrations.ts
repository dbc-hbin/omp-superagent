// SQLite ledger attribution and license are retained in ./store.ts.
import type { Database } from "bun:sqlite";
import { dispatchSchema } from "./dispatch-policy";
import { commitmentSchema } from "./commitments";
import { completionSchema } from "./completion-checks";
import { WORKFLOW_NAMES, isRetiredScopeInput, physicalRouteKey, routeKey, type Approval, type OutputRecord, type Route } from "../contracts";
import type { Store } from "./store";

export const ACTIVE_INPUTS = "state IN ('pending','submitted','uncertain')";
export const retiredScopeId = (column: "id" | "source_id" | "retired.id" | "newer.id") =>
  `(${column} GLOB 'scope-review:*' OR ${column} GLOB 'handoff:scope-review:*')`;

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS lanes (
    id TEXT PRIMARY KEY, route_key TEXT NOT NULL UNIQUE, generation INTEGER NOT NULL,
    data TEXT NOT NULL, remote TEXT
  );
  CREATE TABLE IF NOT EXISTS inputs (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
    data TEXT NOT NULL, target TEXT, state TEXT NOT NULL DEFAULT 'pending'
      CHECK(state IN ('pending','submitted','done','uncertain','cancelled')),
    request_id TEXT, generation INTEGER,
    UNIQUE(target, generation, request_id)
  );
  CREATE INDEX IF NOT EXISTS inputs_queue ON inputs(target, state, sequence);
  CREATE INDEX IF NOT EXISTS inputs_active_order ON inputs(sequence) WHERE ${ACTIVE_INPUTS};
  CREATE INDEX IF NOT EXISTS inputs_target_active_order ON inputs(target, sequence) WHERE ${ACTIVE_INPUTS};
  CREATE INDEX IF NOT EXISTS inputs_state_active_order ON inputs(state, sequence) WHERE ${ACTIVE_INPUTS};
  CREATE INDEX IF NOT EXISTS inputs_lane_run_order ON inputs(target, sequence)
    WHERE request_id IS NOT NULL AND target <> 'main';
  CREATE INDEX IF NOT EXISTS inputs_head_conversation ON inputs(
    json_extract(data, '$.route.channelId'), json_extract(data, '$.route.threadId'),
    json_extract(data, '$.route.topicId'), sequence
  ) WHERE target = 'main' AND state = 'done' AND request_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS inputs_message_id ON inputs(json_extract(data, '$.messageId'))
    WHERE json_type(data, '$.messageId') = 'text';
  CREATE TABLE IF NOT EXISTS lane_sources (
    source_id TEXT PRIMARY KEY REFERENCES inputs(id),
    lane_id TEXT NOT NULL REFERENCES lanes(id)
  );
  CREATE TABLE IF NOT EXISTS outputs (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
    source_id TEXT NOT NULL, route TEXT NOT NULL, physical_route TEXT, text TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending'
      CHECK(state IN ('pending','sending','sent','uncertain','failed')),
    remote_id TEXT, error TEXT, reply_to TEXT, picker TEXT, result_attachment TEXT, edit_of TEXT, answer_model TEXT, lane_model TEXT,
    status INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS outputs_queue ON outputs(state, sequence);
  CREATE INDEX IF NOT EXISTS outputs_sent_message ON outputs(remote_id) WHERE state = 'sent' AND remote_id IS NOT NULL;
  CREATE TABLE IF NOT EXISTS approvals (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
    target TEXT NOT NULL, generation INTEGER NOT NULL, request_id TEXT NOT NULL, data TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('pending','answered','cancelled')),
    remote_id TEXT, UNIQUE(target, generation, request_id)
  );
  CREATE INDEX IF NOT EXISTS approvals_pending ON approvals(state) WHERE state='pending';
  CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  ${dispatchSchema}
  ${commitmentSchema}
  ${completionSchema}
`;

/** Open current tables and upgrade the existing database without replacing its receipts. */
export function initializeDatabase(db: Database): void {
  db.run("PRAGMA busy_timeout = 5000");
  db.run("PRAGMA journal_mode = WAL");
  db.run("PRAGMA synchronous = FULL");
  db.run("PRAGMA foreign_keys = ON");
  db.run(SCHEMA);
  for (const [table, additions] of Object.entries({
    lanes: { remote: "TEXT" },
    outputs: { reply_to: "TEXT", picker: "TEXT", result_attachment: "TEXT", edit_of: "TEXT", status: "INTEGER NOT NULL DEFAULT 0", physical_route: "TEXT", answer_model: "TEXT", lane_model: "TEXT" },
  })) {
    const columns = new Set(db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all().map(column => column.name));
    for (const [name, type] of Object.entries(additions))
      if (!columns.has(name)) db.run(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
  }
  db.run("CREATE INDEX IF NOT EXISTS outputs_route_queue ON outputs(state, physical_route, sequence)");
  const missingPhysical = db.query<{ id: string; route: string }, []>("SELECT id, route FROM outputs WHERE physical_route IS NULL").all();
  if (missingPhysical.length) {
    const update = db.query("UPDATE outputs SET physical_route = ? WHERE id = ?");
    db.transaction(() => {
      for (const row of missingPhysical) update.run(physicalRouteKey(JSON.parse(row.route) as Route), row.id);
    })();
  }
}

export function hasTable(db: Database, name: "scope_reviews" | "gateway_effects" | "gateway_events"): boolean {
  return db.query("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name) !== null;
}

/** Retire obsolete work while retaining native admissions and delivery uncertainty. */
export function migrateStoredWork(store: Store, db: Database): void {
  retireScopeRecords(store, db);
  retireScopeApprovals(store, db);
  db.transaction(() => {
    const retired = db.query<{ id: string }, string[]>(`SELECT id FROM inputs
      WHERE state = 'pending' AND json_extract(data, '$.workflow.name') IS NOT NULL
        AND json_extract(data, '$.workflow.name') NOT IN (${WORKFLOW_NAMES.map(() => "?").join(",")})`).all(...WORKFLOW_NAMES);
    for (const input of retired) {
      // Submitted work stays with its native owner and existing completion recovery.
      store.settle(input.id, "cancelled", {
        id: `${input.id}:workflow-retired`,
        text: "요청한 워크플로는 현재 Superkit에서 지원하지 않아 대기 작업을 취소했습니다. 지원되는 워크플로로 새 요청을 보내 주세요.",
      });
    }
  }).immediate();
}

function retireScopeRecords(store: Store, db: Database): void {
  db.transaction(() => {
    if (store.getMeta("migration:retire-scope-review") === "true") return;
    // Keep native admissions and delivery receipts. Pending synthetic work
    // never ran; an admission or send without a final receipt is uncertain.
    db.run(`UPDATE inputs SET state = CASE state WHEN 'pending' THEN 'cancelled' ELSE 'uncertain' END
      WHERE state IN ('pending','submitted') AND ${retiredScopeId("id")}`);
    retireScopeOutputs(store, db);
    if (hasTable(db, "scope_reviews")) {
      db.run("UPDATE scope_reviews SET state = 'closed', correction_requested = 0 WHERE state <> 'closed' OR correction_requested <> 0");
    }
    const active = store.getMeta("main:active-lane-recovery");
    if (active && isRetiredScopeInput(active)) store.setMeta("main:active-lane-recovery", "");
    // Legacy HEAD reviews did not record a per-prompt native owner.
    const headSession = store.getMeta("main:sessionId");
    const headGeneration = Number(store.getMeta("main:generation") ?? "0");
    if (headSession && db.query(`SELECT 1 FROM inputs WHERE target = 'main' AND generation = ?
      AND request_id IS NOT NULL AND state IN ('uncertain','cancelled') AND ${retiredScopeId("id")} LIMIT 1`)
      .get(headGeneration)) store.setMeta(`retired-scope-head-session:${headGeneration}`, headSession);

    store.setMeta("migration:retire-scope-review", "true");
  }).immediate();
}

function retireScopeApprovals(store: Store, db: Database): void {
  db.transaction(() => {
    if (store.getMeta("migration:retire-scope-approvals") === "true") return;
    // Before 3e03dd1, HEAD never stored its scope-review input on the
    // card. A submitted review could create any dialog on its original
    // route. A sibling route or generation rules it out; an existing
    // approval row, method or native UI ID does not.
    const headReviews = db.query<{ id: string; generation: number | null; sequence: number }, []>(`SELECT id,generation,sequence
      FROM inputs WHERE target = 'main' AND request_id IS NOT NULL AND state IN ('uncertain','cancelled')
        AND ${retiredScopeId("id")} ORDER BY sequence`).all();
    const lastReview = new Map(headReviews.map(row => [
      JSON.stringify([row.generation, routeKey(store.input(row.id)!.route)]), row.sequence,
    ]));
    // scope-review-approval-input was also stamped on ordinary topic
    // selects. Only the HEAD and correction markers prove retirement.
    const approvals = db.query<{ id: string }, []>(`SELECT approvals.id FROM approvals WHERE EXISTS (
      SELECT 1 FROM metadata WHERE key IN (
        'scope-head-approval-input:' || approvals.id,
        'scope-correction-approval-input:' || approvals.id,
        'native-approval-held:' || approvals.id
      )) OR (target = 'main' AND generation IN (SELECT generation FROM inputs
        WHERE target = 'main' AND request_id IS NOT NULL AND state IN ('uncertain','cancelled')
          AND ${retiredScopeId("id")}))`).all();
    for (const row of approvals) {
      const approval = store.approval(row.id)!;
      const marked = store.getMeta(`scope-head-approval-input:${approval.id}`) !== null
        || store.getMeta(`scope-correction-approval-input:${approval.id}`) !== null
        || store.getMeta(`native-approval-held:${approval.id}`) !== null;
      if (!marked) {
        const sequence = lastReview.get(JSON.stringify([approval.generation, routeKey(approval.route)]));
        if (sequence === undefined || hasLaterHeadDecisionOwner(store, db, approval, sequence)) continue;
      }
      if (approval.state === "pending") {
        store.resolveApproval(approval.id, approval.generation, "cancelled", { reason: "Retired scope workflow; no native response sent" });
      }
      store.setMeta(`native-approval-held:${approval.id}`, "true");
      store.setMeta(`retired-approval-dismissal:${approval.id}`, "pending");
    }
    store.setMeta("migration:retire-scope-approvals", "true");
  }).immediate();
}

function hasLaterHeadDecisionOwner(store: Store, db: Database, approval: Approval, retiredSequence: number): boolean {
  const decision = approval.decision;
  // This source is embedded in a tracked decision, unlike a generic
  // confirmation. An original owner source admitted after every possible
  // legacy review cannot be that review's original source.
  if (!decision?.sourceId || store.getMeta(`user-source:${decision.sourceId}`) !== "true") return false;
  const row = db.query<{ id: string }, [string, number, number, string]>(`SELECT inputs.id
    FROM inputs JOIN metadata AS native ON native.key = 'head-native-owner:' || inputs.id
      AND json_valid(native.value)
    WHERE inputs.id = ?1 AND sequence > ?2 AND target = 'main' AND generation = ?3
      AND state IN ('submitted','done','uncertain')
      AND json_extract(native.value, '$.requestId') = request_id
      AND json_extract(native.value, '$.generation') = generation
      AND json_extract(native.value, '$.sessionId') = ?4
      AND json_type(native.value, '$.sessionFile') = 'text'
      AND length(json_extract(native.value, '$.sessionFile')) > 0
      AND json_type(native.value, '$.cursor') IN ('text','null')`)
    .get(decision.sourceId, retiredSequence, approval.generation, decision.sessionId);
  return row !== null && !isRetiredScopeInput(decision.sourceId) && routeKey(store.input(row.id)!.route) === routeKey(approval.route);
}

function retireScopeOutputs(store: Store, db: Database): void {
  const scope = `(${retiredScopeId("id")} OR ${retiredScopeId("source_id")})`;
  db.run(`UPDATE outputs SET state = 'uncertain',
    error = 'Retired scope workflow; delivery interrupted before a durable receipt'
    WHERE state = 'sending' AND ${scope}`);
  const pending = db.query<{ id: string }, []>(`SELECT id FROM outputs WHERE state = 'pending' AND ${scope}`).all();
  const hasReviews = pending.length > 0 && hasTable(db, "scope_reviews");
  const fail = db.query(`UPDATE outputs SET state = 'failed',
    error = 'Retired scope workflow; no delivery attempted' WHERE id = ?`);
  for (const row of pending) {
    if (!hasReviews || !isSettledLegacyScopeAnswer(store, db, store.output(row.id)!)) fail.run(row.id);
  }
}

export function isSettledLegacyScopeAnswer(store: Store, db: Database, output: OutputRecord): boolean {
  // The old settlement transaction closed the review, queued the final
  // answer using source_id, and marked the synthetic admission done.
  if (!output.id.endsWith(":answer")) return false;
  const resultInputId = output.id.slice(0, -":answer".length);
  const review = db.query<{
    id: string; correction_id: string; handoff_id: string; lane_id: string; generation: number; request_id: string;
  }, [string, string]>(`SELECT id, correction_id, handoff_id, lane_id, generation, request_id
    FROM scope_reviews WHERE state = 'closed' AND correction_requested = 0 AND source_id = ?1
      AND (?2 = id OR ?2 = correction_id)`).get(output.sourceId, resultInputId);
  if (!review || review.id !== `scope-review:${review.handoff_id}`
    || review.handoff_id !== `handoff:${output.sourceId}:${review.lane_id}`
    || review.correction_id !== `handoff:${review.id}:${review.lane_id}`
    || output.remoteId !== null || output.editOf || output.status || output.picker || output.resultAttachment
    || !output.text.trim()) return false;
  const source = store.input(output.sourceId);
  const handoff = store.input(review.handoff_id);
  const reviewed = store.input(review.id);
  if (!source?.messageId || source.target !== null || source.state !== "done"
    || isRetiredScopeInput(source.id) || store.getMeta(`user-source:${source.id}`) !== "true"
    || store.getMeta(`topic-owner:${source.id}`) !== review.lane_id
    || handoff?.target !== review.lane_id || handoff.state !== "done"
    || !handoff.requestId || handoff.requestId !== review.request_id || handoff.generation !== review.generation
    || store.getMeta(`handoff-source:${handoff.id}`) !== source.id
    || reviewed?.target !== "main" || reviewed.state !== "done" || !reviewed.requestId || reviewed.generation === null
    || store.getMeta(`activity-source:${reviewed.id}`) !== source.id) return false;
  const route = routeKey(source.route);
  if (routeKey(handoff.route) !== route || routeKey(reviewed.route) !== route || routeKey(output.route) !== route) return false;
  if (resultInputId === review.correction_id) {
    const correction = store.input(review.correction_id);
    if (correction?.target !== review.lane_id || correction.state !== "done" || !correction.requestId
      || correction.generation !== review.generation || routeKey(correction.route) !== route
      || store.getMeta(`handoff-source:${correction.id}`) !== reviewed.id
      || store.getMeta(`report-approval-source:${reviewed.id}`) !== source.id) return false;
  } else if (store.input(review.correction_id)) {
    return false; // The old review did not queue an answer when it granted a correction.
  }
  return source.route.platform === "discord"
    ? output.replyTo?.messageId === source.messageId && routeKey(output.replyTo.route) === physicalRouteKey(source.route)
    : output.replyTo === undefined;
}
