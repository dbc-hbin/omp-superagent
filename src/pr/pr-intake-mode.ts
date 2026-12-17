import { normalizeIntakeRepository } from "../cron/cron-pr-intake";

export const prModeEffects = {
  review: "static review and a bounded GitHub PR comment",
  fix: "static review, a bounded GitHub PR comment, and an eligible safe fix commit",
  merge: "static review, a bounded GitHub PR comment, an eligible safe fix commit, and a verified final re-review, CI check, and merge",
} as const;

export type PrIntakeMode = keyof typeof prModeEffects;

type ModeCommand = { readonly target: string; readonly mode: PrIntakeMode };

const lineBreak = /[\r\n\u2028\u2029]/u;
const jobId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;

export function prModeTarget(selector: string): string | null {
  return jobId.test(selector) ? selector.toLowerCase() : normalizeIntakeRepository(selector);
}

export function parsePrModeControl(argument: string): ModeCommand | null {
  if (lineBreak.test(argument)) return null;
  const match = /^pr-mode\s+(\S+)\s+(review|fix|merge)$/u.exec(argument.trim());
  const [, selector, mode] = match ?? [];
  if (!selector || mode !== "review" && mode !== "fix" && mode !== "merge") return null;
  const target = prModeTarget(selector);
  return target ? { target, mode } : null;
}
