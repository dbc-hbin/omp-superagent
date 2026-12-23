import { closeSync, constants, fstatSync, openSync, readSync, type Stats } from "node:fs";
import { hasFsCode } from "@oh-my-pi/pi-utils/fs-error";

/** Read only the bounded private regular file inspected by the caller. */
export function readExitRecord(path: string, expected: Stats | undefined): unknown {
  if (!expected?.isFile() || expected.uid !== process.getuid?.() || expected.size > 4096
    || (expected.mode & 0o477) !== 0o400) return null;
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) {
    if (hasFsCode(error, "EACCES") || hasFsCode(error, "EPERM")) return null;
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
    try { return JSON.parse(bytes.toString("utf8")); }
    catch (error) {
      if (error instanceof SyntaxError) return null;
      throw error;
    }
  } finally { closeSync(fd); }
}
