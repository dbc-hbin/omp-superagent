import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, normalize } from "node:path";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { parseSessionContent, type SessionLoadResult } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import type { Inbound, Lane } from "../contracts";
import { parseLaneReportResult } from "../lane/lane-report";
import { nativeBranch, nativePromptDigest, nativeRequestScope, nativeTerminalOutcome } from "../omp/native-outcome";

export interface TopicMatch {
  readonly laneId: string;
  readonly entryId: string;
  readonly at: number;
  readonly evidence: string;
}

const MAX_QUERY = 4096;
const MAX_FIELD = 8192;
const MAX_ENVELOPE = 64 * 1024;
const MAX_JOURNAL = 16 * 1024 * 1024;
const MAX_SEARCH = 64 * 1024 * 1024;
const EXCERPT = 480;
const CHECKPOINT = 320;
const MAX_RECALL_ITEMS = 10;
const nativeId = /^[\w-]{1,128}$/;
const inlineQuotes = /"(?:\\[^\r\n]|[^"\\\r\n])*"|“[^”\r\n]*”|‘[^’\r\n]*’|(?<![\p{L}\p{N}])'(?:\\[^\r\n]|[^'\\\r\n]|'(?=[\p{L}\p{N}]))*'(?![\p{L}\p{N}])/gu;
const inlineCode = /(?<!`)(`+)(?!`)[^\r\n]*?(?<!`)\1(?!`)/gu;
const routingCommand = /^(?:![a-z][\w-]*(?:\s|$)|cwd\s*:|[$%❯]\s|(?:\.\.?)?\/\S|go\s+(?:build|run|test|vet)(?:\s|$)|(?:adb|bash|bunx?|cargo|cd|chmod|cp|curl|docker|git|kubectl|ls|node|npx?|npm|pnpm|pwd|python[23]?|rg|rm|sh|sudo|uvx?|yarn|zsh)(?:\s|$))/u;
const pastedCode = /^(?: {4}| {0,3}(?:\t|(?:const|let|var)\s+\S+\s*=|(?:import|export)\s+(?:\{|["'])|(?:async\s+)?function\s+\w+\s*\(|[\w$.]+\([^)]*\)\s*;?\s*$))/u;
const shellMultilineCommand = /^(?:cat|echo|env|printf|tee)(?:\s|$)/u;
const shellEscape = /(?<!\\)(?:\\\\)*\\[ \t]*$/u;
const shellHereDoc = /^<<(-?)[ \t]*(?:'([^'\r\n]+)'|"([^"\r\n]+)"|\\?([\w.-]+))(?=\s|[;&|<>]|$)/u;
const shellPrompt = /^[ \t]*[$%❯][ \t]+/u;
const shellSecondaryPrompt = /^ {0,3}>[ \t]/u;
const routingHeader = /^\s*\/new(?:[ \t]+|$)/u;
const lineWhitespace = /[\s\p{Cc}\p{Cf}]+/gu;

type ShellQuote = "" | "'" | '"' | "`";
type HereDoc = { readonly delimiter: string; readonly stripTabs: boolean };
type ShellLine = { readonly quote: ShellQuote; readonly continued: boolean; readonly documents: readonly HereDoc[] };

// Scan only lines already identified as shell. An open string, pipe or heredoc
// can carry with it arbitrary unindented payload lines that look like requests.
function shellLine(line: string, opener: ShellQuote): ShellLine {
  const text = line.trimEnd();
  const documents: HereDoc[] = [];
  let quote = opener;
  let escape = false;
  let operator = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text.charAt(i);
    if (escape) { escape = false; continue; }
    if (ch === "\\" && quote !== "'") { operator = ""; escape = true; continue; }
    if (quote) { if (ch === quote) quote = ""; continue; }
    if (ch === "#" && (i === 0 || /[ \t]/u.test(text.charAt(i - 1)))) break;
    if (ch === "'" || ch === '"' || ch === "`") { operator = ""; quote = ch; continue; }
    if (ch === "<" && text.charAt(i - 1) !== "<" && text.charAt(i + 1) === "<") {
      const match = shellHereDoc.exec(text.slice(i));
      const delimiter = match?.[2] ?? match?.[3] ?? match?.[4];
      if (match && delimiter) {
        documents.push({ delimiter, stripTabs: match[1] === "-" });
        i += match[0].length - 1;
      }
    }
    if (ch === "|" || ch === "&") operator += ch;
    else if (ch !== " " && ch !== "\t") operator = "";
  }
  return { quote, continued: !!quote || escape || ["|", "|&", "||", "&&"].includes(operator), documents };
}

