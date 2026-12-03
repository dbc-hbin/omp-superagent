import { expect, test } from "bun:test";
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkerLedger } from "../src/worker/worker-ledger";
import type { WorkerPolicy } from "../src/worker/worker-wire";

function withLedger(run: (ledger: WorkerLedger, root: string, policy: WorkerPolicy) => void): void {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "worker-ledger-")));
  const stateDir = join(root, "state");
  mkdirSync(stateDir, { mode: 0o700 });
  const policy: WorkerPolicy = { workerId: "ledger-test", stateDir, capacity: 4,
    command: ["/usr/bin/true"], repos: [], direct: true, pathPlacement: true };
  const ledger = new WorkerLedger(policy);
  try { run(ledger, root, policy); }
  finally {
    ledger.close();
    rmSync(root, { recursive: true, force: true });
  }
}

function directoryRef(laneId: string, cwd: string) {
  const { dev, ino } = lstatSync(cwd, { bigint: true });
  return { laneId, generation: 1, directory: { requested: cwd, cwd, identity: `${dev}:${ino}` } };
}

test("a renamed occupied directory still excludes children and potential ancestors", () => {
  withLedger((ledger, root, policy) => {
    const original = join(root, "workspace");
    const newParent = join(root, "new-parent");
    const moved = join(newParent, "moved");
    const sibling = join(root, "independent");
    mkdirSync(join(original, "child"), { recursive: true });
    mkdirSync(sibling);
    mkdirSync(newParent);
    const launchDigest = "c".repeat(64);
    const resident = ledger.reserve(directoryRef("lane-resident", original), { repoRoot: original, launchDigest }, null);
    const independent = directoryRef("lane-independent", sibling);

    expect(WorkerLedger.workspaceBusy(policy, { ...independent, repoRoot: sibling })).toBe(false);
    ledger.reserve(independent, { repoRoot: sibling, launchDigest }, null);

    renameSync(original, moved);
    mkdirSync(original); // The old pathname is valid again, but owns a different inode.
    const child = directoryRef("lane-child", join(moved, "child"));
    const binding = { repoRoot: child.directory.cwd, launchDigest };
    expect(() => ledger.reserve(child, binding, null)).toThrow("overlapping workspace");
    expect(WorkerLedger.workspaceBusy(policy, { ...child, ...binding })).toBe(true);
    expect(WorkerLedger.workspaceBusy(policy, { ...directoryRef("lane-parent", newParent), repoRoot: newParent })).toBe(true);

    expect(ledger.retire(resident)).toBe(true);
    expect(WorkerLedger.workspaceBusy(policy, { ...child, ...binding })).toBe(false);
    ledger.reserve(child, binding, null);
    expect(new Set(WorkerLedger.occupancy(policy))).toEqual(new Set([independent, child]));
  });
});

test.each([true, false])("disjoint worktrees sharing Git metadata cannot reserve together (directory first: %s)", directoryFirst => {
  withLedger((ledger, root, policy) => {
    const repoRoot = join(root, "main-worktree");
    const linkedRoot = join(root, "linked-worktree");
    const gitDir = join(repoRoot, ".git");
    const metadataPath = join(gitDir, "worktrees", "linked");
    mkdirSync(metadataPath, { recursive: true });
    mkdirSync(linkedRoot);
    const git = { laneId: "lane-exact", generation: 1, repoId: "a".repeat(64), revision: "b".repeat(40), subdir: "" };
    const directory = directoryRef("lane-linked", linkedRoot);
    const { dev, ino } = lstatSync(metadataPath, { bigint: true });
    const common = lstatSync(gitDir, { bigint: true });
    const checkoutIdentity = `${directory.directory.identity}/${common.dev}:${common.ino}/${directory.directory.identity}`;
    const launchDigest = "c".repeat(64);
    const gitBinding = { repoRoot, gitDir, launchDigest };
    const directoryBinding = { repoRoot: linkedRoot, gitDir, launchDigest, checkoutIdentity,
      gitMetadata: { path: metadataPath, identity: `${dev}:${ino}` } };
    const admitGit = () => ledger.reserve(git, gitBinding, null);
    const admitDirectory = () => ledger.reserve(directory, directoryBinding, null);
    if (directoryFirst) admitDirectory();
    else admitGit();

    const competing = directoryFirst ? { ...git, ...gitBinding } : { ...directory, ...directoryBinding };
    expect(WorkerLedger.workspaceBusy(policy, competing)).toBe(true);
    expect(directoryFirst ? admitGit : admitDirectory).toThrow("overlapping workspace");
  });
});

