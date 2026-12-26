import { USAGE_REPORT_TTL_MS } from "@oh-my-pi/pi-ai/auth/sqlite-credential-store";
import { oauthAccountKey } from "@oh-my-pi/pi-ai/auth/types";
import { isCurrentUsageLimit } from "@oh-my-pi/pi-ai/auth/usage-report";
import { isWithinUsageReserve } from "@oh-my-pi/pi-ai/usage";
import { codexRankingStrategy } from "@oh-my-pi/pi-ai/usage/openai-codex";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent";
import { cfgRetryUsageReservePct } from "@oh-my-pi/pi-coding-agent/session/settings";
import type { HeadQuotaFailure } from "./head-recovery";

type QuotaSession = Pick<AgentSession, "modelRegistry" | "sessionId" | "settings"> & {
  readonly model: Pick<NonNullable<AgentSession["model"]>, "provider" | "id" | "baseUrl" | "accountAccess"> | undefined;
};

export async function readHeadQuota(
  session: QuotaSession,
  failure: HeadQuotaFailure,
  signal: AbortSignal,
): Promise<boolean> {
  const { model, sessionId } = session;
  if (!model || model.provider !== failure.model.provider || model.id !== failure.model.id) return false;
  const { authStorage } = session.modelRegistry;
  const { health, usage, sessions, oauth } = authStorage;
  if (typeof health?.model !== "function" || typeof usage?.reports !== "function"
    || typeof sessions?.permits !== "function" || typeof oauth?.accounts !== "function"
    || typeof oauth?.policy !== "function") return false;
  const { provider, id, baseUrl } = model;
  // Native health supplies model scope, entitlement, reserves and credential
  // blocks, but can use a stale last-good report after a failed usage read.
  const availability = await health.model(provider, { modelId: id, baseUrl, sessionId, signal,
    reserveFraction: cfgRetryUsageReservePct.get(session.settings) / 100 });
  const eligible = availability.accounts.filter(account => account.credentialType === "oauth"
    && account.state === "healthy" && account.remainingFraction !== undefined && account.remainingFraction > 0
    && sessions.permits(provider, sessionId, account.credentialId));
  if (!eligible.length) return false;
  const reports = await usage.reports({ provider, baseUrlResolver: () => baseUrl, signal });
  if (signal.aborted || session.sessionId !== sessionId || session.model !== model) return false;
  const now = Date.now();
  const accounts = oauth.accounts(provider, sessionId);
  // Request auth looks up the current discovery roster, which can change
  // without replacing the session's model object.
  const accountAccess = session.modelRegistry.find(provider, id)?.accountAccess ?? model.accountAccess;
  const scope = codexRankingStrategy.blockScope?.({ modelId: id });
  if (scope !== "chat" && scope !== "spark") return false;
  const meters = scope === "spark"
    ? ["openai-codex:spark:primary", "openai-codex:spark:secondary"]
    : ["openai-codex:primary", "openai-codex:secondary", "openai-codex:spend-cap"];
  return reports?.some(report => {
    const { fetchedAt, metadata } = report;
    if (report.provider !== provider || !Number.isFinite(fetchedAt) || fetchedAt <= failure.failedAt
      || fetchedAt > now || now - fetchedAt > USAGE_REPORT_TTL_MS || !metadata
      || metadata.source === "ratelimit-headers" || metadata.headersUpdatedAt !== undefined) return false;
    const meter = codexRankingStrategy.healableBlockScopes?.(report).find(item => item.blockScope === scope);
    if (meter?.healthy !== true) return false;
    // A reset can age out evidence of headroom, but cannot turn a spent or
    // reserve-bound measurement into proof of recovery on the same report.
    const limits = meter.limits.filter(limit => meters.includes(limit.id));
    if (!limits.some(limit => isCurrentUsageLimit(report, limit, now))) return false;
    // Local reports carry the credential row. A broker may carry only the
    // Codex account ID; accept it only if it maps to exactly one native row.
    const accountId = metadata.accountId;
    const matching = metadata.credentialId === undefined && typeof accountId === "string" && accountId
      ? accounts.filter(account => account.accountId === accountId) : [];
    const credentialId = metadata.credentialId ?? (matching.length === 1 ? matching[0]?.credentialId : undefined);
    const account = accounts.find(candidate => candidate.credentialId === credentialId);
    if (!account || !eligible.some(candidate => candidate.credentialId === account.credentialId)
      || !sessions.permits(provider, sessionId, account.credentialId)) return false;
    const accountKey = oauthAccountKey(account);
    if (accountAccess && (!accountKey || !Object.hasOwn(accountAccess, accountKey))) return false;
    const reservePct = oauth.policy(provider, account)?.reservePct ?? cfgRetryUsageReservePct.get(session.settings);
    const reserveFraction = Math.max(0, Math.min(100, reservePct)) / 100;
    return Number.isFinite(reserveFraction) && limits.every(limit => {
      const used = limit.amount.usedFraction;
      return limit.status !== "exhausted" && typeof used === "number" && used >= 0
        && !isWithinUsageReserve(1 - used, reserveFraction);
    });
  }) ?? false;
}
