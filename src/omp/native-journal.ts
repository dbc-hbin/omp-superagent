import { constants, type Stats } from "node:fs";
import { open, stat, type FileHandle } from "node:fs/promises";
import { sessionHeaderFromPrefix } from "@oh-my-pi/pi-coding-agent/session/session-header-id";

const HEADER_LIMIT = 1024 * 1024;
const CHUNK_BYTES = 16 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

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
  const parsed = sessionHeaderFromPrefix(prefix);
  if (!parsed?.header.id) return undefined;
  // The SDK replaces invalid UTF-8. Identity requires exact prefix bytes;
  // damage after the complete header does not invalidate that identity.
  try {
    utf8.decode(prefix.subarray(0, parsed.end));
  } catch (error) {
    if (error instanceof TypeError) throw new NativeJournalFormatError();
    throw error;
  }
  return parsed.header.id;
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
