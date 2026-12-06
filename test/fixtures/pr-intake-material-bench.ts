// Run each artifact/implementation in a fresh process for independent peak RSS.
import { resolve } from "node:path";
import { readIntakeDiff } from "../../src/pr/pr-intake-material";
import { materialFixture, type MaterialFile, target } from "./pr-intake-diff";

const line = (i: number) => "export const item" + i + ' = { name: "service-' + i + '", active: true };';
const source = Array.from({ length: 1440 }, (_, i) => line(i));
const sourceBytes = source.join("\n") + "\n";
const block = (n: number, text: string) => "@@ -" + (n + 1) + " +" + (n + 1) + " @@\n-" + source[n] + "\n+" + text;
const edits = [12, 720, 1438];
const sparse = source.slice();
for (const index of edits) sparse[index] = line(index).replace("true", "false");
const dense = Array.from({ length: 118 }, (_, i) => line(i).replace("true", "false"));
const table = Array.from({ length: 780 }, (_, i) => "r" + String(i).padStart(3, "0") + ",0");
const changedTable = table.map(item => item.slice(0, -1) + "1");
const boundary = (rows: number): MaterialFile[] => {
  const changed = [...changedTable.slice(0, rows), ...table.slice(rows)];
  const suffix = ("# realistic metadata sentinel, unchanged by the PR\n").repeat(210);
  return Array.from({ length: 4 }, () => ({ before: table.join("\n") + "\n" + suffix,
    after: changed.join("\n") + "\n" + suffix,
    patch: ["@@ -1," + rows + " +1," + rows + " @@",
      ...table.slice(0, rows).map(text => "-" + text), ...changed.slice(0, rows).map(text => "+" + text)].join("\n"),
    additions: rows, deletions: rows }));
};

const fixtures: Record<string, MaterialFile[]> = {
  small: [{ before: "old\n", after: "new\n", patch: "@@ -1 +1 @@\n-old\n+new" }],
  sparse: Array.from({ length: 16 }, () => ({ before: sourceBytes, after: sparse.join("\n") + "\n",
    patch: edits.map(i => block(i, sparse[i]!)).join("\n"), additions: edits.length, deletions: edits.length })),
  oneLine: [{ before: "//" + "a".repeat(94 * 1024) + "\nold\n", after: "//" + "a".repeat(94 * 1024) + "\nnew\n",
    patch: "@@ -2 +2 @@\n-old\n+new" }],
  dense: Array.from({ length: 4 }, () => ({ before: sourceBytes, after: [...dense, ...source.slice(dense.length)].join("\n") + "\n",
    patch: ["@@ -1," + dense.length + " +1," + dense.length + " @@",
      ...source.slice(0, dense.length).map(text => "-" + text), ...dense.map(text => "+" + text)].join("\n"),
    additions: dense.length, deletions: dense.length })),
  denseCsv: Array.from({ length: 4 }, () => ({ before: table.join("\n") + "\n", after: changedTable.join("\n") + "\n",
    patch: ["@@ -1," + table.length + " +1," + table.length + " @@",
      ...table.map(text => "-" + text), ...changedTable.map(text => "+" + text)].join("\n"),
    additions: table.length, deletions: table.length })),
  sparseNear: boundary(1),
  belowLineThreshold: boundary(255),
  atLineThreshold: boundary(256),
};
const scenario = process.argv[2] ?? "sparse";
const material = fixtures[scenario];
if (!material) throw new Error("Unknown fixture: " + scenario);
const fixture = materialFixture(material);
const reference = process.argv[4];
const run: typeof readIntakeDiff = reference ? (await import(resolve(reference))).readIntakeDiff : readIntakeDiff;
const read = () => run(fixture.session, target);
const samples = [];
const iterations = Number(process.argv[3] ?? 80);
for (let i = 0; i < (scenario === "small" ? 1000 : 45); i++) await read();
Bun.gc(true);
const usage = process.cpuUsage();
for (let i = 0; i < iterations; i++) {
  const time = performance.now();
  const value = await read();
  samples.push(performance.now() - time);
  if (value.files.length !== material.length) throw new Error("Fixture did not verify");
}
const cpu = process.cpuUsage(usage);
samples.sort((a, b) => a - b);
console.log(JSON.stringify({ scenario, iterations, files: material.length,
  blobBytes: Buffer.byteLength(material[0]!.before ?? ""), patchBytes: Buffer.byteLength(material[0]!.patch!),
  p50ms: samples[Math.floor(samples.length * 0.50)], p90ms: samples[Math.floor(samples.length * 0.90)],
  cpuMsPerCall: (cpu.user + cpu.system) / iterations / 1000, peakRssKiB: process.resourceUsage().maxRSS }));
