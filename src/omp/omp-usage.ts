import { createHmac } from "node:crypto";
import { delimiter } from "node:path";
import { isUsageLimitExhausted } from "@oh-my-pi/pi-ai/auth/usage-report";
import { isSpendableResetCredit, resolveUsedFraction, usageReportSchema, type UsageLimit, type UsageReport } from "@oh-my-pi/pi-ai/usage";
import { providerDisplayName } from "@oh-my-pi/pi-catalog/compat/auth";
import { extractProfileFlags } from "@oh-my-pi/pi-coding-agent/cli/profile-bootstrap";
import { describeRedeemOutcome, oneLine, parseResetUsageTarget, resolveResetUsageTarget, toResetSelectorAccounts } from "@oh-my-pi/pi-coding-agent/slash-commands/helpers/reset-usage";
import { bindExhaustedUsageWindows, collapseSharedUsageReports, formatUsageResetWindow } from "@oh-my-pi/pi-coding-agent/session/usage-display";
import { formatKwh, isUsedOnlyAbsoluteAmount } from "@oh-my-pi/pi-coding-agent/slash-commands/helpers/usage-amounts";
import { Type, type Static } from "@sinclair/typebox/type";
import { Value } from "@sinclair/typebox/value";
import { credentialEnvNames, type Config } from "../config/config";
import { dashboardQuota, type QuotaLine } from "../runtime/dashboard";

