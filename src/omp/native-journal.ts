import { constants, type Stats } from "node:fs";
import { open, stat, type FileHandle } from "node:fs/promises";
import { sessionHeaderFromPrefix } from "@oh-my-pi/pi-coding-agent/session/session-header-id";
import { visitEntriesFromFileStream } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import type { FileEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { isRecord } from "@oh-my-pi/pi-utils";

const HEADER_LIMIT = 1024 * 1024;
const CHUNK_BYTES = 16 * 1024;

type FileIdentity = Pick<Stats, "dev" | "ino">;
type Journal = { readonly file: FileHandle; readonly initial: Stats };

export class NativeJournalFormatError extends Error {
  constructor() { super("Unrecognized or incomplete native session journal"); }
}

function sameFile(left: FileIdentity, right: FileIdentity): boolean {
  return left.ino === right.ino && left.dev === right.dev;
}

async function openJournal(path: string, expected?: FileIdentity): Promise<Journal | undefined> {
  let file: FileHandle;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | (expected ? constants.O_NOFOLLOW : 0));
  } catch (error) {
    if (error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR"))
      return undefined;
    throw error;
  }
  try {
    const initial = await file.stat();
    if (!initial.isFile() || expected && !sameFile(initial, expected)) throw new NativeJournalFormatError();
    return { file, initial };
  } catch (error) {
    await file.close();
    throw error;
  }
}

function headerId(prefix: Buffer): string | undefined {
  return sessionHeaderFromPrefix(prefix)?.header.id;
}

/** Read a bounded identity prefix. Only a missing path is reported as absent. */
export async function readNativeSessionId(path: string, expected?: FileIdentity): Promise<string | undefined> {
  const journal = await openJournal(path, expected);
  if (!journal) return undefined;
  try {
    const limit = Math.min(journal.initial.size, HEADER_LIMIT);
    let prefix = Buffer.alloc(0);
    while (prefix.length < limit) {
      const remaining = Math.min(limit - prefix.length, Math.max(CHUNK_BYTES, prefix.length));
      const chunk = Buffer.allocUnsafe(remaining);
      const { bytesRead } = await journal.file.read(chunk, 0, remaining, prefix.length);
      if (!bytesRead) break;
      const read = chunk.subarray(0, bytesRead);
      prefix = prefix.length ? Buffer.concat([prefix, read]) : read;
      const id = headerId(prefix);
      if (id !== undefined) {
        if (!sameFile(journal.initial, await stat(path))) throw new NativeJournalFormatError();
        return id;
      }
    }
    throw new NativeJournalFormatError();
  } finally { await journal.file.close(); }
}

/** Visit one complete snapshot through the original descriptor; OMP owns record decoding. */
export async function visitNativeJournal(
  path: string, sessionId: string, visit: (entry: FileEntry) => void = () => {},
): Promise<boolean> {
  const journal = await openJournal(path);
  if (!journal) throw new NativeJournalFormatError();
  const { file } = journal;
  try {
    const initial = await file.stat({ bigint: true });
    const size = Number(initial.size);
    if (!size || !Number.isSafeInteger(size)) return false;
    let valid = true;
    let headerSeen = false;
    let consumed = 0;
    await visitEntriesFromFileStream(`/dev/fd/${file.fd}`, entry => {
      const value: unknown = entry;
      if (!isRecord(value) || typeof value.type !== "string") return valid = false;
      if (!headerSeen) {
        headerSeen = true;
        if (value.type !== "session" || !sessionId || value.id !== sessionId) return valid = false;
      } else if (value.type === "session" || value.type === "title") return valid = false;
      visit(entry);
    }, {
      maxBytes: size, throwIfMissing: true, shouldContinue: () => valid,
      onMalformedRecord: () => { valid = false; },
      onBytesConsumed: count => { consumed += count; },
    });
    const after = await stat(path, { bigint: true });
    return valid && headerSeen && consumed === size
      && (["dev", "ino", "size", "mtimeNs", "ctimeNs"] as const).every(key => initial[key] === after[key]);
  } finally { await file.close(); }
}
