import type { Database } from "bun:sqlite";
import { isDeepStrictEqual } from "node:util";
import type { InputRecord, StorePort } from "../contracts";
import type { CompletionCheck, CheckResult } from "../lane/completion-checks";
import type { LaneEvidence } from "../lane/lane-report";

// A plan belongs to an admission. Only submission advances the task revision;
// cancelling a queued amendment must not invalidate the running task's evidence.
export const completionSchema = `
  CREATE TABLE IF NOT EXISTS completion_checks (
    lane_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, run_id TEXT NOT NULL UNIQUE,
    specs TEXT NOT NULL, results TEXT, next_check INTEGER
  );
  CREATE INDEX IF NOT EXISTS checks_due ON completion_checks(next_check) WHERE next_check IS NOT NULL;
`;

export type CheckRevision = { lane_id: string; revision: number; run_id: string; specs: string; results: string | null };
export type RecordedCheck = CheckResult & { checkId: string; kind: CompletionCheck["kind"]; checkedAt: number };
const planKey = (id: string) => `completion-plan:${id}`;
const unaccepted = "[작업 상태] 전체 작업은 아직 완료로 승인되지 않았습니다. 개별 검증 통과는 전체 완료를 뜻하지 않습니다.\n[HEAD 보고]\n";
const scheduled = `FROM completion_checks c JOIN lanes l ON l.id=c.lane_id
  JOIN inputs i ON i.id=c.run_id AND i.generation=l.generation
  WHERE json_extract(l.data,'$.workState')='open' AND i.state='done'`;

export class CompletionChecks {
  constructor(private readonly db: Database, private readonly store: StorePort) {}

  plan(id: string, checks: CompletionCheck[] | undefined, replay: boolean): void {
    const previous = this.store.getMeta(planKey(id));
    if (replay || previous !== null) {
      if (!isDeepStrictEqual(previous === null ? undefined : JSON.parse(previous), checks))
        throw new Error("A replay cannot change completion criteria");
    } else if (checks !== undefined) this.store.setMeta(planKey(id), JSON.stringify(checks));
  }

  begin(laneId: string, id: string, run: string): void {
    const plan = this.store.getMeta(planKey(id));
    const previous = this.row(laneId);
    const specs = plan ?? previous?.specs;
    if (specs === undefined) return;
    if (previous && previous.run_id !== run) {
      // Late HEAD reports must not turn an older failed check into a success
      // after a new run takes ownership of this lane's current criteria.
      this.store.setMeta(`completion-previous:${previous.run_id}`, this.summary(laneId));
    }
    // Keep the revision counter when clearing criteria. Reusing revision 1
    // would let an old check promise match an unrelated later plan.
    const applied = this.db.query<{ revision: number }, [string, string, string]>(`
      INSERT INTO completion_checks(lane_id,revision,run_id,specs) VALUES (?,1,?,?)
      ON CONFLICT(lane_id) DO UPDATE SET revision=revision+1,run_id=excluded.run_id,
        specs=excluded.specs,results=NULL,next_check=NULL RETURNING revision`).get(laneId, run, specs)!;
    if (plan !== null) this.store.setMeta(`completion-applied:${id}`, String(applied.revision));
  }

  row(laneId: string) {
    return this.db.query<CheckRevision, [string]>("SELECT * FROM completion_checks WHERE lane_id=? AND specs!='[]'").get(laneId);
  }

  report(id: string) {
    if (!id.startsWith("report:")) return null;
    const run = id.slice(7).replace(/:done$/, "");
    return this.db.query<CheckRevision, [string]>("SELECT * FROM completion_checks WHERE run_id=? AND specs!='[]'").get(run);
  }

  due(now: number) {
    return this.db.query<CheckRevision, [number]>(`SELECT c.* ${scheduled} AND next_check<=? ORDER BY next_check LIMIT 8`).all(now);
  }

  hasScheduledWork() {
    return !!this.db.query(`SELECT 1 ${scheduled} AND next_check IS NOT NULL LIMIT 1`).get();
  }

  // A failed proof never becomes a success claim, even if a reviewing model says otherwise.
  answer(sourceId: string, text: string): string {
    if (!sourceId.startsWith("report:")) return text;
    const row = this.report(sourceId);
    if (!row) {
      const previous = this.store.getMeta(`completion-previous:${sourceId.slice(7).replace(/:done$/, "")}`);
      return previous ? "이전 실행의 검증 기록입니다. 현재 작업의 완료를 뜻하지 않습니다.\n" + previous : text;
    }
    const state = this.store.lane(row.lane_id)?.workState;
    if (state === "cancelled") return "취소된 작업입니다. 완료로 처리하지 않았습니다.";
    if (this.store.input(row.run_id)?.state === "done" && !this.satisfied(row.lane_id))
      return "작업 실행은 종료됐지만 완료 조건을 모두 확인하지 못했습니다.\n" + this.summary(row.lane_id);
    // Settlement and delivery both project the authoritative state. Keep
    // HEAD's own wording intact, including any exact promised sentence.
    const report = text.startsWith(unaccepted) ? text.slice(unaccepted.length) : text;
    return state === "completed" || !report.trim() ? report : unaccepted + report;
  }

  results(laneId: string): RecordedCheck[] {
    const row = this.row(laneId);
    if (!row) return [];
    if (row.results) return JSON.parse(row.results);
    return (JSON.parse(row.specs) as CompletionCheck[]).map(({ kind }, index) => ({
      checkId: String(index + 1), kind, state: "pending", reason: "Awaiting verification", checkedAt: 0,
    }));
  }

  satisfied(laneId: string) {
    const row = this.row(laneId);
    if (!row) return true;
    const run = this.store.input(row.run_id);
    return run?.state === "done" && run.generation === this.store.lane(laneId)?.generation
      && !this.store.getMeta(`dispatch-failed:${run.id}`) && this.results(laneId).every(item => item.state === "passed");
  }

  recordToolEvidence(input: InputRecord, session: string, evidence: readonly LaneEvidence[]) {
    if (!input.target || !this.row(input.target)) return;
    for (const item of evidence) if (item.kind === "tool")
      this.store.setMeta(`check-tool:${JSON.stringify([input.id, session, item.ref])}`, item.fingerprint);
  }

  evidence(run: string, session: string | null, specs: CompletionCheck[]): LaneEvidence[] {
    return specs.flatMap((check): LaneEvidence[] => {
      if (check.kind !== "native_tool_success" || !session) return [];
      const fingerprint = this.store.getMeta(`check-tool:${JSON.stringify([run, session, check.toolCallId])}`);
      return fingerprint ? [{ kind: "tool", ref: check.toolCallId, fingerprint }] : [];
    });
  }

  save(row: CheckRevision, results: RecordedCheck[], next: number | null) {
    return this.db.query(`UPDATE completion_checks SET results=?,next_check=?
      WHERE lane_id=? AND revision=? AND run_id=?`).run(JSON.stringify(results), next, row.lane_id, row.revision, row.run_id).changes === 1;
  }

  summary(laneId: string): string {
    const rows = this.results(laneId);
    if (!rows.length) return "";
    const labels = { passed: "확인", failed: "불일치", pending: "대기", unknown: "확인 불가" };
    const names = { github_merged: "PR 병합", github_ci: "필수 CI", github_issue_closed: "이슈 종료",
      git_remote_contains: "원격 커밋 반영", npm_published: "npm 버전 게시", file_sha256: "파일 해시",
      artifact_exists: "결과 파일", native_tool_success: "도구 실행 성공" };
    return rows.map(r => `${r.checkId}. ${names[r.kind]}: ${labels[r.state]}`).join("\n");
  }
}
