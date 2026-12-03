import { expect, test } from "bun:test";
import { workerMountInfoOverlap } from "../src/worker/worker-mount-boundary";

const ext4 = "1 9 8:1 / / rw - ext4 /dev/root rw\n";

test("a bind mount rooted at a private descendant conflicts below its visible mount point", () => {
  const overlaps = workerMountInfoOverlap(ext4 +
    "2 1 8:1 /private\\040state/sessions /tmp/session\\040view rw shared:1 - ext4 /dev/root rw\n");

  expect(overlaps("/tmp/session view/project", "/private state")).toBe(true);
});

test.each([
  ["/alternate", "/workspace/one", true],
  ["/workspace/one", "/alternate", true],
  ["/alternate", "/workspace/one-sibling", false],
] as const)("a nested mounted alias is checked for %s and %s", (left, right, conflict) => {
  const overlaps = workerMountInfoOverlap(ext4 +
    "2 1 8:1 /elsewhere /alternate rw - ext4 /dev/root rw\n" +
    "3 2 8:1 /workspace/one/source /alternate/import rw - ext4 /dev/root rw\n");

  expect(overlaps(left, right)).toBe(conflict);
});

test("an overmount hides deeper mount points attached to its old parent", () => {
  const overlaps = workerMountInfoOverlap(ext4 +
    "2 1 8:1 /unrelated /bridge/deeper rw - ext4 /dev/root rw\n" +
    "3 1 8:1 /workspace/one/source /bridge rw - ext4 /dev/root rw\n");

  expect(overlaps("/bridge/deeper", "/workspace/one")).toBe(true);
});

test("disjoint directories in one overlay can coexist, including a disjoint view through a bind mount", () => {
  const overlaps = workerMountInfoOverlap(ext4 +
    "2 1 0:27 / /container rw - overlay overlay rw\n" +
    "3 2 0:27 /work /container/alias rw - overlay overlay rw\n");

  expect(overlaps("/container/work/one", "/container/alias/two")).toBe(false);
});

test("unrelated local devices do not conflict just because their filesystem-relative names match", () => {
  const overlaps = workerMountInfoOverlap(ext4 +
    "2 1 8:2 / /external rw - ext4 /dev/other rw\n");

  expect(overlaps("/project", "/external/project")).toBe(false);
});

test("an incomplete mount table cannot establish independent workspaces", () => {
  const overlaps = workerMountInfoOverlap(ext4 +
    "2 1 8:1 /workspace/one/source /alternate rw - ext4 /dev/root rw");

  expect(overlaps("/workspace/one", "/alternate")).toBe(true);
});
