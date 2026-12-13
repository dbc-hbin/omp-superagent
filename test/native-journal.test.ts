import { afterAll, beforeAll, expect, test } from "bun:test";
import { lstat, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { readSessionHeaderId } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { serializeTitleSlot } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import { NativeJournalFormatError, readNativeSessionId } from "../src/omp/native-journal";

let isolated: string;
let executable: string;
beforeAll(async () => {
  isolated = await mkdtemp(join(tmpdir(), "sa-journal-"));
  const build = await Bun.$`cargo build --locked --manifest-path host-owner/Cargo.toml --example native-journal --message-format=json-render-diagnostics`
    .cwd(resolve(import.meta.dir, "..")).quiet();
  for (const line of build.text().trim().split("\n")) {
    const artifact = JSON.parse(line);
    if (artifact.reason === "compiler-artifact" && artifact.target.name === "native-journal"
      && artifact.target.kind.includes("example") && typeof artifact.executable === "string") {
      executable = artifact.executable;
      return;
    }
  }
  throw new Error("Cargo did not report the native-journal example executable");
}, 60_000);
afterAll(async () => { await rm(isolated, { recursive: true, force: true }); });

async function rust(args: string[], input?: unknown) {
  const child = Bun.spawn([executable, ...args], {
    cwd: isolated,
    env: { PATH: "", HOME: isolated, OMP_TEST_BUN: process.execPath,
      OMP_TEST_JOURNAL_HELPER: resolve(import.meta.dir, "../src/host-sdk-helper.ts") },
    stdin: input === undefined ? "ignore" : Buffer.from(JSON.stringify(input)),
    stdout: "pipe", stderr: "pipe", timeout: 5_000,
  });
  const [code, stdout, stderr] = await Promise.all([
    child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
  ]);
  return { code, stdout, stderr };
}

const timestamp = "2026-11-25T08:00:00.000Z";
const titleSlot = serializeTitleSlot({ title: "Journal identity", updatedAt: timestamp });
const sessionId = "managed-native-session";
const header = { type: "session", version: 3, id: sessionId, timestamp, cwd: "/original/cwd" };
const line = (value: unknown) => `${JSON.stringify(value)}\n`;

test.each([
  { format: "current title slot", bytes: titleSlot + line(header), id: sessionId },
  { format: "nonbreaking space before the title slot", bytes: "\u00a0" + titleSlot + line(header), id: sessionId },
  { format: "space and BOM before the title slot", bytes: " \uFEFF" + titleSlot + line(header), id: sessionId },
  { format: "title newline in the next read", bytes: titleSlot.trimEnd() + " ".repeat(16 * 1024) + "\n" + line(header), id: sessionId },
  { format: "slotless header after blank lines", bytes: "\r\n\n" + line(header), id: sessionId },
  { format: "multi-chunk nested header", bytes: line({ metadata: [{ note: '"}\\한'.repeat(4000) }], ...header }), id: sessionId },
  { format: "header with duplicate and escaped keys", bytes: String.raw`{"type":"session","id":"earlier","\u0069d":"managed-native-session"}`, id: sessionId },
  { format: "title slot and header with opaque extension keys", id: sessionId,
    bytes: titleSlot.replace("{", String.raw`{"title\ud800":null,`) + line({ ...header, ["id\uDC00"]: "extension" }) },
  { format: "complete header before a damaged delimiter", bytes: Buffer.concat([Buffer.from(JSON.stringify(header)), Buffer.from([0xff])]), id: sessionId },
  { format: "pre-slot v3", bytes: line(header), id: sessionId },
  { format: "v2", bytes: line({ ...header, version: 2 }), id: sessionId },
  { format: "unversioned v1", bytes: JSON.stringify({ ...header, version: undefined }, null, 2), id: sessionId },
  { format: "unchanged header envelope with newer metadata", bytes: line({ ...header, version: 4 }), id: sessionId },
  { format: "absent path", bytes: null, id: null },
])("Gateway's SDK bridge reads $format identity", async ({ bytes, id }) => {
  const dir = await mkdtemp(join(isolated, "id-"));
  const file = join(dir, "session.jsonl");
  if (bytes !== null) await writeFile(file, bytes);
  expect(await readSessionHeaderId(file) ?? null).toBe(id);
  expect(await readNativeSessionId(file) ?? null).toBe(id);
  const response = await rust(["session-id", file]);
  expect(response).toEqual({ code: 0, stdout: `${JSON.stringify(id)}\n`, stderr: "" });
  if (bytes === null) expect(await Bun.file(file).exists()).toBe(false);
});

test("multi-read worker headers use the SDK string and encoding semantics", async () => {
  const path = join(await mkdtemp(join(isolated, "worker-")), "session.jsonl");
  const prefix = Buffer.from(`{"nested":{"text":${JSON.stringify('{\\"}'.repeat(16384))}},"type":"session","id":"`);
  await writeFile(path, Buffer.concat([prefix, Buffer.from('\\ud800"}'), Buffer.from([0xff])]));
  expect(await readNativeSessionId(path, await stat(path))).toBe("\ud800");
  await writeFile(path, Buffer.concat([prefix, Buffer.from([0xff]), Buffer.from('"}')]));
  expect(await readNativeSessionId(path)).toBe("\uFFFD");
  await writeFile(path, prefix);
  await expect(readNativeSessionId(path)).rejects.toBeInstanceOf(NativeJournalFormatError);
  const damagedTitle = Buffer.from(titleSlot + line(header));
  damagedTitle[damagedTitle.indexOf("Journal identity")] = 0xff;
  for (const bytes of [line({ ...header, id: "" }), damagedTitle]) {
    await writeFile(path, bytes);
    expect(await readNativeSessionId(path)).toBe(await readSessionHeaderId(path));
  }
});

test("Gateway refuses a journal without a leading native header instead of treating it as absent", async () => {
  const dir = await mkdtemp(join(isolated, "id-"));
  const file = join(dir, "session.jsonl");
  const bytes = line({ type: "ref", path: "local://1.log" }) + line({ ...header, id: "private-header-contents" });
  await writeFile(file, bytes);
  const response = await rust(["session-id", file]);
  expect(response.code).toBe(1);
  expect(response.stdout).toBe("");
  expect(response.stderr).not.toContain("private-header-contents");
  expect(await readFile(file, "utf8")).toBe(bytes);
});

test("Gateway's reader accepts ENOTDIR as missing but a directory or oversized header as invalid", async () => {
  const dir = await mkdtemp(join(isolated, "not-file-"));
  const file = join(dir, "prefix");
  await writeFile(file, " ".repeat(1024 * 1024) + line(header));
  expect(await rust(["session-id", join(file, "missing.jsonl")]))
    .toEqual({ code: 0, stdout: "null\n", stderr: "" });
  for (const path of [dir, file]) {
    const result = await rust(["session-id", path]);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
  }
});


const pid = 42;
const ownerPid = 43;
type Row = Readonly<Record<string, unknown>>;
const activation = { type: "custom", id: "activation", parentId: null, timestamp, customType: "session_activation" };
const leaf = { type: "message", id: "answer", parentId: activation.id, timestamp,
  message: { role: "assistant", content: [{ type: "text", text: "Native answer" }], stopReason: "stop" } };
const journalCheckpoint = { activationId: activation.id, leafId: leaf.id };

async function exitFixture(
  journal: string | Buffer | null,
  overrides: Readonly<Record<string, unknown>> = {},
  stage?: (dir: string, receiptPath: string) => Promise<void>,
) {
  const dir = await mkdtemp(join(isolated, "exit-"));
  const sessionFile = join(dir, "session.jsonl");
  const socketPath = join(dir, "host.sock");
  const receiptPath = `${socketPath}.exit.json`;
  if (journal !== null) await writeFile(sessionFile, journal);
  await stage?.(dir, receiptPath);
  const result = await rust(["exit", sessionFile, socketPath], {
    pid, ownerPid, sessionId, nativeActivationId: activation.id, journalCheckpoint, nativeDrainComplete: true,
    workerAttempt: "fixture-attempt", code: 0, signal: null, ...overrides,
  });
  if (journal !== null) expect((await readFile(sessionFile)).equals(Buffer.from(journal))).toBe(true);
  expect((await readdir(dir)).filter(name => name.startsWith("host.sock.exit.json."))).toEqual([]);
  const receipt = Bun.file(receiptPath);
  return { result, receipt: await receipt.exists() ? await receipt.json() : null, receiptPath, sessionFile };
}

test("native exit verifies the SDK checkpoint and permits native disposal metadata after its leaf", async () => {
  const nativeExit = { type: "custom", id: "exit", parentId: leaf.id, timestamp, customType: "session_exit",
    data: { reason: "shutdown", kind: "normal", recordedAt: timestamp } };
  const { result, receipt, receiptPath, sessionFile } = await exitFixture(
    titleSlot + [header, { ...activation, id: "earlier-activation" }, activation, leaf, nativeExit].map(line).join(""));
  expect(result).toEqual({ code: 0, stdout: "", stderr: "" });
  expect(receipt).toEqual({ pid, ownerPid, sessionId, sessionFile, workerAttempt: "fixture-attempt", code: 0,
    signal: null, persisted: true, observationsFlushed: true });
  expect((await stat(receiptPath)).mode & 0o777).toBe(0o600);
});

test.each([
  { condition: "missing activation", entries: [leaf], persisted: false, replace: false },
  { condition: "another activation", entries: [{ ...activation, id: "other" }, leaf], persisted: false, replace: false },
  { condition: "a later activation", entries: [activation, leaf, { ...activation, id: "restarted" }], persisted: false, replace: false },
  { condition: "missing native leaf", entries: [activation], persisted: true, replace: true },
  { condition: "no guarded shutdown checkpoint", entries: [activation, leaf], persisted: true, replace: true,
    overrides: { journalCheckpoint: null } },
  { condition: "an unfinished original turn", entries: [activation, { type: "message", id: "request", parentId: activation.id,
    timestamp, message: { role: "user", content: "Uncertain original request", timestamp: 1 } }], persisted: true, replace: true,
    overrides: { journalCheckpoint: null } },
  { condition: "incomplete native channel drain", entries: [activation, leaf], persisted: true, replace: false,
    overrides: { nativeDrainComplete: false } },
])("exit separates process replacement from graceful flush: $condition", async ({ entries, overrides, persisted, replace }) => {
  const { result, receipt } = await exitFixture([header, ...entries].map(line).join(""), overrides);
  expect(result.code).toBe(replace ? 0 : 1);
  expect(receipt).toMatchObject({ persisted, observationsFlushed: false });
});

test("an empty active branch still requires the exact persisted SDK activation", async () => {
  const { result, receipt } = await exitFixture([header, activation].map(line).join(""),
    { journalCheckpoint: { activationId: activation.id, leafId: null } });
  expect(result.code).toBe(0);
  expect(receipt).toMatchObject({ persisted: true, observationsFlushed: true });
});

test.each([
  { format: "a completed final record without a newline",
    bytes: [header, activation].map(line).join("") + JSON.stringify(leaf) },
  { format: "multiline records",
    bytes: " \uFEFF\u00a0" + titleSlot + [header, activation, leaf].map(value => JSON.stringify(value, null, 2) + "\n").join("") },
  { format: "opaque escaped keys and duplicate IDs resolved by the SDK parser",
    bytes: [header, activation].map(line).join("") +
      line({ ...leaf, ["metadata\uD800"]: "extension" }).replace('"id":', String.raw`"id":"earlier","\u0069d":`) },
  { format: "native UTF-8 replacement in an unrelated body field",
    bytes: Buffer.concat([Buffer.from([header, activation, leaf].map(line).join("") + '{"type":"message","text":"'),
      Buffer.from([0xff]), Buffer.from('"}\n')]) },
])("exit accepts SDK journal syntax: $format", async ({ bytes }) => {
  const { result, receipt } = await exitFixture(bytes);
  expect(result.code, result.stderr).toBe(0);
  expect(receipt).toMatchObject({ persisted: true, observationsFlushed: true });
});

test.each([16382, 16383, 16384, 16385])("SDK handles a body BOM at byte %i", async offset => {
  const records = [header, activation, leaf].map(line).join("");
  const padding = " ".repeat(offset - Buffer.byteLength(records) - 1) + "\n";
  const { result, receipt } = await exitFixture(records + padding + "\uFEFF" + line({ type: "message" }));
  expect(result.code).toBe(0);
  expect(receipt).toMatchObject({ persisted: true, observationsFlushed: true });
});

test.each([
  { condition: "malformed JSON", bytes: [header, activation, leaf].map(line).join("") + "{broken}\n" },
  { condition: "an incomplete final record", bytes: [header, activation, leaf].map(line).join("") + '{"type":' },
  { condition: "another session header", bytes: [{ ...header, id: "other" }, activation, leaf].map(line).join("") },
  { condition: "a repeated header", bytes: [header, activation, leaf, header].map(line).join("") },
])("exit rejects $condition", async ({ bytes }) => {
  const { result, receipt } = await exitFixture(bytes);
  expect(result.code).toBe(1);
  expect(receipt).toMatchObject({ persisted: false, observationsFlushed: false });
});

test("native checkpoint verification does not resolve tool output blobs or spills", async () => {
  const tool: Row = { type: "message", id: "tool", parentId: activation.id, timestamp, message: {
    role: "toolResult", toolCallId: "fixture-spill", toolName: "mcp_fixture", isError: false,
    content: [{ type: "text", text: `${"한글".repeat(8_000)}\nFull output: local://1.log` },
      { type: "image", data: `blob:sha256:${"f".repeat(64)}`, mimeType: "image/png" }],
  } };
  const { result, receipt } = await exitFixture(
    titleSlot + [header, activation, tool, { ...leaf, parentId: "tool" }].map(line).join(""));
  expect(result).toEqual({ code: 0, stdout: "", stderr: "" });
  expect(receipt).toMatchObject({ persisted: true, observationsFlushed: true });
});

test("exit proof fails without publishing a receipt for a missing journal", async () => {
  const { result, receipt, sessionFile } = await exitFixture(null);
  expect(result.code).toBe(1);
  expect(receipt).toBeNull();
  expect(await Bun.file(sessionFile).exists()).toBe(false);
});

test("an exit receipt atomically replaces an old link without modifying its target", async () => {
  const sentinel = "untouched prior receipt target";
  const { result, receiptPath, receipt } = await exitFixture(
    [header, activation, leaf].map(line).join(""), {}, async (dir, path) => {
      const unrelated = join(dir, "old-target");
      await writeFile(unrelated, sentinel);
      await symlink(unrelated, path);
    });
  expect(result.code).toBe(0);
  expect((await lstat(receiptPath)).isFile()).toBe(true);
  expect(await readFile(join(dirname(receiptPath), "old-target"), "utf8")).toBe(sentinel);
  expect(receipt).toMatchObject({ persisted: true, observationsFlushed: true });
});
