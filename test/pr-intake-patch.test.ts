import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readIntakeBlob } from "../src/pr/pr-intake-tree";
import { parseWire } from "../src/pr/pr-github-schema";
import { readIntakeDiff as read, serializeIntakeDiff } from "../src/pr/pr-intake-material";
import { materialFixture, type MaterialFile, target } from "./fixtures/pr-intake-diff";

test("large line-wrapped Git blobs preserve exact bytes and reject noncanonical encodings", async () => {
  const raw = Buffer.from("\ufeff" + "한글".repeat(683) + "!!");
  const oid = createHash("sha1").update(`blob ${raw.length}\0`).update(raw).digest("hex");
  const encoded = raw.toString("base64"), folded = encoded.replace(/.{59}/g, line => line + "\n");
  const make = (content: string, size = raw.length) => {
    const session: Parameters<typeof readIntakeBlob>[0] = { ...materialFixture([]).session,
      get: async (_endpoint, schema) => parseWire(schema, JSON.stringify([{ sha: oid, size, encoding: "base64", content }])) };
    return readIntakeBlob(session, oid, 96 * 1024);
  };
  expect(await make(folded)).toBe(raw.toString("utf8"));
  for (const bad of [folded + "=", folded.slice(0, -1), ...["\r\n", " ", "\t", "\f", "\uD800"].map(b => folded.replace("\n", b)),
    "A" + folded.slice(1)])
    await expect(make(bad)).rejects.toThrow("GitHub PR observation response was invalid or incomplete");
  await expect(make(folded, raw.length + 1)).rejects.toThrow("GitHub PR observation response was invalid or incomplete");
});

const patch = "@@ -1 +1 @@\n-old\n+new";
const simple = { before: "old\n", after: "new\n", patch };
const marker = "\\ No newline at end of file";
const refusal = "GitHub returned an unsupported, incomplete or truncated file patch.";
const unicodePadding = "// shared reference line: café 東京 🌳\n".repeat(287);
const exactCalls = ["user", "repos/owner/repo", "repos/owner/repo/pulls/7",
  "repos/owner/repo/pulls/7/files?per_page=100",
  "repos/owner/repo/compare/" + "b".repeat(40) + "..." + "a".repeat(40) + "?per_page=100",
  "repos/owner/repo/git/commits/" + "c".repeat(40), "repos/owner/repo/git/commits/" + "a".repeat(40),
  "repos/owner/repo/git/trees/" + "1".repeat(40), "repos/owner/repo/git/trees/" + "2".repeat(40),
];

test("readIntakeDiff verifies a fixed revision and exact blobs without changing read order", async () => {
  const { session, calls } = materialFixture([simple], true);
  const result = await read(session, target);
  expect(result.files).toEqual([{ filename: "fixture-00.ts", status: "modified", previous_filename: undefined,
    sha: "3e757656cf36eca53338e520d134963a44f793f8", additions: 1, deletions: 1, changes: 2, patch,
    beforeMode: "100644", afterMode: "100644" }]);
  expect(result.mergeBase).toBe("c".repeat(40));
  expect(calls).toEqual([...exactCalls, "repos/owner/repo/git/blobs/3367afdbbf91e638efe983616377c60477cc6612",
    "repos/owner/repo/git/blobs/3e757656cf36eca53338e520d134963a44f793f8", ...exactCalls.slice(0, 3)]);
});

const withHeading = (name: string) => patch.replace("@@\n", "@@ " + name + "\n");
const largeHeader = (n: string) => patch.replace("-1", "-" + n);
const paddedHeader = "@@ -288 +288 @@\n";
const paddedResult = (patchBody: string, before = "old\n", after = "new\n") => ({
  before: unicodePadding + before, after: unicodePadding + after, patch: paddedHeader + patchBody,
});

