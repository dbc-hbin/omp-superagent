import { createHash } from "node:crypto";
import { type BigIntStats, closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import type { LaneEvidence } from "./lane-report";

export function fileEvidence(path: string, cwd: string, scope?: { expected: BigIntStats; deadline: number }): LaneEvidence {
  const source = resolve(cwd, path);
  const ref = realpathSync(source);
  if (scope && ref !== source) throw new Error("File is not canonical");
  // Nonblocking prevents a raced FIFO from hanging; no-follow pins the canonical file.
  const fd = openSync(ref, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd, { bigint: true });
    if (!before.isFile()) throw new Error("Lane file evidence must be a regular file");
    if (scope && (before.dev !== scope.expected.dev || before.ino !== scope.expected.ino || before.nlink !== 1n ||
      before.ctimeNs !== scope.expected.ctimeNs || before.size > 128n * 1024n * 1024n))
      throw new Error("File changed or exceeded completion-check limits");
    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(Math.min(Number(before.size), 256 * 1024));
    let bytes = 0n;
    while (bytes < before.size) {
      if (scope && performance.now() >= scope.deadline) throw new Error("File proof timed out");
      const count = readSync(fd, buffer, 0, buffer.length, null);
      if (!count) break;
      hash.update(buffer.subarray(0, count));
      bytes += BigInt(count);
    }
    const after = fstatSync(fd, { bigint: true });
    const current = lstatSync(ref, { bigint: true });
    if (!current.isFile() || realpathSync(source) !== ref || bytes !== before.size ||
        [after, current].some(stat => stat.dev !== before.dev || stat.ino !== before.ino ||
          stat.size !== before.size || stat.mtimeNs !== before.mtimeNs || stat.ctimeNs !== before.ctimeNs)) {
      throw new Error("Lane file evidence changed while being read");
    }
    return { kind: "file", ref, fingerprint: hash.digest("hex") };
  } finally {
    closeSync(fd);
  }
}
