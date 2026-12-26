import { parseIsoTimestamp } from "@oh-my-pi/pi-ai/usage/shared";
import { Type } from "@sinclair/typebox/type";
import { Value } from "@sinclair/typebox/value";
import { dashboardQuota, type QuotaLine } from "../runtime/dashboard";

const usage = Type.Object({
  status: Type.Literal("SUCCESS"),
  command: Type.Object({
    name: Type.Literal("usage"),
    data: Type.Object({ groups: Type.Array(Type.Object({
      name: Type.Optional(Type.String()),
      buckets: Type.Array(Type.Unknown()),
    })) }),
  }),
});
const bucket = Type.Object({
  remaining_fraction: Type.Number({ minimum: 0, maximum: 1 }),
  window: Type.Optional(Type.String()),
  reset_time: Type.Optional(Type.Union([Type.String(), Type.Null()])),
});
const windows = new Map([["weekly", "주간"], ["daily", "일간"], ["monthly", "월간"], ["hourly", "시간당"], ["5h", "5시간"]]);
const resetTime = new Intl.DateTimeFormat("ko-KR", {
  month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZoneName: "short",
});

/** Account quota comes from the native CLI, not ACP token counts or an OMP provider. */
export async function readAgyUsage(cwd: string, env: Record<string, string>, compact: boolean | "dashboard"): Promise<string | null> {
  const executable = Bun.which("agy", { PATH: env.PATH });
  if (!executable) return null;
  const child = Bun.spawn([executable, "usage", "--json"], {
    cwd, env, stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: 8_000, killSignal: "SIGKILL",
  });
  const [stdout, code] = await Promise.all([child.stdout.text(), child.exited]);
  if (code !== 0) throw new Error("AGY usage unavailable");
  const report: unknown = JSON.parse(stdout);
  if (!Value.Check(usage, report)) throw new Error("Unsupported AGY usage response");

  // Never echo response text, descriptions, account details, or unknown labels.
  const limits = report.command.data.groups.flatMap((group, index) => {
    const label = group.name === "Gemini Models" ? "Gemini" : `그룹 ${index + 1}`;
    return group.buckets.map((item, position): QuotaLine => {
      if (!Value.Check(bucket, item)) return { text: `${label} 항목 ${position + 1} 미확인` };
      const period = windows.get(item.window ?? "") ?? `항목 ${position + 1}`;
      const fraction = item.remaining_fraction;
      const percent = fraction > 0 && fraction < 0.001 ? "<0.1" : String(Math.round(fraction * 1000) / 10);
      const at = parseIsoTimestamp(item.reset_time);
      const reset = at === undefined ? "" : compact
        ? `${compact === "dashboard" ? "\n" : " / "}<t:${Math.floor(at / 1000)}:R> 초기화` : ` · ${resetTime.format(at)} 초기화`;
      return { text: `${label} ${period} ${percent}% 남음${reset}`, percent: fraction * 100 };
    });
  });
  if (!limits.length) throw new Error("AGY returned no quota buckets");
  if (!compact) return `AGY 사용량\n\n• ${limits.map(line => line.text).join("\n• ")}`;
  const shown = limits.slice(0, 3);
  if (limits.length > shown.length) shown.push({ text: `외 ${limits.length - shown.length}개 한도` });
  if (compact === "dashboard") return dashboardQuota("AGY", shown);
  return `AGY: ${shown.map(line => line.text).join(" / ")}`;
}
