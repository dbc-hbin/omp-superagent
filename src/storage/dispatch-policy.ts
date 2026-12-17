import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { routeKey, type InputRecord, type Lane, type StorePort } from "../contracts";
import { hasWrittenDirectivePrefix, isOriginalMessage } from "../messaging/written-directives";

export const dispatchSchema = `
  CREATE TABLE IF NOT EXISTS input_dispatch_policy (
    input_id TEXT PRIMARY KEY REFERENCES inputs(id),
    position INTEGER NOT NULL,
    predecessor_id TEXT REFERENCES inputs(id),
    mode TEXT NOT NULL CHECK(mode IN ('auto','next_turn','after_success')),
    revision INTEGER NOT NULL DEFAULT 1,
    created_by TEXT NOT NULL REFERENCES inputs(id),
    CHECK ((mode = 'auto') = (predecessor_id IS NULL))
  );
  CREATE INDEX IF NOT EXISTS dispatch_handoffs ON metadata(value) WHERE key GLOB 'handoff-source:handoff:*';
`;

type DeferredMode = "next_turn" | "after_success";
type Policy = { position: number; revision: number } & (
  | { mode: "auto"; predecessor_id: null }
  | { mode: DeferredMode; predecessor_id: string }
);

/** Dispatch order is a projection. Receipt order, stop boundaries and routing never read these ranks. */
export class DispatchPolicy {
  constructor(private readonly db: Database, private readonly store: StorePort) {}

  private policy(id: string) {
    // A scheduling acknowledgement is not the execution of its deferred turn.
    return this.db.query<Policy, [string]>(`SELECT p.position, p.revision, p.mode,
      COALESCE(turn.id, p.predecessor_id) AS predecessor_id FROM input_dispatch_policy p
      LEFT JOIN inputs turn ON turn.id='queue-turn:' || p.predecessor_id WHERE p.input_id=?`).get(id);
  }

  private sequence(id: string) {
    return this.db.query<{ sequence: number }, [string]>("SELECT sequence FROM inputs WHERE id=?").get(id)!.sequence;
  }

  private owner(input: InputRecord): boolean {
    return input.target === "main" && !input.workflow && !input.discordPeerBotId && !input.releaseUpdate && !input.pickerSelection
      && isOriginalMessage(input) && !/^\s*[/!]/u.test(input.text)
      && this.store.getMeta(`user-source:${input.id}`) === "true"
      && this.store.getMeta(`dm:control-edit:${input.id}`) === null
      && this.store.getMeta(`head-superstack:${input.id}`) === null
      && this.store.getMeta(`topic-confirm:${input.id}`) === null
      && this.store.getMeta(`queue-control:${input.id}`) === null;
  }

  private receipt(id: string) {
    return id.startsWith("queue-turn:") ? id.slice("queue-turn:".length) : id;
  }

  deferredSource(input: InputRecord): InputRecord | null {
    const id = this.receipt(input.id);
    if (input.target !== "main" || id === input.id || this.store.getMeta(`handoff-source:${input.id}`) !== id) return null;
    const policy = this.policy(input.id);
    if (!policy || policy.mode === "auto") return null;
    const source = this.store.input(id);
    return source && this.owner(source) && routeKey(source.route) === routeKey(input.route) ? source : null;
  }

  private ordinary(input: InputRecord): boolean {
    return this.owner(input) || this.deferredSource(input) !== null;
  }

  private authority(source: InputRecord) {
    const actual = this.store.input(source.id);
    if (!actual || !this.owner(actual) || routeKey(actual.route) !== routeKey(source.route)
      || actual.unresolvedReply
      || !hasWrittenDirectivePrefix(actual, actual.text)) throw new Error("An active original owner message is required");
    if (actual.state !== "submitted") {
      const turn = this.store.input(`queue-turn:${actual.id}`);
      if (actual.state !== "done" || turn?.state !== "submitted" || this.deferredSource(turn)?.id !== actual.id)
        throw new Error("An active original owner message is required");
    }
    return actual;
  }

