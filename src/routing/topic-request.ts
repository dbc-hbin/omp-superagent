import { realpathSync, statSync } from "node:fs";
import { basename, isAbsolute } from "node:path";
import type { Lane } from "../contracts";
import { decodeSlackMrkdwn } from "../messaging/messenger-commands";

export const TOPIC_CHOICE_WAIT_MS = 5 * 60_000;

/** Slack has no reply reference to an individual message inside a thread. */
function slackTopicChoice(text: string): { readonly source: string; readonly answer: string } | null {
  const match = /^!choose[ \t]+(\d{1,20}\.\d{6})[ \t]+(\S[^\r\n\u2028\u2029]*)$/u.exec(text.trim());
  return match ? { source: match[1], answer: decodeSlackMrkdwn(match[2]) } : null;
}

/** Interpret only a physical Slack workspace header; preserve task bytes. */
export function slackWorkspacePlacement(text: string, routingText: string | null | undefined): string {
  const written = routingText !== undefined && routingText !== null && /^cwd:/iu.test(routingText) ? routingText : text;
  // Match the same leading whitespace that topicRequest trims.
  return written.replace(/^\s*cwd:[^\n]*/iu, decodeSlackMrkdwn);
}

/** Only owner text, never a quote, attachment path, or channel description. */
export function topicRequest(text: string) {
  const request = text.replace(/^\s*\/new(?:\s+|$)/, "");
  const header = /^cwd:[ \t]*([^\n]*)(?:\n|$)/i.exec(request.trimStart());
  if (!header) return { text: request, cwd: null };
  const path = header[1].trim();
  const quoted = path.match(/^(["'])(\/.*)\1$/u);
  return { text: request.trimStart().slice(header[0].length), cwd: quoted?.[2] ?? path };
}

/** The only answer forms that an original Slack message can supply to a workspace question. */
export function slackWorkspaceAnswer(
  text: string, routingText: string | null | undefined, verified: unknown,
): { text: string; cwd: string | null; source: string | null } | null {
  if (verified !== true) return null;
  if (/^!choose(?:\s|$)/u.test(text.trim())) {
    const explicit = slackTopicChoice(text);
    return explicit ? { text: explicit.answer, cwd: null, source: explicit.source } : null;
  }
  if (/^\s*\/new(?:\s|$)/u.test(text)) return null;
  const request = topicRequest(slackWorkspacePlacement(text, routingText));
  if (request.cwd !== null) return request.text.trim() ? null : { cwd: request.cwd, text: "", source: null };
  const answer = (routingText ?? decodeSlackMrkdwn(text)).trim();
  return answer && !/[\r\n\u2028\u2029]/u.test(answer) ? { cwd: null, text: answer, source: null } : null;
}

/** An edit can revise the task, not create a new placement or confirm a different one. */
export function editsTopicPlacement(before: string, after: string): boolean {
  const boundary = /^\/(?:new|main)(?:\s|$)/;
  if (boundary.test(before.trimStart()) || boundary.test(after.trimStart())) return true;
  const old = topicRequest(before), next = topicRequest(after);
  return old.cwd !== next.cwd || old.cwd !== null && (!old.text.trim() || !next.text.trim());
}

export function existingWorkspace(path: string): string | null {
  if (!isAbsolute(path)) return null;
  try {
    // Resolve symlinks before '..', just as chdir and the worker's Git process do.
    const canonical = realpathSync.native(path);
    return statSync(canonical).isDirectory() ? canonical : null;
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return null;
  }
}

/** A Slack history question accepts a number, a unique workspace name or an existing absolute path. */
export function matchingSlackHistoryChoice<T extends { readonly cwd: string }>(
  answer: string, cwdHeader: string | null, choices: readonly T[],
): T | undefined {
  if (cwdHeader === null && /^[1-9]\d*$/u.test(answer)) return choices[Number(answer) - 1];
  const cwd = existingWorkspace(cwdHeader ?? answer);
  const matches = choices.filter(ref => cwd !== null ? ref.cwd === cwd
    : cwdHeader === null && basename(ref.cwd).toLowerCase() === answer.toLowerCase());
  return matches.length === 1 ? matches[0] : undefined;
}

/** A pending workspace question accepts a complete basename, never a mention in prose. */
export function namedWorkspaces(text: string, lanes: readonly Lane[]): Set<string> {
  const matches = new Set<string>();
  const answer = text.toLowerCase();
  for (const lane of lanes) {
    for (const path of [lane.cwd, lane.repoRoot]) {
      if (answer && path && basename(path).toLowerCase() === answer) matches.add(lane.cwd);
    }
  }
  return matches;
}
