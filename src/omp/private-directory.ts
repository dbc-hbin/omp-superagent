import type { Stats } from "node:fs";

/** Keep preflight free of OMP's dotenv loader, including the SDK directory helper's logger. */
export function isPrivateDirectory(stat: Stats): boolean {
  const uid = process.getuid?.();
  return uid !== undefined && stat.uid === uid && stat.isDirectory() && !stat.isSymbolicLink()
    && (stat.mode & 0o777) === 0o700;
}
