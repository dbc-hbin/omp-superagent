import type { Platform } from "../contracts";
import type { CronJobs } from "../cron/cron-jobs";
import { describeCronSchedule } from "../cron/cron-schedule";

type Worker = { readonly state: string; readonly model: string };
type Job = ReturnType<CronJobs["snapshot"]>[number];
const clock = new Intl.DateTimeFormat("ko-KR", {
  month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZoneName: "short",
});
const jobStates: Record<Job["state"], string> = {
  disabled: "사용 중지", removed: "삭제됨", unresolved: "실행 확인 필요", paused: "일시정지",
  "head-stopped": "HEAD 정지로 보류", "restart-held": "재시작 대기", finished: "다음 예약 없음", scheduled: "예약됨",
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

function rows(lines: readonly string[], total = lines.length): string {
  const shown: string[] = [];
  for (const line of lines.slice(0, 6)) {
    if ([...shown, line].join("\n").length > 920) break;
    shown.push(line);
  }
  if (total > shown.length) shown.push(`외 ${total - shown.length}개`);
  return shown.join("\n") || "없음";
}

function scheduled(jobs: readonly Job[] | null, once: boolean, platform: Platform): string {
  if (!jobs) return "예약 정보를 조회할 수 없습니다.";
  const selected = jobs.filter(job => (job.schedule.kind === "once") === once)
    .sort((a, b) => (a.nextAt ?? Infinity) - (b.nextAt ?? Infinity));
  return rows(selected.map(job => {
    const running = job.lastRun === "pending" ? "실행 대기" : job.lastRun === "submitted" ? "실행 중"
      : job.lastRun === "uncertain" || job.lastRun === "missing" ? "실행 확인 필요" : "";
    const state = running && job.state === "finished" ? running : [...new Set([jobStates[job.state], running].filter(Boolean))].join(" · ");
    const next = job.nextAt === null ? "" : platform === "discord" ? `<t:${Math.floor(job.nextAt / 1000)}:R>` : clock.format(job.nextAt);
    const schedule = once ? "" : shorten(describeCronSchedule(job.schedule), 120);
    return `• ${label(job.label, 46)} — ${state}\n  ${[next && `예정 ${next}`, schedule && `\`${schedule}\``].filter(Boolean).join(" · ")}`.trimEnd();
  }));
}

/** One bounded message from existing runtime observations; no refresh loop or new state owner. */
export function renderDashboard(input: {
  readonly platform: Platform;
  readonly head: Worker;
  readonly lanes: readonly (Worker & { readonly title: string })[];
  readonly laneCount: number;
  readonly laneScope: string;
  readonly usage: string;
  readonly jobs: readonly Job[] | null;
  readonly now?: number;
}): string {
  const { platform, head } = input;
  const prefix = platform === "slack" ? "!" : "/";
  const fields = [
    { label: "HEAD", value: `${head.state}\n${label(head.model, 160)}` },
    { label: `레인 · ${input.laneScope} (${input.laneCount})`, value: rows(input.lanes.map(lane =>
      `• ${label(lane.title, 42)} — ${lane.state}\n  ${label(lane.model, 92)}`), input.laneCount) },
    { label: "남은 사용량", value: input.usage },
    { label: "예약 작업 · 이 대화", value: scheduled(input.jobs, true, platform) },
    { label: "크론잡 · 이 대화", value: scheduled(input.jobs, false, platform) },
  ];
  const description = `${clock.format(input.now ?? Date.now())} · 런타임 관측 기준\n`
    + `갱신 ${prefix}dashboard · 한도 ${prefix}usage · 예약 상세 ${prefix}cron list`;
  if (platform !== "discord" && platform !== "slack")
    return ["dashboard", description, ...fields.map(field => `${field.label}\n${field.value}`)].join("\n\n");
  const children = fields.map((_, index) => `field${index}`);
  return "```card\n" + JSON.stringify({ root: "dashboard", elements: {
    dashboard: { type: "Card", props: { title: "dashboard", description, color: "#5865F2" }, children },
    ...Object.fromEntries(fields.map((field, index) => [`field${index}`, { type: "Field", props: field }])),
  } }) + "\n```";
}