const scopeIdentityFields = {
  accountId: Type.Optional(Type.Unknown()),
  projectId: Type.Optional(Type.Unknown()),
  orgId: Type.Optional(Type.Unknown()),
};
const identityFields = {
  ...scopeIdentityFields,
  email: Type.Optional(Type.Unknown()),
  orgName: Type.Optional(Type.Unknown()),
};
const identitySchema = Type.Object(identityFields);
const accountSchema = Type.Object({ provider: Type.String(), ...identityFields });
const responseSchema = Type.Object({
  generatedAt: Type.Optional(Type.Number()),
  reports: Type.Array(Type.Unknown()),
  accountsWithoutUsage: Type.Optional(Type.Array(accountSchema)),
  disabledCredentials: Type.Optional(Type.Array(accountSchema)),
});
const number = new Intl.NumberFormat("en-US", { maximumFractionDigits: 1 });
const resetDay = new Intl.DateTimeFormat("ko-KR", { month: "numeric", day: "numeric", weekday: "short" });
const resetTime = new Intl.DateTimeFormat("ko-KR", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const quotaWindows = new Map([["5h", "5시간"], ["24h", "일간"], ["1d", "일간"], ["daily", "일간"],
  ["7d", "주간"], ["weekly", "주간"], ["30d", "월간"], ["monthly", "월간"]]);
const publicMeters = new Map([
  ["All models", "All models"], ["Credits", "Credits"], ["Claude Extra Usage", "Extra Usage"],
  ["Claude 7 Day (Opus)", "Opus"], ["Claude 7 Day (Sonnet)", "Sonnet"], ["Claude 7 Day (Fable)", "Fable"],
]);

function limitLine(limit: UsageLimit, today: string, index: number, compact: boolean | "dashboard" = false): QuotaLine {
  const { amount, label, window } = limit;
  const usedFraction = resolveUsedFraction(limit);
  const exhausted = isUsageLimitExhausted(limit);
  // Native redaction does not cover provider-controlled display labels. Render
  // only known meter categories or a numbered bucket, never provider free text.
  const period = window && quotaWindows.get(window.id);
  const meter = compact === "dashboard" && period && label === "All models" ? undefined : publicMeters.get(label);
  const name = period && meter ? `${period} (${meter})` : period ?? meter ?? `${compact ? "항목" : "사용량 항목"} ${index + 1}`;
  const remaining = amount.remaining ?? (amount.limit !== undefined && amount.used !== undefined
    ? Math.max(0, amount.limit - amount.used) : undefined);
  let fraction = usedFraction === undefined ? undefined : 1 - usedFraction;
  if (fraction === undefined) {
    if (amount.limit !== undefined && amount.limit > 0 && remaining !== undefined) fraction = remaining / amount.limit;
    else if (amount.unit === "percent" && remaining !== undefined) fraction = remaining / 100;
  }
  const parts: string[] = [];
  const format = (value: number) => compact && Math.abs(value) >= 1_000_000 ? value.toExponential(1) : number.format(value);
  const percent = fraction !== undefined && Number.isFinite(fraction) ? Math.max(0, fraction) * 100 : undefined;
  if (percent !== undefined && (!compact || Number.isFinite(percent))) {
    const shown = compact === "dashboard" && percent > 0 && percent < 0.1 ? "<0.1" : format(percent);
    parts.push(`${shown}% 남음`);
  }
  const absolute = (value: number) => amount.unit === "kwh" ? formatKwh(value)
    : amount.unit === "usd" ? `$${value.toFixed(2)}` : `${format(value)} ${amount.unit}`;
  if (amount.used !== undefined && isUsedOnlyAbsoluteAmount(limit)) parts.push(`${absolute(amount.used)} 사용`);
  else if (remaining !== undefined && amount.unit !== "percent" && amount.unit !== "unknown" && (!compact || !parts.length))
    parts.push(`${absolute(remaining)} 남음`);
  if (exhausted) parts.push("한도 도달");
  if (!parts.length) parts.push("남은 한도 미확인");
  if (compact) return { text: `${name} ${parts.join(" · ")}`, percent: Number.isFinite(percent) ? percent : undefined, exhausted };
  const reset = window?.resetsAt === undefined ? undefined : new Date(window.resetsAt);
  if (reset && Number.isFinite(reset.getTime())) {
    const day = reset.toDateString() === today ? "오늘" : resetDay.format(reset);
    const action = window?.resetLabel === "expires" ? "만료"
      : window?.resetLabel === "tick" || window?.resetLabel === "regen" ? "충전" : "초기화";
    parts.push(`${day} ${resetTime.format(reset)} ${action}`);
  }
  return { text: `• ${name}  ${parts.join(" · ")}` };
}

async function runUsageCli(
  config: Config,
  invocation: { readonly args: readonly string[]; readonly timeout?: number; readonly captureReceipt?: boolean },
  environment: NodeJS.ProcessEnv,
) {
  const [executable, ...launchArgs] = config.command;
  if (!executable) throw new Error("No configured OMP executable");
  const { profile, argv } = extractProfileFlags(launchArgs);
  const extensionFlags: string[] = [];
  const env = { ...environment };
  if (invocation.args[0] !== "--help") {
    const { parseArgs } = await import("@oh-my-pi/pi-coding-agent/cli/args");
    const { noExtensions, extensions, hooks, config: overlays, trustedExtensions } = parseArgs(argv);
    if (trustedExtensions?.length) throw new Error("OMP usage does not expose trusted-extension mode");
    // Stock usage loads overlays through PI_CONFIG_FILES. Native Settings
    // applies inherited paths first, then --config paths in argument order.
    if (overlays?.length) {
      if (overlays.some(path => path.includes(delimiter))) throw new Error("OMP usage cannot encode a configured overlay path");
      env.PI_CONFIG_FILES = [env.PI_CONFIG_FILES, ...overlays].filter(Boolean).join(delimiter);
    }
    if (noExtensions) extensionFlags.push("--no-extensions");
    for (const path of [...(extensions ?? []), ...(hooks ?? [])]) extensionFlags.push(`--extension=${path}`);
  }
  for (const name of credentialEnvNames(config)) delete env[name];
  delete env.OMP_SUPERAGENT_GATEWAY_TOKEN;
  const child = Bun.spawn([executable, ...(profile ? [`--profile=${profile}`] : []), "usage", ...invocation.args, ...extensionFlags], {
    cwd: config.headCwd, env, stdin: "ignore", stdout: "pipe", stderr: invocation.captureReceipt ? "pipe" : "ignore",
    timeout: invocation.timeout ?? 30_000, killSignal: "SIGKILL",
  });
  const [stdout, code, stderr] = await Promise.all([new Response(child.stdout).text(), child.exited,
    child.stderr ? new Response(child.stderr).text() : ""]);
  return { stdout, code, stderr };
}

function usageAccountLabel(
  identity: Static<typeof identitySchema> | undefined,
  limits: readonly UsageLimit[] = [],
): string {
  // Accept only short OMP redaction masks, not raw emails, markup or provider diagnostics.
  const mask = (value: unknown) => typeof value === "string"
    && /^[\p{L}\p{M}\p{N} ._+-]{1,12}\*(?:[\p{L}\p{M}\p{N} ._+-]{1,12}\*)?$/u.test(value)
    ? value.replaceAll("*", "…") : undefined;
  const scopeMask = (key: keyof typeof scopeIdentityFields) => {
    const scoped = new Set(limits.map(limit => limit.scope?.[key]).filter(value => value != null));
    return scoped.size === 1 ? mask(scoped.values().next().value) : undefined;
  };
  const name = mask(identity?.email) ?? mask(identity?.accountId) ?? mask(identity?.projectId)
    ?? scopeMask("accountId") ?? scopeMask("projectId");
  const organization = mask(identity?.orgName) ?? mask(identity?.orgId) ?? scopeMask("orgId");
  return [name, organization === name ? undefined : organization].filter(Boolean).join(" / ");
}

/** Use the configured stock OMP's profile and publish only the quota projection. */
export async function readOmpUsage(
  config: Config,
  environment: NodeJS.ProcessEnv = process.env,
  options: { readonly compact?: boolean | "dashboard"; readonly timeoutMs?: number } = {},
): Promise<string> {
  const { stdout, code } = await runUsageCli(config, { args: ["--json", "--redact"], timeout: options.timeoutMs }, environment);
  if (code !== 0) throw new Error(`OMP usage exited with code ${code}`);
  const response = usageJson(stdout);
  if (!Value.Check(responseSchema, response)) throw new Error("Unsupported OMP usage response");
  if (!response.reports.every((report): report is UsageReport => usageReportSchema.allows(report)))
    throw new Error("Unsupported OMP usage report");

  const today = new Date(response.generatedAt ?? Date.now()).toDateString();
  const accounts = new Map<string, { readonly label: string; readonly lines: readonly QuotaLine[] }[]>();
  const addAccount = (provider: string, label: string, lines: QuotaLine[]) => {
    const entries = accounts.get(provider) ?? [];
    entries.push({ label, lines });
    accounts.set(provider, entries);
  };
  const unknown = { text: options.compact ? "남은 한도 미확인" : "• 남은 한도 미확인" };
  const reports = collapseSharedUsageReports(response.reports);
  for (const [index, report] of reports.entries()) {
    const limits = options.compact ? report.limits.slice(0, 2) : report.limits;
    // The aggregate binder treats 100% warnings as blockers. Only supply real
    // blockers, and keep Codex's independent chat and Spark meters separate.
    const blockers = report.limits.filter(isUsageLimitExhausted).map(limit => ({ ...limit, status: "exhausted" as const }));
    const lines = limits.length ? limits.map((limit, index) => {
      const pool = report.provider === "openai-codex" ? blockers.filter(b => b.scope.tier === limit.scope.tier) : blockers;
      const effective = pool.length && !isUsageLimitExhausted(limit)
        ? bindExhaustedUsageWindows([{ ...report, limits: [limit, ...pool] }])[0].limits[0] : limit;
      return limitLine(effective, today, index, options.compact);
    }) : [unknown];
    if (limits.length < report.limits.length) lines.push({ text: `외 ${report.limits.length - limits.length}개 한도` });
    addAccount(report.provider, usageAccountLabel(report.metadata, response.reports[index].limits), lines);
  }
  for (const account of response.accountsWithoutUsage ?? []) {
    addAccount(account.provider, usageAccountLabel(account), [unknown]);
  }
  for (const account of response.disabledCredentials ?? []) {
    addAccount(account.provider, usageAccountLabel(account), [{ text: options.compact ? "계정 비활성화됨" : "• 계정 비활성화됨" }]);
  }
  if (!accounts.size) {
    const empty = "보고된 계정 한도가 없습니다.";
    if (options.compact === "dashboard") return dashboardQuota("OMP", [{ text: empty }]);
    return options.compact ? empty : `OMP 사용량\n\n설정된 OMP 프로필에서 ${empty}`;
  }
  const sections = [...accounts].flatMap(([provider, entries], providerIndex) => {
    const name = provider === "openai-codex" ? "Codex" : provider === "anthropic" ? "Claude"
      : /^[a-z0-9][a-z0-9_-]{0,63}$/i.test(provider) ? provider : `OMP 제공자 ${providerIndex + 1}`;
    return entries.map(({ label, lines }, index) => {
      const title = [name, entries.length > 1 ? `계정 ${index + 1}` : "", label].filter(Boolean).join(" · ");
      if (options.compact === "dashboard") return dashboardQuota(title, lines);
      const text = lines.map(line => line.text);
      return options.compact ? `${title}: ${text.join(" / ")}` : [title, ...text].join("\n");
    });
  });
  if (options.compact) {
    const visible = sections.slice(0, 6);
    const separator = options.compact === "dashboard" ? "\n\n" : "\n";
    while (visible.join(separator).length > 850) visible.pop();
    const omitted = sections.length - visible.length;
    if (omitted) visible.push(`외 ${omitted}개 계정`);
    return visible.join(separator);
  }
  return `OMP 사용량 · ${resetTime.resolvedOptions().timeZone}\n\n${sections.join("\n\n")}`;
}

function usageJson(stdout: string): unknown {
  try { return JSON.parse(stdout); }
  catch { throw new Error("Invalid JSON from OMP usage"); }
}

function resetNameHint(value: string | undefined): string | undefined {
  // Show at most two letters or numbers, and never the whole name or email.
  const characters = Array.from(value?.trim() ?? "");
  const prefix = characters.slice(0, Math.min(2, characters.length - 1)).join("");
  return /^[\p{L}\p{N}]{1,2}$/u.test(prefix) ? `${prefix}…` : undefined;
}

const count = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const resetProviders = new Map([["openai-codex", "Codex"], ["anthropic", "Claude"], ["stencil", "Stencil"]]);
const resetAccountsSchema = Type.Object({
  accounts: Type.Array(Type.Object({
    provider: Type.Union([...resetProviders.keys()].map(id => Type.Literal(id))),
    credentialId: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
    availableCount: count,
    redeemableCount: count,
    nextCreditId: Type.Optional(Type.String()),
    accountId: Type.Optional(Type.String()),
    email: Type.Optional(Type.String()),
    orgId: Type.Optional(Type.String()),
    orgName: Type.Optional(Type.String()),
    error: Type.Optional(Type.String()),
    credits: Type.Array(Type.Object({
      id: Type.String({ pattern: "^\\S(?:[^\\x00-\\x1f]*\\S)?$" }),
      clears: Type.Optional(Type.Array(Type.String())),
      usable: Type.Optional(Type.Boolean()),
      remainingCount: Type.Optional(count),
      title: Type.Optional(Type.String()),
      status: Type.Optional(Type.String()),
      expiresAt: Type.Optional(Type.String()),
    })),
  })),
});

type ResetIdentity = Readonly<{ account?: string; email?: string; organization?: string }>;

export interface OmpResetAccount {
  /** The public CLI's exact provider and local credential row selector, not a provider identity. */
  readonly target: string;
  readonly label: string;
  readonly availableCount: number;
  readonly redeemableCount: number;
  readonly unavailable: boolean;
  /** Stable across credential row replacement; never contains a printable account ID. */
  readonly identity: ResetIdentity | null;
  /** Only label and offer go to the persisted picker. The CLI credit ID stays in memory. */
  readonly choices: readonly { label: string; offer: string; creditId?: string }[];
}

export class OmpResetUnsupported extends Error {}

export function couldMatchResetAccount(
  previous: Pick<OmpResetAccount, "target" | "identity">,
  current: Pick<OmpResetAccount, "target" | "identity">,
): boolean {
  if (previous.target === current.target) return true;
  const provider = previous.target.split("/", 1)[0];
  if (current.target.split("/", 1)[0] !== provider) return false;
  const a = previous.identity;
  const b = current.identity;
  if (!a || !b) return true;
  if (a.organization && b.organization && a.organization !== b.organization) return false;
  if (a.email && b.email && a.email === b.email) return true;
  // Codex can share an upstream account lock across logins in a workspace.
  if (a.account && b.account) return a.account === b.account;
  if (a.email && b.email) return false;
  // No overlapping fields that separate these accounts. Hold rather than
  // spending again on a possible re-login with more or less identity metadata.
  return true;
}

/** Inspect the public installed CLI, not the SDK pin; a quota report is not a reset balance. */
export async function listOmpUsageResets(
  config: Config, identityKey: string, environment: NodeJS.ProcessEnv = process.env,
): Promise<readonly OmpResetAccount[]> {
  const help = await runUsageCli(config, { args: ["--help"] }, environment);
  if (help.code !== 0) throw new Error("OMP usage help unavailable");
  if (!/\busage\s+\[ACTION\]\s+\[TARGET\]/.test(help.stdout) ||
    !/\busage reset\s+(?:codex|openai-codex|anthropic|claude)\/\d+\b/.test(help.stdout))
    throw new OmpResetUnsupported("Installed OMP does not advertise exact-account usage reset");
  // Native redaction aliases depend on which other accounts are present. Derive
  // the stable fence from native identities in memory before returning any rows.
  const { stdout, code } = await runUsageCli(config, { args: ["reset", "--json"] }, environment);
  if (code !== 0) throw new Error("OMP saved resets unavailable");
  const result = usageJson(stdout);
  if (!Value.Check(resetAccountsSchema, result)) throw new Error("Unsupported OMP saved reset response");
  const seen = new Set<string>();
  const namedCredit = help.stdout.includes(":<credit id>");
  const fingerprint = (values: readonly unknown[]) => createHmac("sha256", identityKey)
    .update(JSON.stringify(values)).digest("hex");
  return result.accounts.map(row => {
    const target = `${row.provider}/${row.credentialId}`;
    if (seen.has(target) || row.redeemableCount > row.availableCount) throw new Error("Inconsistent OMP saved reset response");
    seen.add(target);
    const hashAlias = (kind: string, value?: string) => {
      const normalized = value?.trim().toLowerCase();
      return normalized ? fingerprint([row.provider, kind, normalized]) : undefined;
    };
    const identity = (row.accountId ?? row.email)?.trim() ? {
      account: hashAlias("account", row.accountId),
      email: hashAlias("email", row.email),
      organization: hashAlias("organization", row.orgId),
    } : null;
    const name = resetNameHint(row.email?.split("@", 1)[0]) ?? resetNameHint(row.orgName);
    const label = [resetProviders.get(row.provider), `계정 #${row.credentialId}`, name].filter(Boolean).join(" · ");
    const credits = row.credits;
    if (new Set(credits.map(c => c.id)).size !== credits.length) throw new Error("Duplicate OMP reset credit");
    const inventory = fingerprint([identity, row.nextCreditId, row.availableCount, row.redeemableCount,
      credits.map(c => JSON.stringify([c.id, c.status, c.expiresAt, c.usable, c.remainingCount, c.clears])).sort()]);
    const choices = toResetSelectorAccounts([{ ...row, active: false }]).flatMap((entry, index) => {
      if (!entry.redeemableCount || entry.error) return [];
      if (!entry.creditLine) return [{ label, offer: inventory }];
      const { creditId } = entry.target;
      if (!namedCredit || !creditId || !entry.credit || !isSpendableResetCredit(entry.credit)) return [];
      const windows = entry.credit.clears?.map(id => {
        const scope = formatUsageResetWindow(id);
        return scope !== id ? scope : quotaWindows.get(id.replace(/^(stencil|openai-codex):/, "")) ?? "기타 한도";
      });
      return [{ label: `${label} · #${index + 1} ${windows?.join(" + ") || "기본 한도"}`,
        offer: fingerprint([inventory, creditId]), creditId }];
    });
    return {
      target, label, choices, identity,
      availableCount: row.availableCount,
      redeemableCount: row.redeemableCount,
      // Native refuses to spend without an account identity for its cross-process fence.
      unavailable: row.error !== undefined || row.redeemableCount > 0 && (!identity || !choices.length),
    };
  });
}

/** Only the caller's already durably claimed confirmation can invoke this one-shot CLI. */
export async function redeemOmpUsageReset(
  config: Config, account: { target: string; creditId?: string }, environment: NodeJS.ProcessEnv = process.env,
): Promise<"reset" | "refused" | "unconfirmed"> {
  const [provider, id] = account.target.split("/");
  const selector = account.creditId === undefined ? account.target : `${account.target}:${account.creditId}`;
  const parsed = parseResetUsageTarget(selector, "omp usage reset");
  if ("error" in parsed || parsed.provider !== provider || !/^[1-9]\d*$/.test(id) || parsed.account !== id
    || parsed.creditId !== account.creditId || selector.includes("\0"))
    throw new Error("Invalid exact OMP saved reset target");
  // Native lists, takes the provider/account fence, then attempts one spend.
  // Its mutating form has a human receipt, not a JSON response body.
  const { stdout, stderr, code } = await runUsageCli(config, {
    args: ["reset", selector, "--redact"], timeout: 60_000, captureReceipt: true,
  }, environment);
  const labels = [providerDisplayName(provider), resetProviders.get(provider)];
  if (code === 0) {
    const receipt = /^Reset applied for .+ \(([^()]+)\) — .+\.$/.exec(stdout.trim());
    return receipt && labels.includes(receipt[1]) ? "reset" : "unconfirmed";
  }
  if (code === 1 && !stdout) {
    const line = stderr.replace(/\x1b\[[\d;]*m/g, "").trim();
    const missing = resolveResetUsageTarget([], selector, "omp usage reset");
    if ("error" in missing && line === missing.error) return "refused";
    // Split at the first native boundary before examining the reason.
    // Unconfirmed receipts may carry arbitrary provider text after it.
    const boundary = /^.{1,400}? (?:\(([^()]+)\)|\[([^\]]+)\]): /.exec(line);
    if (boundary && labels.includes(boundary[1] ?? boundary[2])) {
      const reason = line.slice(boundary[0].length);
      if (boundary[1]) {
        const refused = ["nothing_to_reset", "no_credit", "already_redeemed", "credit_list_failed", "plan_inactive",
          "reset_requires_login", "account_unavailable", "offer_changed", "credit_choice_required"];
        if (refused.some(code => describeRedeemOutcome({ ok: false, code }, "") === `: ${reason}`)
          || reason.startsWith("no saved resets available to spend — ") && reason.endsWith(".")
          || describeRedeemOutcome({ ok: false, code: "offer_changed", creditId: account.creditId }, "") === `: ${reason}`
          || reason === "the reset offer changed — nothing was spent; reopen /usage reset."
          || /^another omp process (?:spent a saved reset on this account .+ ago, so this one was not spent\. Check `omp usage` before spending another|started spending a saved reset on this account .+ ago, so nothing was spent\. Try again in a minute)\.$/.test(reason))
          return "refused";
      } else {
        // Only resolveResetUsageTarget uses the bracketed, pre-spend account label.
        const credit = account.creditId && oneLine(account.creditId);
        if (/^(?:saved resets unavailable \(.+\), so nothing was spent|no saved resets usable right now(?: \(.+\))?)\.$/.test(reason)
          || reason.startsWith("this account holds saved resets that clear different limits, so name the one to spend. Nothing was spent.\n")
          || credit && (reason.startsWith('no saved reset "' + credit + '" on this account')
            && reason.endsWith(", so nothing was spent. List them with `omp usage reset`.")
            || reason.startsWith(credit + " ") && / is not usable right now(?: \(.+\))?, so nothing was spent\.$/.test(reason)
            || provider === "anthropic" && reason.startsWith("Claude offers ") && reason.includes(credit) && reason.endsWith(". Nothing was spent.")))
          return "refused";
      }
    }
  }
  return "unconfirmed";
}
