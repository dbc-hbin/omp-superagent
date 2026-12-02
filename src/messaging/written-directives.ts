import type { Inbound } from "../contracts";
import { decodeSlackMrkdwn, matchesWrittenCommand, telegramCommandBlocked } from "./messenger-commands";

/** Match the native adapters' durable original-revision identities. */
export function isOriginalMessage({ id, messageId, route }: Inbound): boolean {
  if (!messageId) return false;
  const scope = route.platform === "discord" ? route.accountId : `${route.accountId}:${route.channelId}`;
  const revision = route.platform === "kakao" ? "" : ":original";
  return id === `${route.platform}:${scope}:${messageId}${revision}`;
}

function isOriginalCommand(input: Inbound): boolean {
  if (input.messageId !== null) return false;
  const { id, route: { accountId, channelId, platform }, interactionId, invocationId } = input;
  return (platform === "discord" && Boolean(interactionId) && id === `discord:${accountId}:interaction:${interactionId}`)
    || (platform === "slack" && Boolean(invocationId) && id === `slack:${accountId}:${channelId}:invocation:${invocationId}`);
}

export function writtenDirectiveText(input: Inbound, written: string): string {
  return input.route.platform === "slack" && input.messageId !== null ? decodeSlackMrkdwn(written) : written;
}

/** Require evidence through the end of the physically written directive, not just its command token. */
export function hasWrittenDirectivePrefix(input: Inbound, prefix: string, allowLegacyTelegramResult = false): boolean {
  if (input.pickerSelection || !matchesWrittenCommand(input)) return false;
  if (isOriginalCommand(input)) return true;
  if (!isOriginalMessage(input)) return false;
  if (input.route.platform === "discord") return !input.unresolvedReply;
  if (input.route.platform !== "telegram" && input.route.platform !== "slack") return true;
  if (telegramCommandBlocked(input)) return false;
  if (input.ownerWrittenPrefix !== undefined)
    return Number.isSafeInteger(input.ownerWrittenPrefix) && input.ownerWrittenPrefix >= writtenDirectiveText(input, prefix).length
      && input.ownerWrittenPrefix <= writtenDirectiveText(input, input.text).length;
  // Only existing local Telegram semantics use this compatibility check.
  // The old routing view can never attest a new worker nomination.
  return allowLegacyTelegramResult && input.route.platform === "telegram" && !input.unresolvedReply
    && input.routingText?.startsWith(prefix) === true;
}

const workerCurrentHeader = /^\s*\/head[ \t\r\n]+worker-current:/u;

export function hasWorkerCurrentHeader(text: string): boolean {
  return workerCurrentHeader.test(text);
}

export function readWorkerCurrentDirective(input: Inbound) {
  const { text } = input;
  const header = workerCurrentHeader.exec(text)?.[0];
  if (!header) return null;
  const match = /^[ \t]+([A-Za-z0-9_-]{1,128})[ \t]+([a-f0-9]{64})(?:[ \t]+([^\r\n]*\S))?(?:\r?\n|$)/u
    .exec(text.slice(header.length));
  if (!match?.[1] || !match[2]) return null;
  const end = header.length + match[0].length;
  if (!hasWrittenDirectivePrefix(input, text.slice(0, end))) return null;
  return { worker: match[1], repoId: match[2], subdir: writtenDirectiveText(input, match[3] ?? ""), end };
}
