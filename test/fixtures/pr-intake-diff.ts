import { createHash } from "node:crypto";
import { parseWire } from "../../src/pr/pr-github-schema";
import type { readIntakeDiff } from "../../src/pr/pr-intake-material";

type Session = Parameters<typeof readIntakeDiff>[0];
const root = "repos/owner/repo";
const pr = root + "/pulls/7";
const head = "a".repeat(40), base = "b".repeat(40), mergeBase = "c".repeat(40);
const owner = { id: 17, login: "Owner", type: "User" };
const repo = { id: 23, full_name: "Owner/Repo", owner };
export const target = { number: 7, head, identity: { repositoryId: repo.id, ownerId: owner.id } };

export type MaterialFile = {
  readonly before: string | Uint8Array | null;
  readonly after: string | Uint8Array | null;
  readonly patch?: string;
  readonly additions?: number;
  readonly deletions?: number;
  readonly changes?: number;
};

export function materialFixture(files: readonly MaterialFile[], record = false) {
  const wire = new Map<string, string>();
  const set = (endpoint: string, ...value: unknown[]) => wire.set(endpoint, JSON.stringify(value));
  const calls: string[] = [];
  const rows = files.map(({ before, after, patch, additions = 1, deletions = 1, changes = additions + deletions }, i) => {
    const filename = "fixture-" + String(i).padStart(2, "0") + ".ts";
    function blob(text: NonNullable<MaterialFile["before"]>) {
      const data = typeof text === "string" ? Buffer.from(text, "utf8") : Buffer.from(text);
      const sha = createHash("sha1").update("blob " + data.length + "\0").update(data).digest("hex");
      set(root + "/git/blobs/" + sha, { sha, encoding: "base64", size: data.length, content: data.toString("base64") });
      return sha;
    }
    const beforeSha = before === null ? null : blob(before);
    const afterSha = after === null ? null : blob(after);
    const status = before === null ? "added" : after === null ? "removed" : "modified";
    return { beforeSha, afterSha, file: { filename, status, sha: afterSha ?? beforeSha, additions, deletions, changes, patch } };
  });
  function tree(revision: string, sha: string, side: "beforeSha" | "afterSha") {
    set(root + "/git/commits/" + revision, { sha: revision, tree: { sha } });
    set(root + "/git/trees/" + sha, { sha, truncated: false, tree: rows.flatMap(row => row[side] === null ? [] :
      [{ path: row.file.filename, sha: row[side], type: "blob", mode: "100644" }]) });
  }
  tree(mergeBase, "1".repeat(40), "beforeSha");
  tree(head, "2".repeat(40), "afterSha");
  const material = rows.map(row => row.file);
  set("user", owner);
  set(root, repo);
  set(pr, { number: 7, state: "open", merged: false, draft: false, title: "fixture", user: { id: 31, login: "Author" },
    changed_files: rows.length, additions: material.reduce((sum, row) => sum + row.additions, 0),
    deletions: material.reduce((sum, row) => sum + row.deletions, 0),
    head: { sha: head, ref: "edit", repo }, base: { sha: base, ref: "main", repo } });
  set(pr + "/files?per_page=100", material);
  set(root + "/compare/" + base + "..." + head + "?per_page=100", { status: "diverged", base_commit: { sha: base },
    merge_base_commit: { sha: mergeBase }, total_commits: 1, commits: [{ sha: head }], files: material });
  const session: Session = { repository: "owner/repo", owner: "owner", root, env: {}, async get(endpoint, schema) {
    if (record) calls.push(endpoint);
    const value = wire.get(endpoint);
    if (value === undefined) throw new Error("No fixture for read " + endpoint);
    return parseWire(schema, value);
  } };
  return { session, calls };
}
