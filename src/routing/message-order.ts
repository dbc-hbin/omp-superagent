import { routeKey, type Inbound, type OutputRecord, type Platform, type StorePort } from "../contracts";

/** Last verified physical message of a Slack post; a file or an edit is not a new post. */
export function slackOutputTimestamp(store: Pick<StorePort, "getMeta">, output: OutputRecord): string | null {
  const { platform, accountId, channelId } = output.route;
  const timestamp = /^\d{1,20}\.\d{6}$/u;
  const first = output.remoteId;
  if (platform !== "slack" || output.state !== "sent" || output.editOf || !first || !timestamp.test(first)) return null;
  const last = store.getMeta(`slack:output-last:${output.id}`);
  if (last === null) return first;
  const part = `slack:output-part:${JSON.stringify([accountId, channelId, last])}`;
  return timestamp.test(last) && compareMessageIds("slack", last, first) === 1 && store.getMeta(part) === output.id ? last : null;
}

/** The actual post of this source's workspace question, never a different route or kind of receipt. */
export function slackWorkspaceQuestionTimestamp(store: Pick<StorePort, "getMeta" | "output">, source: Pick<Inbound, "id" | "route">): string | null {
  if (source.route.platform !== "slack") return null;
  const post = store.output(`${source.id}:workspace`);
  if (!post || post.sourceId !== source.id || routeKey(post.route) !== routeKey(source.route)
    || post.resultAttachment || post.status || post.picker || post.replyTo) return null;
  return slackOutputTimestamp(store, post);
}

/** Platform message order only; event/edit IDs and local arrival times are not clocks. */
export function compareMessageIds(platform: Platform, left: string, right: string): -1 | 0 | 1 | null {
  // Kakao log IDs are numeric and increase within a chat.
  if (platform === "discord" || platform === "telegram" || platform === "kakao") {
    if (!/^\d+$/.test(left) || !/^\d+$/.test(right)) return null;
    // Equally wide decimal strings have numeric lexical order, including leading zeroes.
    if (typeof left === "string" && typeof right === "string" && left.length === right.length && left.length <= 20)
      return left < right ? -1 : left > right ? 1 : 0;
    const a = BigInt(left);
    const b = BigInt(right);
    return a < b ? -1 : a > b ? 1 : 0;
  }
  if (platform !== "slack" || !/^\d+\.\d+$/.test(left) || !/^\d+\.\d+$/.test(right)) return null;
  if (typeof left === "string" && typeof right === "string" && left.length === right.length
    && left.length <= 27 && left.indexOf(".") === right.indexOf(".")) return left < right ? -1 : left > right ? 1 : 0;
  const [leftSeconds, leftFraction] = left.split(".") as [string, string];
  const [rightSeconds, rightFraction] = right.split(".") as [string, string];
  const a = BigInt(leftSeconds);
  const b = BigInt(rightSeconds);
  if (a !== b) return a < b ? -1 : 1;
  const width = Math.max(leftFraction.length, rightFraction.length);
  const fractionA = leftFraction.padEnd(width, "0");
  const fractionB = rightFraction.padEnd(width, "0");
  return fractionA < fractionB ? -1 : fractionA > fractionB ? 1 : 0;
}