test.each([
  ["standard hunk with a final LF", { ...simple, patch: patch + "\n" }],
  ["BOM and astral text at the changed line", { before: "\uFEFF東京🌳\n", after: "\uFEFF𝄞e\u0301\n",
    patch: "@@ -1 +1 @@\n-\uFEFF東京🌳\n+\uFEFF𝄞e\u0301" }],
  ["unpaired surrogate in ignored hunk heading", { ...paddedResult("-old\n+new"),
    patch: paddedHeader.replace("@@\n", "@@ \uD800\uDC00\uD800\uFEFF\uDC00\n") + "-old\n+new" }],
  ["wide but bounded offsets with leading zeroes", { ...simple, patch: largeHeader("0".repeat(9000) + "1") }],
  ["append after the last old line", { before: "old\n", after: "old\nnew\n", patch: "@@ -1,0 +2 @@ heading\n+new", deletions: 0 }],
  ["insert at an empty old file", { before: null, after: "new\n", patch: "@@ -0,0 +1 @@\n+new", deletions: 0 }],
  ["remove the last new line", { before: "keep\nold\n", after: "keep\n", patch: "@@ -2 +1,0 @@\n-old", additions: 0 }],
  ["remove entire file", { before: "old\n", after: null, patch: "@@ -1 +0,0 @@\n-old", additions: 0 }],
  ["payload CRLF and non-LF JS terminators", paddedResult("-old\r\u2028\u2029\r\n+new\r\u2028\u2029\r", "old\r\u2028\u2029\r\n", "new\r\u2028\u2029\r\n")],
  ["separate markers for two unterminated lines", paddedResult("-old\n" + marker + "\n+new\n" + marker, "old", "new")],
  ["EOF without LF after an unchanged context line", { before: "old\nkeep", after: "new\nkeep",
    patch: "@@ -1,2 +1,2 @@\n-old\n+new\n keep\n" + marker }],
  ["empty changed lines have LF", { before: "old\n", after: "\n", patch: "@@ -1 +1 @@\n-old\n+" }],
] satisfies [string, MaterialFile][])("accepts %s without altering text", async (_name, entry) => {
  const { session } = materialFixture([entry]);
  const verified = await read(session, target);
  expect(verified.files[0]?.patch).toBe(entry.patch);
  expect(JSON.parse(serializeIntakeDiff(verified)).files[0].patch).toBe(entry.patch);
});

test.each([
  ["another trailing LF", { ...simple, patch: patch + "\n\n" }],
  ["CR patch header terminator", { ...simple, patch: patch.replace("@@\n", "@@\r\n") }],
  ["LS header terminator", { ...simple, patch: patch.replace("@@\n", "@@\u2028\n") }],
  ["PS header terminator", { ...simple, patch: patch.replace("@@\n", "@@\u2029\n") }],
  ["CR inside a heading", { ...simple, patch: withHeading("x\ry") }],
  ["LS inside a heading", { ...simple, patch: withHeading("x\u2028y") }],
  ["PS inside a heading", { ...simple, patch: withHeading("x\u2029y") }],
  ["non-ASCII decimal digits", { ...simple, patch: largeHeader("١") }],
  ["offset beyond safe integer", { ...paddedResult("-old\n+new"), patch: largeHeader("9007199254740993") }],
  ["offset wrapping u32", { ...paddedResult("-old\n+new"), patch: largeHeader("4294967584").replace("+1", "+288") }],
  ["infinite hunk offset", { ...paddedResult("-old\n+new"), patch: largeHeader("9".repeat(380)) }],
  ["infinite hunk count", { ...paddedResult("-old\n+new"), patch: paddedHeader.replace("-288", "-288," + "9".repeat(380)) + "-old\n+new" }],
  ["empty counts on both sides", { ...simple, patch: "@@ -0,0 +0,0 @@\n-old\n+new" }],
  ["nonzero range starting at zero", { ...simple, patch: largeHeader("0") }],
  ["unsupported hunk grammar", { ...simple, patch: patch.replace("+1", "+1,") }],
  ["out-of-order hunk", { ...simple, patch: patch + "\n" + patch }],
  ["patch with one hunk omitting a separate edit", paddedResult("-old\n+new", "old\nfixed\n", "new\nchanged\n")],
  ["unequal skipped leading bytes", { ...paddedResult("-old\n+new"), after: unicodePadding.replace("café", "cafe") + "new\n" }],
  ["contradictory metadata counts", { ...paddedResult("-old\n+new"), changes: 4294967298 }],
  ["missing EOF marker", paddedResult("-old\n+new", "old\n", "new")],
  ["extra EOF marker", paddedResult("-old\n+new\n" + marker)],
  ["marker after a header", paddedResult(marker + "\n-old\n+new")],
  ["two markers for one payload", paddedResult("-old\n+new\n" + marker + "\n" + marker, "old\n", "new")],
  ["empty unterminated line", paddedResult("-old\n+\n" + marker, "old\n", "")],
  ["replacement character substituted for a high surrogate", paddedResult("-old\n+\uD800", "old\n", "\uFFFD\n")],
  ["replacement character substituted for a low surrogate", paddedResult("-old\n+\uDC00", "old\n", "\uFFFD\n")],
] satisfies [string, MaterialFile][])("refuses %s at the patch boundary", async (_name, entry) => {
  const { session, calls } = materialFixture([entry], true);
  await expect(read(session, target)).rejects.toThrow(refusal);
  expect(calls.slice(0, exactCalls.length)).toEqual(exactCalls);
  expect(calls.slice(exactCalls.length)).toMatchObject([expect.stringContaining("/git/blobs/"), expect.stringContaining("/git/blobs/")]);
});