function filterOwnerProse(text: string, syntax: string, preserveHeader: boolean): string {
  const projected = text.split(/\r\n?|\n/u);
  const source = text === syntax ? projected : syntax.split(/\r\n?|\n/u);
  if (projected.length !== source.length) return "";
  const lines: string[] = [];
  const documents: HereDoc[] = [];
  let fence = "";
  let quote: ShellQuote = "";
  let shellContinued = false;
  let interactiveShell = false;
  for (const [index, line] of source.entries()) {
    const document = documents[0];
    if (document && !shellContinued) {
      const value = interactiveShell ? line.replace(shellSecondaryPrompt, "") : line;
      if ((document.stripTabs ? value.replace(/^\t+/u, "") : value) === document.delimiter) documents.shift();
      continue;
    }
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker && marker[1].startsWith(fence) && !marker[2].trim()) fence = "";
      continue;
    }
    if (marker && !shellContinued) { fence = marker[1]; continue; }
    if (/^ {0,3}>>>(?:\s|$)/u.test(line)) break;
    const visible = projected[index] ?? "";
    // Preserve the placement grammar for the controller, but still scan for
    // shell pasted after an intact /new prefix on this line.
    const header = preserveHeader && !shellContinued ? routingHeader.exec(visible)?.[0] : undefined;
    if (preserveHeader && !shellContinued && /^\s*cwd:/u.test(visible)) {
      lines.push(visible);
      continue;
    }
    const body = header === undefined ? line : line.replace(routingHeader, "");
    const stripped = body.replace(inlineCode, " ").replace(inlineQuotes, " ");
    if (!shellContinued && /^ {0,3}>/u.test(line)) continue;
    const start = stripped.trimStart().normalize("NFKC");
    const command = routingCommand.test(start);
    const escaped = shellEscape.test(stripped);
    if (shellContinued || command || escaped || shellMultilineCommand.test(start)) {
      // An interactive paste can contain PS2 prompts before continuation lines.
      if (!shellContinued) interactiveShell = shellPrompt.test(body);
      const shell = shellLine(interactiveShell ? body.replace(shellContinued ? shellSecondaryPrompt : shellPrompt, "") : body, quote);
      if (shellContinued || command || escaped || shell.continued || shell.documents.length) {
        ({ quote, continued: shellContinued } = shell);
        documents.push(...shell.documents);
        if (header !== undefined) lines.push(header.trimEnd());
        continue;
      }
    }
    if (!pastedCode.test(body)) {
      lines.push(header !== undefined ? visible : text === syntax ? stripped : visible.replace(inlineCode, " ").replace(inlineQuotes, " "));
    }
  }
  return lines.join("\n").trim();
}

/** Recover only owner prose, never quoted text, pasted code or shell input. */
export function ownerRoutingProse(text: string): string {
  return filterOwnerProse(text, text, false);
}

/**
 * Preserve transport entity exclusions while recognizing a shell continuation
 * whose opener itself was hidden. Raw bytes may discard lines, never add text.
 */
export function transportRoutingProse(input: Inbound): string {
  if (input.route.platform !== "telegram") return input.text;
  const filtered = input.routingText;
  if (filtered === undefined) return ""; // Pre-upgrade Telegram formatting is not recoverable.
  if (!filtered || filtered === input.text) return filtered;
  return filterOwnerProse(filtered, input.text, true);
}

function* excerptWindows(clean: string): Iterable<string> {
  for (let start = 0; start < clean.length; start += EXCERPT / 2) {
    yield clean.slice(start, start + EXCERPT).trim();
    if (start + EXCERPT >= clean.length) break;
  }
}

function visibleLine(text: string, limit?: number): string {
  return ownerRoutingProse(text).slice(0, limit).replace(lineWhitespace, " ").trim();
}

function* phrases(text: string, size: number): Generator<string> {
  const words = text.toLowerCase().match(/[\p{L}\p{N}\p{M}_-]+/gu) ?? [];
  for (let i = 0; i + size <= words.length; i++) {
    const phrase = words.slice(i, i + size);
    if (phrase.every(word => word.length >= 2 && word.length <= 64) && new Set(phrase).size === size) yield phrase.join(" ");
  }
}

export function routingSubject(text: string): string | null {
  if (text.length > MAX_QUERY) return null;
  const subject = visibleLine(text);
  return phrases(subject, 2).next().done ? null : subject;
}