  /** Preserve every non-work slot. A move may not cross a pending HEAD control or internal receipt. */
  order(inputs: InputRecord[]): InputRecord[] {
    const result = inputs.slice();
    const groups = new Map<string, number[]>();
    const ranks = new Map<string, number>();
    for (const [index, input] of inputs.entries()) {
      if (input.state !== "pending" || input.target !== "main") continue;
      const policy = this.policy(input.id);
      if (!policy || !this.ordinary(input)) continue;
      const scope = routeKey(input.route);
      const slots = groups.get(scope) ?? [];
      slots.push(index);
      groups.set(scope, slots);
      ranks.set(input.id, policy.position);
    }
    for (const slots of groups.values()) {
      const sorted = slots.map(i => inputs[i]).sort((a, b) => ranks.get(a.id)! - ranks.get(b.id)!);
      slots.forEach((slot, index) => { result[slot] = sorted[index]; });
    }
    return result;
  }

  private handoffs(receipt: string): InputRecord[] {
    const id = this.receipt(receipt);
    const rows = this.db.query<{ id: string }, [string]>(`SELECT inputs.id FROM metadata JOIN inputs
      ON inputs.id = substr(metadata.key, length('handoff-source:') + 1)
      WHERE metadata.value = ? AND metadata.key GLOB 'handoff-source:handoff:*'`).all(id);
    return rows.map(row => this.store.input(row.id)!).filter(input => input.target && input.target !== "main"
      && (input.id === `handoff:${id}:lane` || input.id === `handoff:${id}:${input.target}`));
  }

  /** Follow only corrections issued from this run's own final report. A newer
   * job on the same lane cannot supply either authority or acceptance. */
  private review(handoff: InputRecord, lane: Lane): string | { run: InputRecord; report: InputRecord } {
    if (handoff.state !== "done") return handoff.state;
    if (this.store.getMeta(`dispatch-failed:${handoff.id}`)) return "failed";
    const owner = this.store.getMeta(`steering-owner:${handoff.id}`) ?? handoff.id;
    const initial = this.store.input(owner);
    if (!initial || initial.generation !== handoff.generation) return "unknown";
    let run: InputRecord = initial;
    while (true) {
      if (run.target !== lane.id) return "unknown";
      if (run.state !== "done") return run.state;
      if (this.store.getMeta(`dispatch-failed:${run.id}`)) return "failed";
      const report = this.store.input(`report:${run.id}:done`) ?? this.store.input(`report:${run.id}`);
      const source = this.store.getMeta(`handoff-source:${run.id}`) ?? run.id;
      if (report?.target !== "main" || this.store.getMeta(`lane-recovery-input:${report.id}`)
        || this.store.getMeta(`activity-source:${report.id}`) !== source) return "unknown";
      if (this.store.getMeta(`dispatch-failed:${report.id}`)) return "failed";
      const correction: InputRecord | null = report.state === "done" ? this.store.input(`handoff:${report.id}:${lane.id}`) : null;
      if (!correction) {
        if (run.generation !== lane.generation || this.store.latestLaneRun(lane.id)?.id !== run.id) return "unknown";
        return { run, report };
      }
      if (this.store.getMeta(`handoff-source:${correction.id}`) !== report.id) return "unknown";
      run = correction;
    }
  }

  corrects(sourceId: string, originalId: string, laneId: string): boolean {
    const lane = this.store.lane(laneId);
    if (!lane || !sourceId.startsWith("report:") || this.store.ownerSource(sourceId)?.id !== originalId) return false;
    return this.handoffs(originalId).some(handoff => {
      if (handoff.target !== laneId) return false;
      const review = this.review(handoff, lane);
      return typeof review !== "string" && review.report.id === sourceId;
    });
  }

  private blocker(policy: Policy, input: InputRecord): string | null {
    const source = this.deferredSource(input);
    if (source && source.state !== "done") return source.state;
    if (policy.mode === "auto") return null;
    const prior = this.store.input(policy.predecessor_id);
    if (!prior || !this.ordinary(prior) || routeKey(prior.route) !== routeKey(input.route)) return "unknown";
    if (prior.state !== "done") return prior.state;
    const handoffs = this.handoffs(prior.id);
    if (policy.mode === "next_turn") {
      // HEAD may settle immediately after delegation. The named native turn
      // still belongs to its exact handoff, not the newly idle HEAD.
      for (const handoff of handoffs) {
        if (handoff.state !== "done") return handoff.state;
        const owner = this.store.getMeta(`steering-owner:${handoff.id}`);
        const state = owner ? this.store.input(owner)?.state : handoff.state;
        if (state !== "done") return state ?? "unknown";
      }
      return null;
    }
    if (this.store.getMeta(`dispatch-failed:${prior.id}`) === "true") return "failed";
    if (!handoffs.length) return prior.requestId && this.store.getMeta(`dispatch-success:${prior.id}`) === "true" ? null : "unverified";
    for (const handoff of handoffs) {
      const lane = this.store.lane(handoff.target!);
      if (!lane || lane.workState === "cancelled" || lane.workState === "paused") return lane?.workState ?? "unknown";
      const review = this.review(handoff, lane);
      if (typeof review === "string") return review;
      const { run, report } = review;
      if (report.state !== "done") return report.state;
      const checks = this.store.completion;
      const checked = checks.row(lane.id);
      if (lane.workState !== "completed" || checked && (checked.run_id !== run.id || !checks.satisfied(lane.id))) return "unverified";
    }
    return null;
  }

