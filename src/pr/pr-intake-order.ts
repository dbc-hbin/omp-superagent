import type { Inbound, OutputRecord, Route, StorePort } from "../contracts";
import { matchesWrittenCommand } from "../messaging/messenger-commands";
import { compareMessageIds, slackOutputTimestamp } from "../routing/message-order";

export interface PrPhysicalEvent {
  readonly platform: "discord" | "slack";
  readonly accountId: string;
  readonly authorityId: string;
  readonly timestamp: string;
}

export function isPrMessageId(platform: Route["platform"], id: unknown): id is string {
  if (typeof id !== "string") return false;
  if (platform === "slack") return /^\d{1,20}\.\d{6}$/.test(id);
  return platform === "discord" && /^[1-9]\d{0,19}$/.test(id) && BigInt(id) <= (1n << 64n) - 1n;
}

function isPrPhysicalEvent(value: unknown): value is PrPhysicalEvent {
  return value !== null && typeof value === "object" && "platform" in value && "timestamp" in value
    && (value.platform === "slack" || value.platform === "discord") && isPrMessageId(value.platform, value.timestamp)
    && "accountId" in value && typeof value.accountId === "string"
    && "authorityId" in value && typeof value.authorityId === "string";
}

export function prPhysicalEvent(input: Inbound): PrPhysicalEvent | null {
  const { route: { platform, accountId, authorityId, channelId }, messageId, interactionId } = input;
  if ((platform !== "discord" && platform !== "slack") || input.pickerSelection || input.invocationId !== undefined
    || !matchesWrittenCommand(input)) return null;
  const timestamp = messageId ?? interactionId;
  if (!isPrMessageId(platform, timestamp)) return null;
  if (platform === "slack") {
    if (interactionId !== undefined || messageId === null || input.unresolvedReply
      || input.id !== `slack:${accountId}:${channelId}:${messageId}:original`) return null;
  } else if (messageId === null ? input.id !== `discord:${accountId}:interaction:${timestamp}`
    : interactionId !== undefined || input.id.startsWith(`discord:${accountId}:${messageId}:edit:`)) return null;
  return { platform, accountId, authorityId, timestamp };
}

export function samePrClock(left: PrPhysicalEvent, right: PrPhysicalEvent): boolean {
  return left.platform === right.platform && left.accountId === right.accountId && left.authorityId === right.authorityId;
}

export function afterPrMessage(platform: Route["platform"], order: unknown, boundary: unknown): boolean {
  return isPrMessageId(platform, order) && isPrMessageId(platform, boundary)
    && compareMessageIds(platform, order, boundary) === 1;
}

/** Slack approvals need the final immutable post timestamp. A Slack file ID carries no send order. */
export function prSentOrder(store: StorePort, output: OutputRecord): string | null {
  const { platform } = output.route;
  if (platform === "slack") return slackOutputTimestamp(store, output);
  return output.state === "sent" && isPrMessageId(platform, output.remoteId) ? output.remoteId : null;
}

export function readPrStopOrder(receipt: object, source: PrPhysicalEvent | null): PrPhysicalEvent | null {
  if (source === null) return null;
  if ("prOrder" in receipt)
    return isPrPhysicalEvent(receipt.prOrder) && samePrClock(receipt.prOrder, source) ? receipt.prOrder : null;
  if ("prDiscordOrder" in receipt) return source.platform === "discord" && isPrMessageId("discord", receipt.prDiscordOrder)
    ? { ...source, timestamp: receipt.prDiscordOrder } : null;
  return source;
}