/** An exact, same-conversation owner source need not pass a search relevance threshold. */
export function routingExcerpt(text: string): string {
  return ownerRoutingProse(text).slice(0, EXCERPT);
}

type RecallItem = { readonly content: string; readonly id?: string; readonly source?: string };

// Native recall can suggest a phrase, but only matching owner prose in an
// eligible journal can supply evidence. Never return the memory passage.
type TopicSelection = { readonly direct: ReadonlySet<string>; readonly recalled: ReadonlySet<string> } | { readonly entryId: string };

function matchesExcerpt(excerpt: string, selection: TopicSelection): boolean {
  if ("entryId" in selection) return true; // The stored digest selects the exact window.
  for (const phrase of phrases(excerpt, 2)) if (selection.direct.has(phrase)) return true;
  if (selection.recalled.size) {
    for (const phrase of phrases(excerpt, 5)) if (selection.recalled.has(phrase)) return true;
  }
  return false;
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function promptText(content: unknown): string {
  if (typeof content === "string") return content.length <= MAX_ENVELOPE ? content : "";
  if (!Array.isArray(content)) return "";
  let text = "";
  for (const block of content.slice(0, 32)) {
    if (!record(block) || block.type !== "text" || typeof block.text !== "string") continue;
    if (text.length + block.text.length >= MAX_ENVELOPE) return "";
    text += `${text ? "\n" : ""}${block.text}`;
  }
  return text;
}

export const joinedTopicProvenance = "Input provenance: bound owner topic reply.";

/** The outer controller fence identifies the independently authorized source. */
function journalRequest(raw: string, lane: Lane) {
  const headers = [...raw.matchAll(/^(`{3,})superagent-runtime-context\nRequest ID: ([^\r\n]{1,512})\n/gm)];
  if (!headers.length) return;
  // Ordinary prompts start with the controller header. Pasted task text after
  // its closing fence cannot replace it or make it ambiguous.
  const leading = headers[0]?.index === 0;
  if (!leading) headers.sort((a, b) => b[1].length - a[1].length);
  const header = headers[0];
  if (!header || !leading && headers[1]?.[1].length === header[1].length) return false;
  const body = raw.slice(header.index + header[0].length);
  const closing = `\n${header[1]}`;
  const closeBeforeText = body.indexOf(`${closing}\n`);
  const end = closeBeforeText >= 0 ? closeBeforeText : body.endsWith(closing) ? body.length - closing.length : -1;
  if (end < 0) return false;
  const scope = body.slice(0, Math.min(end, 4096)).split("\n", 12);
  const laneIndex = scope.indexOf(`Independent lane ${lane.id}; cwd: ${lane.cwd}`);
  if (laneIndex < 0) return false;
  // Same request identity used by runtime's prompt submission, excluding generation.
  const inputId = header[2];
  const delivery = scope[laneIndex + 1];
  const manager = delivery === "Delivery mode: manager handoff.";
  const topicReply = delivery === "Delivery mode: topic reply.";
  if (!manager && !topicReply) return false;
  const fencedManager = manager && leading && closeBeforeText < 0 && !body.slice(0, end).includes(header[1]);
  const joinedTopic = manager && scope[laneIndex + 2] === joinedTopicProvenance && scope[laneIndex + 3]?.startsWith("Brief: ");
  return { inputId, digest: nativePromptDigest(inputId), manager, fencedManager, topicReply, joinedTopic };
}

function journalBranch({ entries, invalidHeader, malformedRecords }: SessionLoadResult,
  lane: Lane): readonly SessionEntry[] {
  const [header, ...body] = entries;
  if (invalidHeader || malformedRecords || !record(header) || header.type !== "session" || header.id !== lane.sessionId
    || header.cwd !== lane.cwd) return [];
  return nativeBranch(body);
}

/** Reuse OMP's title-slot aware parser and leaf replay without opening an OMP session. */
async function readJournal(lane: Lane, budget: { remaining: number; buffer?: Buffer }): Promise<readonly SessionEntry[] | null> {
  if (lane.remote || !lane.sessionId || !/^[\w-]+$/.test(lane.id) || lane.id === "main" || !isAbsolute(lane.cwd) || normalize(lane.cwd) !== lane.cwd) return [];
  const root = dirname(dirname(lane.socketPath));
  const parts = ["sessions", lane.id, "session.jsonl"] as const;
  if (!isAbsolute(root) || lane.socketPath !== join(root, "run", `${lane.id}.sock`) || lane.sessionFile !== join(root, ...parts)) return [];
  try {
    const expected = join(await realpath(root), ...parts);
    if (await realpath(lane.sessionFile) !== expected) return [];
    const initial = await lstat(lane.sessionFile, { bigint: true });
    if (!initial.isFile() || initial.nlink !== 1n) return [];
    const file = await open(lane.sessionFile, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const before = await file.stat({ bigint: true });
      if (!before.isFile() || before.dev !== initial.dev || before.ino !== initial.ino || before.nlink !== 1n
        || (process.getuid && before.uid !== BigInt(process.getuid()))) return [];
      if (before.size > MAX_JOURNAL) return null;
      if (before.size === 0n) return [];
      const size = Number(before.size);
      if (size > budget.remaining) return null;
      budget.remaining -= size;
      // Each search reads its lanes serially; parsed entries keep strings, not
      // this storage. Slice to the current file so no previous suffix is visible.
      if (!budget.buffer || budget.buffer.length < size) {
        budget.buffer = Buffer.alloc(Math.min(MAX_JOURNAL, Math.max(size, (budget.buffer?.length ?? 0) * 2)));
      }
      const buffer = budget.buffer.subarray(0, size);
      for (let offset = 0; offset < size;) {
        const { bytesRead } = await file.read(buffer, offset, size - offset, offset);
        if (!bytesRead) return [];
        offset += bytesRead;
      }
      const after = await lstat(lane.sessionFile, { bigint: true });
      if (!after.isFile() || after.dev !== before.dev || after.ino !== before.ino || after.nlink !== before.nlink
        || after.size !== before.size || after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs
        || await realpath(lane.sessionFile) !== expected || buffer.at(-1) !== 10) return [];
      return journalBranch(parseSessionContent(buffer.toString("utf8")), lane);
    } finally {
      await file.close();
    }
  } catch (error) {
    if (error instanceof Error && "code" in error) return []; // Missing, unreadable or replaced journal.
    throw error;
  }
}

type Checkpoint = { readonly id: string; readonly at: number; readonly text: string };
/** Resolve durable owner prose only after verifying its route and native request cohort. */
type OwnerOpening = (lane: Lane, inputId: string, mode: "manager" | "topic" | "joined-topic",
  hasCompletion: (requestId: string, requestIds?: readonly string[]) => boolean) => Promise<{
    readonly text: string; readonly requestId: string; readonly requestIds?: readonly string[];
  } | null>;

async function* matchJournal(entries: readonly SessionEntry[], lane: Lane, receivedAt: number,
  selection: TopicSelection, ownerOpening?: OwnerOpening): AsyncGenerator<TopicMatch> {
  const entryTime = (entry: SessionEntry) => typeof entry.timestamp === "string" && entry.timestamp.length <= 40
    ? Date.parse(entry.timestamp) : NaN;
  const eligible = (at: number) => Number.isFinite(at) && at >= 0 && at <= receivedAt;
  for (const entry of entries) {
    const at = entryTime(entry);
    const user = entry.type === "message" && record(entry.message) && entry.message.role === "user" ? entry.message : null;
    if (!user || !eligible(at) || !nativeId.test(entry.id)) continue;
    if ("entryId" in selection && entry.id !== selection.entryId) continue;
    if (user.synthetic === true || user.parentIrc || user.attribution === "agent") continue;
    const raw = promptText(user.content);
    const request = journalRequest(raw, lane);
    if (request === false) continue;
    // A manager fence can contain generated instructions and quotes. Use
    // only the independent original source, never the fenced task bytes.
    // Telegram's formatting entities are not recoverable from native text.
    // Workflow envelopes may put raw instructions before or after the fence;
    // recognizing manager delivery must not depend on the entire turn being fenced.
    if (request?.manager && !request.fencedManager && !request.joinedTopic) continue;
    const mode = request?.joinedTopic ? "joined-topic" : request?.manager ? "manager" : lane.route.platform === "telegram" ? "topic" : null;
    let ownerText: string;
    const completed = (requestId: string, requestIds?: readonly string[]) => {
      const id = /^sg-([a-f0-9]{24})-([1-9]\d{0,9})$/.exec(requestId);
      if (!request || id?.[1] !== request.digest || Number(id[2]) > lane.generation) return null;
      const scope = nativeRequestScope(entries, { requestId, requestIds }, { historical: true });
      if (scope?.[0]?.id !== entry.id) return null;
      const outcome = nativeTerminalOutcome(scope);
      return outcome?.status === "completed" && eligible(Date.parse(outcome.timestamp)) ? { scope, outcome } : null;
    };
    let completion: ReturnType<typeof completed> = null;
    if (mode !== null) {
      if (!ownerOpening || !request || mode === "topic" && !request.topicReply) continue;
      const opening = await ownerOpening(lane, request.inputId, mode, (id, ids) => completed(id, ids) !== null);
      completion = opening && completed(opening.requestId, opening.requestIds);
      if (!opening || !completion) continue;
      ownerText = opening.text;
    } else {
      ownerText = raw;
      if (request) completion = completed(`sg-${request.digest}-${lane.generation}`);
    }
    const task = ownerRoutingProse(ownerText).slice(0, MAX_FIELD);
    const clean = visibleLine(task);
    const excerpts: string[] = [];
    for (const excerpt of excerptWindows(clean)) {
      if (!matchesExcerpt(excerpt, selection)) continue;
      excerpts.push(excerpt);
      if (!("entryId" in selection)) break;
    }
    if (!excerpts.length) continue;
    let checkpoint: Checkpoint | undefined;
    // Cohort completion can follow steering; a report still belongs only to
    // its own user turn and must precede the native terminal postcondition.
    for (const candidate of completion?.scope.slice(1) ?? []) {
      if (candidate.id === completion?.outcome.entryId || candidate.type === "message" && candidate.message.role === "user") break;
      if (candidate.type !== "custom" || candidate.customType !== "superagent-lane-report" || !eligible(entryTime(candidate))) continue;
      const event = parseLaneReportResult({ details: candidate.data });
      if (event?.sessionId !== lane.sessionId || event.report.status === "waiting") continue;
      const text = visibleLine(event.report.summary, MAX_FIELD).slice(0, CHECKPOINT);
      if (text) checkpoint = { id: candidate.id, at: entryTime(candidate), text };
    }
    for (const excerpt of excerpts) yield topicMatch(lane, entry.id, at, excerpt, checkpoint);
  }
}

function topicMatch(lane: Lane, entryId: string, at: number, excerpt: string, report?: Checkpoint): TopicMatch {
  const date = new Date(at).toISOString().slice(0, 10);
  const checkpoint = report
    ? `\nVerified native checkpoint (entry ${report.id}, ${new Date(report.at).toISOString().slice(0, 10)} UTC): ${report.text}`
    : "";
  const evidence = `Owner task (entry ${entryId}, ${date} UTC): ${excerpt}${checkpoint}`;
  return { laneId: lane.id, entryId, at, evidence };
}

/** Advisory candidates for an ordinary request; never choose a destination here. */
export async function findRoutingTopics(text: string, lanes: readonly Lane[], receivedAt: number,
  recallItems: readonly RecallItem[] = [], ownerOpening?: OwnerOpening): Promise<readonly TopicMatch[]> {
  const subject = routingSubject(text);
  if (!subject || !Number.isFinite(new Date(receivedAt).getTime()) || recallItems.length > MAX_RECALL_ITEMS) return [];
  const direct = new Set(phrases(subject, 2));
  const recalled = new Set<string>();
  for (const { content } of recallItems) {
    if (content.length > MAX_FIELD) return [];
    for (const line of ownerRoutingProse(content).split("\n")) {
      for (const phrase of phrases(line, 5)) recalled.add(phrase);
    }
  }
  const matches = new Map<string, TopicMatch>();
  const budget = { remaining: MAX_SEARCH };
  for (const lane of lanes) {
    const entries = await readJournal(lane, budget);
    if (entries === null) return []; // Incomplete search cannot establish uniqueness.
    for await (const match of matchJournal(entries, lane, receivedAt, { direct, recalled }, ownerOpening)) {
      matches.set(JSON.stringify([lane.id, lane.sessionId, match.entryId]), match);
    }
  }
  return [...matches.values()];
}

/** Revalidate an admitted evidence pin against its exact active journal entry, without recall. */
export async function readPastTopic(text: string, lane: Lane, receivedAt: number, entryId: string,
  evidenceHash: string, ownerOpening?: OwnerOpening): Promise<TopicMatch | null> {
  if (text.length > MAX_QUERY || !ownerRoutingProse(text) || !Number.isFinite(new Date(receivedAt).getTime())
    || !nativeId.test(entryId) || !/^[a-f0-9]{64}$/.test(evidenceHash)) return null;
  const entries = await readJournal(lane, { remaining: MAX_SEARCH });
  if (entries === null) return null;
  for await (const match of matchJournal(entries, lane, receivedAt, { entryId }, ownerOpening)) {
    if (createHash("sha256").update(match.evidence).digest("hex") === evidenceHash) return match;
  }
  return null;
}
