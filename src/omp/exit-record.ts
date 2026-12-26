import { closeSync, constants, fstatSync, openSync, readSync, type Stats } from "node:fs";
import { hasFsCode } from "@oh-my-pi/pi-utils/fs-error";
import { tryParseJson } from "@oh-my-pi/pi-utils/json";

/** Only ESRCH proves absence; invalid or inaccessible PIDs cannot release a host. */
export function pidMayBeAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return !hasFsCode(error, "ESRCH"); }
}

export function permissionDenied(error: unknown): boolean {
  return hasFsCode(error, "EACCES") || hasFsCode(error, "EPERM");
}

/** Read only the bounded private regular file inspected by the caller. */
export function readExitRecord(path: string, expected: Stats | undefined): unknown {
  if (!expected?.isFile() || expected.uid !== process.getuid?.() || expected.size > 4096
    || (expected.mode & 0o477) !== 0o400) return null;
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) {
    if (permissionDenied(error)) return null;
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (expected.dev !== stat.dev || expected.ino !== stat.ino || stat.size !== expected.size
      || stat.mode !== expected.mode || stat.uid !== expected.uid || stat.ctimeMs !== expected.ctimeMs) return null;
    const bytes = Buffer.alloc(stat.size);
    if (readSync(fd, bytes) !== bytes.length) return null;
    const after = fstatSync(fd);
    if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs) return null;
    return tryParseJson(bytes.toString("utf8"));
  } finally { closeSync(fd); }
}
