import { routeKey, type Approval, type Route, type StorePort } from "../contracts";
import { decisionViews } from "../lane/decisions";

export const laneDecisionReview = "lane-decision-review:";

export type AttentionItem = { title?: string } & (
  | { kind: "approval" | "decision"; state: "pending" | "answering"; target: string; summary: string;
      jumpUrl?: string; since?: number }
  | { kind: "external"; state: "observed"; target: string; waitKind: "tool" | "job" | "dependency"; since: number });

function snowflake(value: string | null): value is string {
  return typeof value === "string" && /^[1-9]\d{0,19}$/.test(value) && BigInt(value) <= 0xffff_ffff_ffff_ffffn;
}

// Summarize the required response, never echo arbitrary native prompt text,
// option values, commands, drafts, escalation reasons or dependency names.
function summary(request: Approval["request"]): string {
  switch (request.method) {
    case "confirm": return "허용 또는 거부";
    case "select": return Array.isArray(request.options) ? `${request.options.length}개 항목 중 선택` : "항목 선택";
    case "input": case "editor": return "직접 입력";
    case "ask": {
      if (!Array.isArray(request.questions)) return "질문에 답변";
      const [first] = request.questions;
      if (request.questions.length !== 1 || !Array.isArray(first?.options)) return `${request.questions.length}개 질문에 답변`;
      if (!first.options.length) return "직접 답변";
      return `${first.options.length}개 선택지 · ${first.multi ? "복수 선택" : "단일 선택"}`;
    }
    default: return "원본 요청 확인";
  }
}

/** Read-only projection. Only a receipt for the original card establishes presentation. */
export function attentionItems(store: StorePort, scope: Route | string, authorized?: (route: Route) => boolean): AttentionItem[] {
  const matches = (route: Route) => (typeof scope === "string"
    ? route.platform === "discord" && route.guildId === scope
    : routeKey(route) === routeKey(scope)) && (!authorized || authorized(route));
  const items: AttentionItem[] = [];
  const now = Date.now();
  function card(approval: Approval, state: "pending" | "answering", since?: number): void {
    const { id, request, route, target, remoteId, generation, decision } = approval;
    if (!remoteId || !matches(route) || request.secret === true || request.engine === "agy"
      || typeof request.expiresAt === "number" && request.expiresAt <= now
      || store.getMeta(`approval:restart-cancel:${id}`)) return;
    const reviewId = laneDecisionReview + id;
    if (decision && store.input(reviewId) && !store.getMeta(`${reviewId}:owner`)) return;
    const lane = target === "main" ? null : store.lane(target);
    if (generation !== (target === "main" ? Number(store.getMeta("main:generation") ?? "0") : lane?.generation)) return;
    const sessionId = target === "main" ? store.getMeta("main:sessionId") : lane?.sessionId;
    if (decision && decision.sessionId !== sessionId || store.isNativeApprovalHeld({ target, generation, sessionId: sessionId ?? "" }, id)) return;
    const channel = route.threadId ?? route.channelId;
    const jumpUrl = route.platform === "discord" && snowflake(route.guildId) && snowflake(channel) && snowflake(remoteId)
      ? `https://discord.com/channels/${route.guildId}/${channel}/${remoteId}` : undefined;
    // Discord snowflakes encode the original presentation time in milliseconds.
    if (since === undefined && jumpUrl) since = Number(BigInt(remoteId) >> 22n) + 1420070400000;
    items.push({ kind: decision ? "decision" : "approval", target, state, summary: summary(request),
      ...(lane && matches(lane.route) ? { title: lane.title } : {}),
      ...(jumpUrl && state === "pending" ? { jumpUrl } : {}), ...(since !== undefined && since <= now ? { since } : {}) });
  }
  for (const approval of store.approvals()) if (!approval.decision) card(approval, "pending");
  for (const decision of decisionViews(store)) {
    if (decision.headSelection || !decision.remoteId || (decision.state !== "pending" && decision.state !== "answering")) continue;
    const approval = store.approval(decision.approvalId)!;
    card(approval, decision.state, decision.createdAt);
  }
  for (const lane of store.lanes()) {
    const observation = lane.observation;
    const waiting = observation?.waiting;
    if (!observation || !waiting || waiting.target.kind === "approval" || lane.workState !== "open" || !matches(lane.route)
      || observation.generation !== lane.generation || observation.sessionId !== lane.sessionId) continue;
    const input = store.input(observation.inputId);
    if (input?.state !== "submitted" || input.target !== lane.id || input.requestId !== observation.requestId
      || input.generation !== lane.generation || !matches(input.route)) continue;
    items.push({ kind: "external", state: "observed", target: lane.id, title: lane.title, waitKind: waiting.target.kind, since: waiting.since });
  }
  return items;
}
