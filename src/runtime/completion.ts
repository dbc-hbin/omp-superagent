import { getAgentDir } from "@oh-my-pi/pi-utils";
import { getAgentDbPath } from "@oh-my-pi/pi-utils/dirs";
import type { Config } from "../config/config";
import type { Lane, StorePort } from "../contracts";
import { runCompletionCheck, type CompletionCheck } from "../lane/completion-checks";
import type { CheckRevision, RecordedCheck } from "../storage/completion-checks";

// Read-only work. Each result belongs to the exact run and revision seen before I/O.
export class CompletionVerifier {
  private readonly running = new Map<string, Promise<boolean>>();
  constructor(private readonly store: StorePort, private readonly config: Config, private readonly signal: AbortSignal) {}

  async verify(lane: Lane, fresh = false): Promise<boolean> {
    const row = this.store.completion.row(lane.id);
    if (!row || lane.workState === "cancelled") return false;
    const key = JSON.stringify([lane.id, row.revision, lane.generation, lane.sessionId, lane.workState]);
    const active = this.running.get(key);
    if (active) {
      if (!fresh) return active;
      // A read already in flight can predate the HEAD decision or output.
      await active;
      if (this.store.completion.row(lane.id)?.revision !== row.revision) return false;
      return this.verify(lane);
    }
    const task = this.read(lane, row).finally(() => this.running.delete(key));
    this.running.set(key, task);
    return task;
  }

  get busy() { return this.running.size > 0; }

  private async read(lane: Lane, row: CheckRevision) {
    const run = this.store.input(row.run_id);
    if (!run || run.state !== "done" || run.generation !== lane.generation
      || this.store.getMeta(`dispatch-failed:${run.id}`)) return false;
    const specs = JSON.parse(row.specs) as CompletionCheck[];
    const db = getAgentDbPath();
    const privatePaths = [this.config.stateDir, this.config.path, this.config.path + ".env", getAgentDir(),
      db, db + "-wal", db + "-shm", db + "-journal", lane.sessionFile].filter(Boolean);
    const context = { lane, stateDir: this.config.stateDir, privatePaths,
      evidence: this.store.completion.evidence(run.id, lane.sessionId, specs),
      signal: AbortSignal.any([this.signal, AbortSignal.timeout(30_000)]) };
    // A closed remote Host cannot be reattached to inspect a file. The worker's
    // attestation at acceptance is a point-in-time receipt, not a new read.
    const previous: RecordedCheck[] = row.results ? JSON.parse(row.results) : [];
    const accepted = lane.remote && lane.workState === "completed" ? previous : [];
    const results: RecordedCheck[] = [];
    for (const [index, check] of specs.entries()) {
      if (this.signal.aborted) return false;
      const prior = accepted[index];
      if (prior?.state === "passed" && prior.kind === check.kind && (check.kind === "artifact_exists" || check.kind === "file_sha256")) {
        results.push(prior);
        continue;
      }
      const result = await runCompletionCheck(check, prior?.state === "passed" && prior.origin && check.kind === "git_remote_contains"
        ? { ...context, acceptedOrigin: prior.origin } : context);
      results.push({ ...result, kind: check.kind, checkId: String(index + 1), checkedAt: Date.now() });
    }
    if (this.signal.aborted) return false;
    const current = this.store.lane(lane.id);
    if (current?.workState !== lane.workState || current.generation !== lane.generation || current.sessionId !== lane.sessionId) return false;
    // Reuse the durable observation timer, never a task restart. Back off
    // persistent provider outages without slowing ordinary pending checks.
    let next: number | null = null;
    if (lane.workState === "open") {
      if (results.some(item => item.state === "pending")) next = Date.now() + 60_000;
      else if (results.some(item => item.state === "unknown" && item.retryable)) {
        const repeated = previous.some(item => item.state === "unknown" && item.retryable);
        next = Date.now() + (repeated ? 300_000 : 60_000);
      }
    }
    return this.store.completion.save(row, results, next);
  }
}