test("byte-based limits and verified blob failures retain their existing boundary", async () => {
  const exactPatch = withHeading("é".repeat((16 * 1024 - Buffer.byteLength(withHeading(""))) >> 1)
    + "x".repeat((16 * 1024 - Buffer.byteLength(withHeading(""))) % 2));
  expect(Buffer.byteLength(exactPatch)).toBe(16 * 1024);
  const exactBlob = "a".repeat(96 * 1024 - 5) + "\n";
  const full = { before: "old\n" + exactBlob, after: "new\n" + exactBlob, patch: exactPatch };
  const valid = await read(materialFixture([full, full, full, full]).session, target);
  expect(valid.files.map(file => file.patch)).toEqual([exactPatch, exactPatch, exactPatch, exactPatch]);
  for (const [files, callCount, message] of [
    [[{ ...simple, patch: exactPatch.replace("\n-old", "x\n-old") }], 5, "patch exceeds the review size limit"],
    [[full, full, full, full, simple], 5, "material exceeds the total size limit"],
    [[{ ...full, before: full.before + "x" }], 10, "Static review unavailable"],
    [[{ ...simple, before: new Uint8Array([0xed, 0xa0, 0x80]) }], 10, "Static review unavailable"],
    [[{ ...simple, before: "old\0\n" }], 10, "Static review unavailable"],
    [[{ ...simple, patch: undefined }], 5, "omitted a file patch"],
  ] satisfies [MaterialFile[], number, string][]) {
    const { session, calls } = materialFixture(files, true);
    await expect(read(session, target)).rejects.toThrow(message);
    expect(calls).toHaveLength(callCount);
  }
});

test("reconstructs seeded two-hunk edits across unchanged Unicode spans and rejects a partial patch", async () => {
  let seed = 155831;
  const rnd = (range: number) => ((seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) >>> 8) % range;
  const words = ["LF", "", "ᄄ", "\r", "\u2028", "\u2029", "𠮷", "\uFEFF", "@@  "];
  for (let i = 0; i < 80; i++) {
    const initial = Array.from({ length: 28 }, () => words[rnd(words.length)]!);
    const revised = initial.slice();
    const x = 1 + rnd(9), y = 13 + rnd(13), large = i % 2 === 0;
    const prefix = large ? unicodePadding : "", offset = large ? 287 : 0;
    revised[x] += "α";
    revised[y] += "β";
    const hunk = (n: number) => "@@ -" + (offset + n + 1) + " +" + (offset + n + 1) + " @@ section\n-"
      + initial[n] + "\n+" + revised[n];
    const entry = { before: prefix + initial.join("\n") + "\n", after: prefix + revised.join("\n") + "\n",
      patch: hunk(x) + "\n" + hunk(y), additions: 2, deletions: 2 };
    const result = await read(materialFixture([entry]).session, target);
    expect(result.files[0]?.patch).toBe(entry.patch);
    const omitted = { ...entry, patch: hunk(x), additions: 1, deletions: 1 };
    await expect(read(materialFixture([omitted]).session, target)).rejects.toThrow(refusal);
  }
});

test("dense patches preserve Unicode, exact hunk grammar and fallback for lone surrogates", async () => {
  const old = Array.from({ length: 256 }, (_, i) => "before: " + i + " 🛰\r");
  const updated = Array.from({ length: 256 }, (_, i) => "after: " + i + " \uFFFD\r");
  const body = [...old.map(line => "-" + line), ...updated.map(line => "+" + line)].join("\n");
  const header = (prefix = "1", section = "") => "@@ -" + prefix + ",256 +1,256 @@" + section + "\n";
  const dense = { before: old.join("\n") + "\n", after: updated.join("\n") + "\n", additions: 256, deletions: 256 };
  for (const valid of [header("00001") + body, header("1", " section \uD800") + body + "\n"]) {
    const result = await read(materialFixture([{ ...dense, patch: valid }]).session, target);
    expect(result.files[0]?.patch).toBe(valid);
  }
  for (const invalid of [
    header("4294967297") + body,
    header("9007199254740993") + body,
    header("9".repeat(400)) + body,
    ...["\r", "\u2028", "\u2029"].map(terminator => header("1", " section " + terminator) + body),
    header() + body.replace("\uFFFD", "\uDC00"),
    header() + body + "\n" + marker,
  ]) {
    await expect(read(materialFixture([{ ...dense, patch: invalid }]).session, target)).rejects.toThrow(refusal);
  }
});
