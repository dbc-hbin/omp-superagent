import { closeSync, openSync, readSync } from "node:fs";
import { dirname, posix } from "node:path";
import { workerDirectoryIdentity } from "./worker-checkout";
import { workerPathContains } from "./worker-trust";
import { optionalHeadQuery } from "../omp/head-core";

type Directory = { readonly path: string; readonly identity: string };
type FilesystemPath = { readonly device: string; readonly root: string; readonly filesystem: string };
type Mount = FilesystemPath & { readonly id: string; readonly parent: string; readonly point: string };
type MountTable = { readonly root: Mount; readonly mounts: readonly Mount[] };
type MountOverlap = (left: string, right: string) => boolean;
const mountInfoLimit = 1024 * 1024;
const mountLimit = 4096;
const footprintLimit = 128;
const localFilesystems = new Set(["ext2", "ext3", "ext4", "xfs", "tmpfs", "overlay"]);

function mountPath(field: string): string | undefined {
  if (!field.startsWith("/") || /\\(?!040|011|012|134)/u.test(field) || field.includes("\0")) return;
  const path = field.replace(/\\(040|011|012|134)/gu, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)));
  if (posix.normalize(path) === path && (path === "/" || !path.endsWith("/"))) return path;
}

function parseMountInfo(text: string): MountTable | undefined {
  if (text.length > mountInfoLimit || !text.endsWith("\n")) return;
  const mounts: Mount[] = [];
  const ids = new Set<string>();
  for (const line of text.slice(0, -1).split("\n")) {
    const fields = line.split(" ");
    const [id, parent, device, rawRoot, rawPoint] = fields;
    const separator = fields.indexOf("-", 6);
    if (mounts.length === mountLimit || !/^\d+$/u.test(id) || ids.has(id) || !/^\d+$/u.test(parent)
      || !/^\d+:\d+$/u.test(device) || !rawRoot || !rawPoint || separator < 6
      || fields.length !== separator + 4 || fields.includes("")) return;
    const root = mountPath(rawRoot);
    const point = mountPath(rawPoint);
    if (!root || !point) return;
    ids.add(id);
    mounts.push({ id, parent, device, root, point, filesystem: fields[separator + 1] });
  }
  const roots = mounts.filter(mount => mount.point === "/" && (mount.id === mount.parent || !ids.has(mount.parent)));
  if (roots.length !== 1) return;
  const [root] = roots;
  for (const mount of mounts) {
    if (mount === root) continue;
    if (!ids.has(mount.parent) || mount.id === mount.parent) return;
  }
  return { root, mounts };
}

const mountCore = optionalHeadQuery({ omp_worker_mount_candidates_v1: {
  args: ["ptr", "u32", "ptr", "u32", "ptr", "u32", "ptr"], returns: "u32",
} });

function candidateFilter(mounts: readonly Mount[]) {
  if (process.platform === "win32") return;
  const scan = mountCore()?.omp_worker_mount_candidates_v1;
  if (!scan) return;
  const ends = new Uint32Array(mounts.length), indices = new Uint32Array(mounts.length);
  let offset = 0;
  const points = Buffer.from(mounts.map((mount, index) => {
    ends[index] = offset += Buffer.byteLength(mount.point);
    return mount.point;
  }).join(""));
  // A single immutable mountinfo snapshot backs every comparison in this decision.
  // Keep the original objects: parent selection, duplicates and identity checks stay in JS.
  return (path: string): Mount[] | undefined => {
    const normalized = posix.resolve(path);
    if (normalized.length > mountInfoLimit) return;
    const query = Buffer.from(normalized);
    const found = scan(points, points.length, ends, ends.length, query, query.length, indices);
    if (!found) return;
    return Array.from(indices.subarray(0, found - 1), i => mounts[i]);
  };
}

function mountFootprint(path: string, table: MountTable, related = table.mounts): readonly FilesystemPath[] | undefined {
  let owner = table.root;
  // Follow mounts in traversal order, not the longest textual prefix. A
  // deeper mount of the old parent can be hidden by an earlier mount.
  for (;;) {
    let next: Mount | undefined;
    for (const mount of related) {
      if (mount === table.root || mount.parent !== owner.id) continue;
      if (!workerPathContains(mount.point, path)) continue;
      if (mount.point === next?.point) return;
      if (!next || mount.point.length < next.point.length) next = mount;
    }
    if (!next) break;
    if (!workerPathContains(owner.point, next.point)) return;
    owner = next;
  }
  if (!localFilesystems.has(owner.filesystem)) return;
  const footprint: FilesystemPath[] = [{ ...owner, root: posix.join(owner.root, posix.relative(owner.point, path)) }];
  for (const mount of related) {
    if (mount.point === path || !workerPathContains(path, mount.point)) continue;
    if (footprint.length === footprintLimit || !localFilesystems.has(mount.filesystem)) return;
    // Include all nested views, even if covered; overestimating conflicts is safe.
    footprint.push(mount);
  }
  return footprint;
}

/** Compare filesystem-relative Linux mount footprints. Unknown topology is not separation. */
export function workerMountInfoOverlap(text: string): MountOverlap {
  const mounts = parseMountInfo(text);
  const candidates = mounts && candidateFilter(mounts.mounts);
  return (left, right) => {
    if (!mounts) return true;
    const first = mountFootprint(left, mounts, candidates?.(left));
    const second = mountFootprint(right, mounts, candidates?.(right));
    if (!first || !second) return true;
    return first.some(a => second.some(b => a.device === b.device
      ? workerPathContains(a.root, b.root) || workerPathContains(b.root, a.root)
      // Mountinfo does not identify an overlay's backing trees across views.
      : a.filesystem === "overlay" || b.filesystem === "overlay"));
  };
}

function readMountOverlap(): MountOverlap {
  try {
    const fd = openSync("/proc/self/mountinfo", "r");
    try {
      const bytes = Buffer.allocUnsafe(mountInfoLimit + 1);
      for (let length = 0; length <= mountInfoLimit;) {
        const read = readSync(fd, bytes, length, bytes.length - length, null);
        if (read === 0)
          return workerMountInfoOverlap(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, length)));
        length += read;
      }
    } finally { closeSync(fd); }
  } catch (error) {
    if (!(error instanceof TypeError) && !(error instanceof Error && "code" in error)) throw error;
  }
  return () => true;
}

function hasAncestor(path: string, identity: string): boolean {
  for (let dir = path; ; dir = dirname(dir)) {
    if (workerDirectoryIdentity(dir) === identity) return true;
    if (dirname(dir) === dir) return false;
  }
}

/** Reuse one mount snapshot within a single placement or ledger decision. */
export function workerPathsOverlap(): (left: Directory, right: Directory) => boolean {
  let mountOverlap: MountOverlap | undefined;
  return (left, right) => {
    if (workerPathContains(left.path, right.path) || workerPathContains(right.path, left.path)
      || hasAncestor(left.path, right.identity) || hasAncestor(right.path, left.identity)) return true;
    if (process.platform === "linux" && (mountOverlap ??= readMountOverlap())(left.path, right.path)) return true;
    // An old binding may have moved below an otherwise unrelated path.
    return workerDirectoryIdentity(left.path) !== left.identity || workerDirectoryIdentity(right.path) !== right.identity;
  };
}
