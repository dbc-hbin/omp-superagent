import type { CronJobs } from "../cron/cron-jobs";
import { describeCronSchedule } from "../cron/cron-schedule";

type Worker = { readonly state: string; readonly model: string; readonly signal?: "ok" | "wait" | "alert" };
const lights = { ok: "🟢", wait: "🟡", alert: "🔴", unknown: "⚪" };
type Job = ReturnType<CronJobs["snapshot"]>[number];
const jobStates: Record<Job["state"], string> = {
  disabled: "사용 중지", removed: "삭제됨", unresolved: "실행 확인 필요", paused: "일시정지",
  "head-stopped": "HEAD 정지로 보류", "lane-held": "레인 보류", "restart-held": "재시작 대기", finished: "다음 예약 없음", scheduled: "예약됨",
};

// Stored titles are display data, not Markdown or a second card specification.
function label(value: string, maximum: number): string {
  const text = value.replace(/[\s\p{Cc}\p{Cf}]+/gu, " ").replace(/[\\`*_~|\[\]<>]/g, "").trim();
  return shorten(text, maximum);
}

function shorten(text: string, maximum: number): string {
  const bounded = Array.from(text).slice(0, maximum).join("");
  return bounded + (bounded.length < text.length ? "…" : "");
}

function rows(lines: readonly string[], total: number, empty: string, limit = 6): string {
  const shown: string[] = [];
  for (const line of lines.slice(0, limit)) {
    if ([...shown, line].join("\n\n").length > 990) break;
    shown.push(line);
  }
  if (total > shown.length) shown.push(`외 ${total - shown.length}개`);
  return shown.join("\n\n") || empty;
}

// Only decorate the already redacted compact report. Do not infer a percentage
// for an unknown quota, or combine different windows into a single allowance.
function quotas(report: string): string {
  const lines = report.split("\n").map(line => {
    const split = line.indexOf(": ");
    if (split < 0) return line.startsWith("외 ") ? line : `${lights.unknown} ${line}`;
    const provider = line.slice(0, split);
    const details = line.slice(split + 2).replaceAll(" (All models)", "");
    let minimum = Infinity;
    const meters = details.replaceAll(" / ", "\n").replace(/(?<![\w.+-])<?(\d[\d,]*(?:\.\d+)?)% 남음/g, (text, value: string) => {
      const percent = Number(value.replaceAll(",", ""));
      minimum = Math.min(minimum, percent);
      const filled = Math.min(8, Math.round(percent * 8 / 100));
      return `\`${"▰".repeat(filled)}${"▱".repeat(8 - filled)}\` ${text}`;
    });
    const light = details.includes("한도 도달") || minimum === 0 ? lights.alert
      : minimum <= 20 ? lights.wait : minimum < Infinity ? lights.ok : lights.unknown;
    return `${light} **${provider}**\n${meters}`;
  });
  // Drop whole meters, never a partial Markdown span or a misleading fraction.
  // OMP already caps accounts at six; AGY has its own quota windows.
  return rows(lines, lines.length, "남은 한도 미확인", lines.length);
}

function scheduled(jobs: readonly Job[] | null, once: boolean): string {
  if (!jobs) return `${lights.unknown} 예약 정보를 조회할 수 없습니다.`;
  const selected = jobs.filter(job => (job.schedule.kind === "once") === once)
    .sort((a, b) => (a.nextAt ?? Infinity) - (b.nextAt ?? Infinity));
  return rows(selected.map(job => {
    const running = job.lastRun === "pending" ? "실행 대기" : job.lastRun === "submitted" ? "실행 중"
      : job.lastRun === "uncertain" || job.lastRun === "missing" ? "실행 확인 필요" : "";
    const state = running && job.state === "finished" ? running : [...new Set([jobStates[job.state], running].filter(Boolean))].join(" · ");
    const next = job.nextAt === null ? "" : `<t:${Math.floor(job.nextAt / 1000)}:R>`;
    const schedule = once ? "" : shorten(describeCronSchedule(job.schedule), 120);
    const light = job.state === "unresolved" || job.lastRun === "uncertain" || job.lastRun === "missing" ? lights.alert
      : job.state === "paused" || job.state === "head-stopped" || job.state === "lane-held" || job.state === "restart-held" || job.lastRun === "pending" ? lights.wait
      : job.state === "scheduled" || job.lastRun === "submitted" ? lights.ok : lights.unknown;
    const timing = [next && `예정 ${next}`, schedule && `\`${schedule}\``].filter(Boolean).join(" · ");
    return `${light} **${label(job.label, 46) || "작업"}** · ${state}${timing ? `\n${timing}` : ""}`;
  }), selected.length, once ? "예정된 작업 없음" : "등록된 크론잡 없음");
}

/** Presentation only; the native Discord adapter owns the persistent board. */
export function renderDashboard(input: {
  readonly head: Worker;
  readonly lanes: readonly (Worker & { readonly title: string })[];
  readonly laneCount: number;
  readonly usage: string;
  readonly jobs: readonly Job[] | null;
}): string {
  const { head } = input;
  const fields = [
    { label: "HEAD", value: `${lights[head.signal ?? "unknown"]} **${head.state}**\n\`${label(head.model, 160)}\`` },
    { label: `레인 (${input.laneCount})`, value: rows(input.lanes.map(lane =>
      `${lights[lane.signal ?? "unknown"]} **${label(lane.title, 42) || "레인"}**\n${lane.state}\n\`${label(lane.model, 92)}\``),
      input.laneCount, "진행 중이거나 확인이 필요한 레인 없음") },
    { label: "남은 사용량", value: quotas(input.usage) },
    { label: "예약 작업", value: scheduled(input.jobs, true) },
    { label: "크론잡", value: scheduled(input.jobs, false) },
  ];
  const description = "30초마다 자동 갱신 · 한도 조회 5분 간격";
  const children = fields.map((_, index) => `field${index}`);
  return "```card\n" + JSON.stringify({ root: "dashboard", elements: {
    dashboard: { type: "Card", props: { title: "dashboard", description, color: "#5865F2" }, children },
    ...Object.fromEntries(fields.map((field, index) => [`field${index}`, { type: "Field", props: field }])),
  } }) + "\n```";
}
