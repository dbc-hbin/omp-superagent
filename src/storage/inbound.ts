import { isDeepStrictEqual } from "node:util";
import type { Inbound } from "../contracts";

const inboundOptionalFields = [
  "discordPeerBotId", "discordNameAddressed", "discordOriginalText", "routingText", "slackVerifiedRoutingBody",
  "telegramProtectedCommand", "telegramOriginalText", "ownerWrittenPrefix", "interactionId", "releaseUpdate",
  "invocationId", "pickerSelection", "reply", "unresolvedReply", "discordContext",
] as const satisfies readonly (keyof Inbound)[];
export const inboundData = (input: Inbound): Inbound => ({
  id: input.id, route: input.route, messageId: input.messageId, text: input.text,
  ...Object.fromEntries(inboundOptionalFields
    .filter(key => key === "slackVerifiedRoutingBody" ? input[key] === true : input[key] !== undefined)
    .map(key => [key, input[key]])),
  receivedAt: input.receivedAt, attachments: input.attachments,
});
function inboundIdentity(input: Inbound) {
  // Derived routing text and independently edited references do not change the
  // event identity. Keep the first snapshot, including on pre-upgrade replay.
  const { reply: _reply, unresolvedReply: _unresolvedReply, discordContext: _context, routingText: _routingText,
    slackVerifiedRoutingBody: _slackVerifiedRoutingBody, ownerWrittenPrefix: _ownerWrittenPrefix, ...data } = inboundData(input);
  return {
    ...data,
    // Slack supplies no command timestamp. A transport redelivery has a fresh
    // local receipt time, but still names the exact same opaque invocation.
    ...(input.route.platform === "slack" && input.invocationId ? { receivedAt: 0 } : {}),
    attachments: input.attachments.map(file => {
      let location = file.url;
      try {
        const url = new URL(file.url);
        // Discord refreshes these credentials without changing the attachment.
        // Retain the origin, path, and all unrelated query/fragment information:
        // replay must not authorize a different download destination.
        if (input.route.platform === "discord" && url.protocol === "https:" && !url.username && !url.password && (!url.port || url.port === "443") &&
          (url.hostname === "cdn.discordapp.com" || url.hostname === "media.discordapp.net")) {
          for (const key of ["ex", "is", "hm"]) url.searchParams.delete(key);
          url.searchParams.sort();
          location = url.href;
        }
      } catch { /* Non-URL attachment locations remain exact identity data. */ }
      return { id: file.id, name: file.name, size: file.size, contentType: file.contentType, location };
    }).sort((left, right) => left.id.localeCompare(right.id)),
  };
}

/** Verify immutable inbound identity and return updated attachment URLs if refreshed, or null when unchanged. */
export function reconcileInboundRedelivery(existing: Inbound, incoming: Inbound): Inbound | null {
  if (isDeepStrictEqual(inboundData(existing), inboundData(incoming))) return null;
  const candidate = inboundIdentity(incoming);
  // Before the Telegram verdict field existed, unchanged, unmasked prose
  // had the same receipt. Compare that representation; never update the original.
  if (existing.route.platform === "telegram" && existing.telegramProtectedCommand === undefined
    && candidate.telegramProtectedCommand === false && incoming.routingText === incoming.text
    && (existing.routingText === undefined || existing.routingText === incoming.routingText)) {
    delete candidate.telegramProtectedCommand;
  }
  if (!isDeepStrictEqual(inboundIdentity(existing), candidate)) {
    throw new Error(`Inbound identity conflict: ${incoming.id}`);
  }
  const urls = new Map(incoming.attachments.map(file => [file.id, file.url]));
  const attachments = existing.attachments.map(file => {
    const url = urls.get(file.id)!;
    return file.url === url ? file : { ...file, url };
  });
  if (!attachments.some((file, index) => file !== existing.attachments[index])) return null;
  return { ...existing, attachments };
}