  successLanes(input: InputRecord): Lane[] {
    if (input.target !== "main") return [];
    const policy = this.policy(input.id);
    if (policy?.mode !== "after_success") return [];
    return this.handoffs(policy.predecessor_id).flatMap(handoff => {
      const lane = this.store.lane(handoff.target!);
      return lane && this.store.completion.row(lane.id) ? [lane] : [];
    });
  }

  eligible(input: InputRecord, steering: boolean): boolean {
    const current = this.store.input(input.id);
    if (current?.state !== "pending" || current.target !== input.target) return false;
    if (current.target !== "main") {
      const source = steering && this.store.getMeta(`handoff-source:${current.id}`);
      const origin = source && (this.policy(source) ?? this.policy(`queue-turn:${source}`));
      return !origin || origin.mode === "auto";
    }
    if (this.store.getMeta(`queue-control:${input.id}`) !== null) return false;
    const policy = this.policy(input.id);
    if (!policy) return this.receipt(input.id) === input.id;
    if (steering || !this.ordinary(current) || this.blocker(policy, current)) return false;
    // Let HEAD see fresh owner messages before releasing explicitly queued work.
    // Recheck at submit, never crossing a pending control or internal report.
    const scope = routeKey(current.route);
    for (const other of this.store.inputs("main", "pending")) {
      if (other.id === current.id) continue;
      if (!this.ordinary(other)) {
        if (this.sequence(other.id) > this.sequence(current.id)) break;
        continue;
      }
      if (routeKey(other.route) !== scope) continue;
      const earlier = this.policy(other.id);
      if (!earlier || earlier.position < policy.position && !this.blocker(earlier, other)) return false;
    }
    return true;
  }

  list(source: InputRecord) {
    const scope = routeKey(this.authority(source).route);
    const boundary = this.sequence(source.id);
    const pending = this.order(this.store.inputs("main", "pending")).filter(input => this.sequence(this.receipt(input.id)) < boundary
      && routeKey(input.route) === scope && this.ordinary(input));
    const items = pending.map(input => {
      const policy = this.policy(input.id);
      return { inputId: input.id, sourceId: this.receipt(input.id), mode: policy?.mode ?? "auto", predecessorId: policy?.predecessor_id ?? null,
        blocked: policy ? this.blocker(policy, input) : null, text: input.text };
    });
    // Membership also changes on ordinary admission/submit, without any policy write.
    const version = items.map(item => [item.inputId, this.policy(item.inputId)?.revision ?? 0]);
    const revision = createHash("sha256").update(JSON.stringify(version)).digest().readUIntBE(0, 6);
    const active = new Map<string, string>();
    for (const item of this.store.inputs()) {
      const owner = this.store.ownerSource(item.id);
      if (owner && owner.id !== source.id && routeKey(owner.route) === scope && this.owner(owner)
        && owner.state !== "pending" && this.sequence(owner.id) < boundary) {
        const turn = this.store.input(`queue-turn:${owner.id}`);
        if (!turn || this.deferredSource(turn) && owner.state === "done" && (turn.state === "submitted"
          || turn.state === "done" && (item.id.startsWith("handoff:") || item.id.startsWith("report:"))))
          active.set(turn?.id ?? owner.id, owner.text);
      }
    }
    return { revision, items, predecessors: [...active].map(([inputId, text]) => ({ inputId, text })) };
  }