test.each([true, false])("overlapping Git and directory roots cannot reserve together (directory first: %s)", directoryFirst => {
  withLedger((ledger, root, policy) => {
    const repoRoot = join(root, "project");
    const cwd = join(repoRoot, "nested");
    const gitDir = join(repoRoot, ".git");
    const sibling = join(root, "project-sibling");
    for (const dir of [cwd, gitDir, sibling]) mkdirSync(dir, { recursive: true });
    const git = { laneId: "lane-git", generation: 1, repoId: "a".repeat(64), revision: "b".repeat(40), subdir: "" };
    const directory = directoryRef("lane-directory", cwd);
    const launchDigest = "c".repeat(64);
    const admitGit = () => ledger.reserve(git, { repoRoot, gitDir, launchDigest }, null);
    const admitDirectory = () => ledger.reserve(directory, { repoRoot: cwd, launchDigest }, null);
    const first = directoryFirst ? admitDirectory() : admitGit();
    const conflicting = directoryFirst ? admitGit : admitDirectory;

    expect(conflicting).toThrow("overlapping workspace");
    expect(WorkerLedger.occupancy(policy)).toEqual([directoryFirst ? directory : git]);
    const independent = directoryRef("lane-independent", sibling);
    ledger.reserve(independent, { repoRoot: sibling, launchDigest }, null);
    expect(ledger.retire(first)).toBe(true);
    conflicting();
    expect(new Set(WorkerLedger.occupancy(policy))).toEqual(new Set([independent, directoryFirst ? git : directory]));
  });
});

test("directory seals pin the selected path and identity independently of its Git lease root", () => {
  withLedger((ledger, root, policy) => {
    const repoRoot = join(root, "project");
    const cwd = join(repoRoot, "nested");
    const gitDir = join(repoRoot, ".git");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(gitDir);
    const ref = directoryRef("lane-sealed", cwd);
    expect(ledger.confirmRelease(ref, cwd, { observed: null, reconcile: true })).toBe(true);
    const reopened = new WorkerLedger(policy);
    try {
      const { identity, requested } = ref.directory;
      expect(reopened.confirmRelease({ ...ref, directory: { identity, cwd, requested } }, cwd,
        { observed: null, reconcile: false })).toBe(true);
      const { dev, ino } = lstatSync(gitDir, { bigint: true });
      const gitMetadata = { path: gitDir, identity: `${dev}:${ino}` };
      const binding = { repoRoot, gitDir, gitMetadata, launchDigest: "d".repeat(64) };
      expect(() => reopened.reserve(ref, binding, null)).toThrow("sealed and cannot open");
      for (const changed of [{ requested: "~/project/nested" }, { cwd: join(repoRoot, "other") }, { identity: `${identity}0` }]) {
        const successor = { ...ref, generation: 2, directory: { ...ref.directory, ...changed } };
        expect(() => reopened.reserve(successor, binding, null)).toThrow("different durable checkout binding");
      }
      const successor = reopened.reserve({ ...ref, generation: 2 }, binding, null);
      expect(reopened.get(successor.laneId)).toMatchObject({ repoRoot, gitDir, gitMetadata, directory: ref.directory });
      expect(reopened.retire(successor)).toBe(true);
      expect(reopened.get(successor.laneId)).toMatchObject({ phase: "released", gitMetadata });
    } finally { reopened.close(); }
  });
});
