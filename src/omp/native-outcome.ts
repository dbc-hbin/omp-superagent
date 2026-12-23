import { createHash } from "node:crypto";
import { SessionEntryIndex } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { collectPendingToolCalls, hasRestorableTurn } from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import { isUserRequestEntry, transcriptEntryMessage, userTurnDraft, type TranscriptEntryLike } from "@oh-my-pi/pi-coding-agent/session/transcript/transcript-entry";
import { isUserWrittenPrompt } from "@oh-my-pi/pi-coding-agent/session/messages";
import { PROVIDER_REFUSAL_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/provider-refusal";
import { asRecord } from "@oh-my-pi/pi-utils/type-guards";

export const nativePromptDigest = (text: string): string =>
  createHash("sha256").update(text).digest("hex").slice(0, 24);

function isJournalEntry(value: unknown): value is SessionEntry {
  const entry = asRecord(value);
  if (typeof entry?.id !== "string" || typeof entry.timestamp !== "string"
    || entry.parentId !== null && typeof entry.parentId !== "string"
    || entry.activeLeafId != null && typeof entry.activeLeafId !== "string") return false;
  if (entry.type === "message") {
    const message = asRecord(entry.message);
    return typeof message?.role === "string" && (message.role !== "assistant" || Array.isArray(message.content));
  }
  if (entry.type === "custom" || entry.type === "custom_message") return typeof entry.customType === "string";
  return typeof entry.type === "string" && entry.type !== "session";
}

/** RPC navigation can move the active leaf without appending another entry. */
export function nativeBranch(source: readonly unknown[] | { entries: readonly unknown[]; leafId: string | null },
  since: string | null = null): readonly SessionEntry[] {
  const values = "leafId" in source ? source.entries : source;
  const entries = values.filter(entry => asRecord(entry)?.type !== "session");
  if (!entries.every(isJournalEntry)) return [];
  const index = new SessionEntryIndex();
  index.rebuild(entries);
  const branch = "leafId" in source ? index.pathTo(source.leafId) : index.branchView();
  // A partial RPC path is evidence only when rooted at the requested cursor.
  if ("leafId" in source && branch[0]?.parentId !== since) return [];
  return branch.slice(branch.findLastIndex(entry => entry.type === "reset_boundary") + 1);
}

export function writtenRequest(entry: SessionEntry): boolean {
  if (!isUserRequestEntry(entry)) return false;
  const message = transcriptEntryMessage(entry as TranscriptEntryLike);
  return !!message && isUserWrittenPrompt(message);
}

/** Read only the controller's outer context fence; quoted nested requests cannot replace it. */
export function nativeRequestDigest(entry: SessionEntry): string | undefined {
  if (!writtenRequest(entry)) return;
  const raw = userTurnDraft(entry as TranscriptEntryLike) ?? "";
  const headers = [...raw.matchAll(/^(`{3,})superagent-runtime-context\nRequest ID: ([^\r\n]{1,512})\n/gm)];
  if (headers[0]?.index !== 0) headers.sort((left, right) => right[1].length - left[1].length);
  const header = headers[0];
  if (!header || header.index !== 0 && headers[1]?.[1].length === header[1].length) return;
  const body = raw.slice(header.index + header[0].length);
  const close = "\n" + header[1];
  if (!body.includes(close + "\n") && !body.endsWith(close)) return;
  return nativePromptDigest(header[2]);
}

export interface NativeRequestOwner {
  readonly requestId: string;
  readonly cursor?: string | null;
  readonly nativePromptDigest?: string;
  readonly requestIds?: readonly string[];
}

/** Bind an admitted request to its native user entry before reading its outcome. */
export function nativeRequestScope(branch: readonly SessionEntry[], owner: NativeRequestOwner,
  options: { historical?: boolean } = {}): readonly SessionEntry[] | null {
  const cursor = owner.cursor == null ? -1 : branch.findIndex(entry => entry.id === owner.cursor);
  if (owner.cursor != null && cursor < 0) return null;
  const suffix = branch.slice(cursor + 1);
  const digest = /^sg-([a-f0-9]{24})-/.exec(owner.requestId)?.[1];
  const matches = (entry: SessionEntry) => writtenRequest(entry)
    && (digest !== undefined && nativeRequestDigest(entry) === digest
      || owner.nativePromptDigest !== undefined
        && nativePromptDigest(userTurnDraft(entry as TranscriptEntryLike) ?? "") === owner.nativePromptDigest);
  const start = suffix.findIndex(matches);
  if (start < 0 || start !== suffix.findLastIndex(matches)) return null;
  const cohort = new Set((owner.requestIds ?? [owner.requestId]).map(id => /^sg-([a-f0-9]{24})-/.exec(id)?.[1]).filter(Boolean));
  const end = suffix.findIndex((entry, index) => index > start && writtenRequest(entry) && !cohort.has(nativeRequestDigest(entry)));
  if (end < 0) return suffix.slice(start);
  return options.historical ? suffix.slice(start, end) : null;
}

export interface NativeJournalOutcome {
  readonly status: "completed" | "aborted" | "error";
  readonly assistant?: Record<string, unknown>;
  readonly error?: Record<string, unknown>;
  readonly entryId: string;
  readonly timestamp: string;
}

/** The SDK decides whether tools or an interrupted turn still need recovery. */
export function nativeTerminalOutcome(entries: readonly SessionEntry[]): NativeJournalOutcome | null {
  if (!entries.length || collectPendingToolCalls(entries).length) return null;
  const terminal = entries.findLast(entry => entry.type === "message" && entry.message.role === "assistant"
    || entry.type === "custom" && entry.customType === PROVIDER_REFUSAL_CUSTOM_TYPE);
  if (!terminal) return null;
  if (entries.slice(entries.indexOf(terminal) + 1).some(isUserRequestEntry)) return null;
  const refusal = terminal.type === "custom" && terminal.customType === PROVIDER_REFUSAL_CUSTOM_TYPE;
  if (!refusal && hasRestorableTurn(entries)) return null;
  const message = asRecord(refusal ? terminal.data : terminal.type === "message" ? terminal.message : undefined) ?? {};
  const reason = refusal ? "error" : message.stopReason;
  const status = reason === "stop" || reason === "length" ? "completed"
    : reason === "aborted" || reason === "error" ? reason : undefined;
  if (!status) return null;
  return {
    status, entryId: terminal.id, timestamp: terminal.timestamp,
    ...(!refusal ? { assistant: message } : {}),
    ...(status === "error" ? { error: {
      provider: message.provider, model: message.model, api: message.api,
      message: message.errorClassificationMessage ?? message.errorMessage,
      httpStatus: message.errorStatus, errorId: message.errorId,
    } } : {}),
  };
}