  private edit(source: InputRecord, inputId: string, expectedRevision: number, apply: (ids: string[]) => void) {
    return this.db.transaction(() => {
      const { revision, items } = this.list(source);
      const ids = items.map(item => item.inputId);
      if (revision !== expectedRevision || !ids.includes(inputId)) throw new Error("Queue changed or item no longer pending");
      apply(ids);
      return this.list(source);
    }).immediate();
  }

  cancel(source: InputRecord, inputId: string, expectedRevision: number) {
    return this.edit(source, inputId, expectedRevision, () => {
      if (!this.store.settle(inputId, "cancelled")) throw new Error("Input is no longer pending");
    });
  }

  move(source: InputRecord, inputId: string, beforeInputId: string, expectedRevision: number) {
    return this.edit(source, inputId, expectedRevision, ids => {
      if (!ids.includes(beforeInputId) || inputId === beforeInputId) throw new Error("Expected two distinct pending items");
      const ordered = this.order(this.store.inputs("main", "pending"));
      const indexes = ordered.flatMap((input, i) => [inputId, beforeInputId].includes(input.id) ? [i] : []);
      if (ordered.slice(indexes[0], indexes[1]).some(input => !this.ordinary(input))) throw new Error("Cannot cross a control or report");
      const positions = ids.map(id => this.policy(id)?.position ?? this.sequence(id));
      ids.splice(ids.indexOf(inputId), 1);
      ids.splice(ids.indexOf(beforeInputId), 0, inputId);
      for (const [i, id] of ids.entries()) {
        const prior = this.policy(id)?.predecessor_id;
        if (prior && ids.indexOf(prior) > i) throw new Error("Cannot overtake a predecessor");
        this.db.query(`INSERT INTO input_dispatch_policy (input_id, position, mode, created_by) VALUES (?, ?, 'auto', ?)
          ON CONFLICT(input_id) DO UPDATE SET position=excluded.position, revision=revision+1, created_by=excluded.created_by`)
          .run(id, positions[i], source.id);
      }
    });
  }

  deferPending(source: InputRecord, inputId: string, predecessorId: string, mode: DeferredMode, expectedRevision: number) {
    if (inputId !== source.id) return this.edit(source, inputId, expectedRevision, ids => {
      if (ids.indexOf(predecessorId) > ids.indexOf(inputId)) throw new Error("Cannot overtake a predecessor");
      this.assign(this.store.input(inputId)!, predecessorId, mode, source.id);
    });
    // The current HEAD turn decides scheduling. Never reset or resubmit its
    // native receipt: one deferred turn points back to the authentic message.
    return this.db.transaction(() => {
      const current = this.authority(source);
      if (current.state !== "submitted") throw new Error("A deferred turn cannot defer itself again");
      const id = `queue-turn:${current.id}`;
      if (this.list(current).revision !== expectedRevision || this.handoffs(current.id).length
        || this.store.getMeta(`direct-verification:${current.id}`)) throw new Error("Queue changed or work already started");
      if (!this.store.input(id)) {
        const { route, messageId, receivedAt, text, attachments } = current;
        this.store.receive({ id, route, messageId, receivedAt, text, attachments }, "main", { [`handoff-source:${id}`]: current.id });
      }
      const pending = this.store.input(id)!;
      if (pending.state !== "pending") throw new Error("Deferred turn already consumed");
      this.assign(pending, predecessorId, mode, current.id);
      return { ...this.list(current), deferredId: id };
    }).immediate();
  }

  private assign(current: InputRecord, predecessorId: string, mode: DeferredMode, sourceId: string) {
    const prior = this.store.input(predecessorId);
    // A strict edge to an older receipt is acyclic even if ranks change afterwards.
    if (!prior || !this.ordinary(prior) || routeKey(current.route) !== routeKey(prior.route)
      || this.sequence(this.receipt(prior.id)) >= this.sequence(this.receipt(current.id))) throw new Error("Expected an earlier owner task in this conversation");
    const old = this.policy(current.id);
    if (old?.mode === mode && this.receipt(old.predecessor_id) === this.receipt(predecessorId)) return;
    if (old && old.mode !== "auto") throw new Error("Cannot replace a dependency");
    this.db.query(`INSERT INTO input_dispatch_policy(input_id, position, predecessor_id, mode, created_by) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(input_id) DO UPDATE SET predecessor_id=excluded.predecessor_id, mode=excluded.mode,
      revision=revision+1, created_by=excluded.created_by`).run(current.id, this.sequence(current.id), predecessorId, mode, sourceId);
  }
}
