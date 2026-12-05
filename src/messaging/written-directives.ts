import type { Inbound } from "../contracts";
import { laneIdForInput } from "../lane/lane-id";
import { validWorkerDirectory } from "../worker/worker-destination";
import type { WorkerPlacementIntent } from "../worker/worker-placement-intent";
import { workerScratchLaneId } from "../worker/worker-scratch-path";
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

const workerPlacementHeader = /^(?:[ \t]*\/head[ \t]+(?<path>worker-path)|\s*\/head[ \t\r\n]+worker-current):/u;

export function workerPlacementDirectiveKind(text: string): "worker-current" | "worker-path" | null {
  const header = workerPlacementHeader.exec(text);
  return header ? (header.groups?.path ? "worker-path" : "worker-current") : null;
}

export function readWorkerPlacementDirective(input: Inbound): (WorkerPlacementIntent & { readonly end: number }) | null {
  const { text } = input;
  const header = workerPlacementHeader.exec(text);
  if (!header) return null;
  const current = !header.groups?.path;
  const fields = current
    ? /^[ \t]+([A-Za-z0-9_-]{1,128})[ \t]+([a-f0-9]{64})(?:[ \t]+([^\r\n]*\S))?(?:\r?\n|$)/u
    : /^[ \t]+([A-Za-z0-9_-]{1,128})[ \t]+([^\r\n\u2028\u2029]+)(?:\r?\n|$)/u;
  const match = fields.exec(text.slice(header[0].length));
  if (!match?.[1] || !match[2]) return null;
  const end = header[0].length + match[0].length;
  if ((!current && !isOriginalMessage(input)) || !hasWrittenDirectivePrefix(input, text.slice(0, end))) return null;
  if (current) return { worker: match[1], repoId: match[2], subdir: writtenDirectiveText(input, match[3] ?? ""), end };
  const writtenPrefix = input.ownerWrittenPrefix;
  if (input.route.platform === "kakao" && (writtenPrefix === undefined || !Number.isSafeInteger(writtenPrefix)
    || writtenPrefix < end || writtenPrefix > text.length)) return null;
  if (input.discordOriginalText !== undefined) {
    // Removing an edge address must not promote a later physical line.
    const lineBreak = /[\r\n\u2028\u2029]/u;
    if (!matchesWrittenCommand({ ...input, text: text.split(lineBreak, 1)[0],
      discordOriginalText: input.discordOriginalText.split(lineBreak, 1)[0] })) return null;
  }
  const workerDirectory = writtenDirectiveText(input, match[2]);
  if (/^--empty[ \t]*$/u.test(workerDirectory))
    return { worker: match[1], emptyLaneId: laneIdForInput(`handoff:${input.id}:lane`), end };
  return validWorkerDirectory(workerDirectory) && workerScratchLaneId(workerDirectory) === undefined
    ? { worker: match[1], workerDirectory, end } : null;
}
