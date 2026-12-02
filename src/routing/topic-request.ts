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

/** Parse only the original Discord owner request body. An empty result asks for a task. */
export function discordThreadSplit(text: string): string | null {
  const line = text.trim();
  if (/[\r\n\u2028\u2029]/u.test(line)) return null;
  const directive = /^(?:이건\s+따로\s+빼\s*줘|(?:please\s+)?split\s+this\s+into\s+a\s+new\s+thread)(?:[.!]|\s*:\s*(.*))?$/iu.exec(line);
  if (directive) return directive[1]?.trim() ?? "";

  // Without a colon, accept a plain task label, not an embedded sentence or quotation.
  const korean = /^([\p{L}\p{M}\p{N}_ -]+?)(?:은|는|을|를)\s+새\s+스레드에서\s+해\s*줘[.!]?$/u.exec(line);
  const english = /^(?:please\s+)?do\s+([\p{L}\p{M}\p{N}_ -]+?)\s+in\s+a\s+new\s+thread[.!]?$/iu.exec(line);
  const task = (korean?.[1] ?? english?.[1])?.trim();
  // Keep hyphenated task words, but not punctuation standing in for a word or clause boundary.
  if (!task || /(?:^| )-|-(?: |$)|--|(?:^| )_+(?: |$)/u.test(task)) return null;
  // The closing thread phrase can be an excluded alternative, not a destination.
  if (/\b(?:no|not|never|instead|(?:rather|other)[ -]+than|as[ -]+opposed[ -]+to|but|or|nor|except|unless|without|versus|vs)\b|말고|대신|아니라|아닌/iu.test(task)) return null;
  if (/\b(?:for +example|the +phrase|the +words)\b|예를\s*들어|예시로|라고\s/iu.test(task)) return null;
  // “Do we ...” and similar questions need not end in a question mark.
  if (english && /^(?:i|you|we|they)\b/iu.test(task)) return null;
  return /^(?:this(?: task)?|it|이거|이것)$/iu.test(task) ? "" : task;
}

/** An edit can revise the task, not create a new placement or confirm a different one. */
export function editsTopicPlacement(before: string, after: string): boolean {
  const boundary = /^\/(?:new|main)(?:\s|$)/;
  const coordinates = /^\/head(?:\s|$)/;
  if (boundary.test(before.trimStart()) || boundary.test(after.trimStart()) ||
    coordinates.test(before.trimStart()) !== coordinates.test(after.trimStart())) return true;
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

/** Match names of placed workspaces, not substrings of paths, filenames or longer repo names. */
export function namedWorkspaces(text: string, lanes: readonly Lane[], nameOnly = false): Set<string> {
  const matches = new Set<string>();
  for (const lane of lanes) {
    for (const path of [lane.cwd, lane.repoRoot]) {
      if (!path) continue;
      const name = basename(path);
      if (!name) continue;
      const literal = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const pattern = nameOnly ? `^${literal}$`
        : `(?<![\\p{L}\\p{N}_./\\\\-])${literal}(?:에서|으로|로|에|이랑|랑|하고|와|과|부터|까지|의)?(?:만|도|은|는|이|가|을|를)?(?![\\p{L}\\p{N}_/\\\\-]|\\.[\\p{L}\\p{N}])`;
      if (new RegExp(pattern, "iu").test(text)) matches.add(lane.cwd);
    }
  }
  return matches;
}

/** Choose a single existing directory; conflicting evidence or explicit exclusions need clarification. */
export function inferredWorkspace(text: string, lanes: readonly Lane[], replied: string | null, threadWorkspace: string | null) {
  if (/\b(?:not|avoid|except|instead of|rather than|other than)\b|n['’]t\b|말고|대신|제외|빼고|아니라|아닌|(?:쓰|사용하)지\s*마/iu.test(text)) return null;
  const candidates = namedWorkspaces(text, lanes);
  const lineEnd = text.indexOf("\n");
  const requested = lineEnd > 0 ? text.slice(0, lineEnd).trim() : null;
  const path = requested === null ? null : existingWorkspace(requested);
  if (path) candidates.add(path);
  if (replied) candidates.add(replied);
  if (!candidates.size && threadWorkspace) candidates.add(threadWorkspace);
  if (!candidates.size && /^(?:(?:in|use) the same (?:repo(?:sitory)?|project|workspace)\b|(?:같은|이전|아까|기존|그)\s*(?:저장소|레포|프로젝트)에서\s)/iu.test(text)) {
    for (const lane of lanes) candidates.add(lane.cwd);
  }
  const [selected] = candidates;
  return candidates.size === 1 && selected && existingWorkspace(selected) === selected
    ? { cwd: selected, requested: selected === path ? requested ?? selected : selected } : null;
}
