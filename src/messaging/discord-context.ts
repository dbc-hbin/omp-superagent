import { isRecord } from "@oh-my-pi/pi-utils/type-guards";
import { physicalRoute, physicalRouteKey, type DiscordPurposeRequest, type Route } from "../contracts";
import { DeliveryError } from "./delivery";

/** Parse the local IPC/tool boundary without accepting extra route selectors. */
export function discordPurposeRequest(value: unknown): DiscordPurposeRequest {
  const reject = () => new DeliveryError("Invalid Discord purpose request", "rejected");
  if (!isRecord(value)) throw reject();
  const data = value;
  if (typeof data.sourceId !== "string" || !data.sourceId.trim() || data.sourceId.length > 1000 ||
    !isRecord(data.route)) throw reject();
  const route = data.route;
  if (route.platform !== "discord" || typeof route.accountId !== "string" || !route.accountId ||
    typeof route.authorityId !== "string" || !route.authorityId || typeof route.channelId !== "string" || !route.channelId ||
    !(route.guildId === null || typeof route.guildId === "string" && route.guildId.length > 0) ||
    !(route.threadId === null || typeof route.threadId === "string" && route.threadId.length > 0) ||
    route.guildId === null && route.threadId !== null ||
    Object.keys(route).some(key => !["platform", "accountId", "authorityId", "guildId", "channelId", "threadId"].includes(key)) ||
    Object.keys(data).some(key => !["sourceId", "route", "action", "purpose"].includes(key))) throw reject();
  const destination: Route = { platform: "discord", accountId: route.accountId, authorityId: route.authorityId,
    channelId: route.channelId, guildId: route.guildId, threadId: route.threadId };
  const common = { sourceId: data.sourceId, route: destination };
  switch (data.action) {
    case "list":
    case "clear":
      if (Object.hasOwn(data, "purpose")) throw reject();
      return { ...common, action: data.action };
    case "set":
      if (typeof data.purpose !== "string" || !data.purpose.trim() || data.purpose.length > 4000) throw reject();
      return { ...common, action: "set", purpose: data.purpose };
    default: throw reject();
  }
}

/** Only the original conversation or its exact parent; never another allowed channel/sibling. */
export function authorizeDiscordPurpose(source: Route, destination: Route): void {
  const parent = { ...physicalRoute(source), threadId: null };
  if (source.platform !== "discord" || destination.platform !== "discord" ||
    physicalRouteKey(destination) !== physicalRouteKey(source) && physicalRouteKey(destination) !== physicalRouteKey(parent)) {
    throw new DeliveryError("Discord purpose destination is unrelated to the original source", "rejected");
  }
}
