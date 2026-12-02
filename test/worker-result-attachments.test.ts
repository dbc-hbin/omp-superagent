import { afterEach, expect, test } from "bun:test";
import { linkSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync,
  truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { WorkerResultAttachments } from "../src/worker/worker-result-attachments";
import { WORKER_RESULT_CHUNK, WORKER_RESULT_GRACE_MS, WORKER_RESULT_MARKER, WORKER_RESULT_TRANSFER_MS } from "../src/worker/worker-result-wire";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = realpathSync(mkdtempSync("/tmp/sa-worker-result-"));
  roots.push(root);
  const cwd = join(root, "checkout");
  mkdirSync(cwd);
  const agentDir = join(cwd, "private-state");
  mkdirSync(agentDir);
  const { dev, ino } = lstatSync(cwd, { bigint: true });
  let now = 0;
  const worker = new WorkerResultAttachments(`${dev}:${ino}`, () => now);
  worker.setActive(true);
  const scope = { cwd, sessionId: "worker", sessionFile: join(root, "state/sessions/lane/session.jsonl"),
    agentDir, configPath: join(root, "state/run/.launch/config.json") };
  const sourceId = "discord:2:42:original";
  const requestToken = crypto.randomUUID();
  const details = (toolCallId: string, path: string, source = sourceId) => ({ sourceId: source, toolCallId, path,
    sessionId: scope.sessionId, sessionFile: scope.sessionFile });
  const admit = (path: string, source: string, token: string) => {
    const carrier = Buffer.from(JSON.stringify({ path, sourceId: source, token })).toString("base64url");
    worker.observeOwnerInput(`User work\n\n\`\`\`superagent-runtime-context\n${WORKER_RESULT_MARKER}${carrier}\n\`\`\``);
  };
  const nominate = (toolCallId: string, path: string, source = sourceId, token = requestToken) => {
    worker.observe({ type: "tool_execution_start", toolName: "result_attach", toolCallId, args: { sourceId: source, path } });
    worker.observe({ type: "tool_execution_end", toolName: "result_attach", toolCallId, isError: false,
      result: { details: details(toolCallId, path, source) } });
    return { sourceId: source, toolCallId, requestToken: token };
  };
  return { root, scope, worker, sourceId, requestToken, details, admit, nominate, advance: (ms: number) => now += ms };
}

test("the worker reserves only the originating prompt's successful native tool completion, once", async () => {
  const f = fixture();
  const path = "result.bin", toolCallId = "outbound";
  const cmd = { sourceId: f.sourceId, toolCallId, requestToken: f.requestToken };
  const reserve = { ...cmd, op: "reserve" };
  const data = Buffer.from([0, 0xfe, 0x42, 0x0a]);
  writeFileSync(join(f.scope.cwd, path), data);

  f.worker.observe({ type: "tool_execution_end", toolName: "result_attach", toolCallId, isError: false,
    result: { details: f.details(toolCallId, path) } });
  expect(() => f.worker.copy(reserve, f.scope)).toThrow("No matching live");
  f.nominate(toolCallId, path);
  expect(() => f.worker.copy(reserve, f.scope)).toThrow("No matching live");
  f.admit(path, f.sourceId, f.requestToken);
  const differentPrompt = crypto.randomUUID();
  f.admit(path, f.sourceId, differentPrompt);
  f.worker.observe({ type: "tool_execution_start", toolName: "result_attach", toolCallId, args: { sourceId: f.sourceId, path } });
  // Stock stdout can notify HEAD before the extension observes tool completion.
  const pending = f.worker.reserve(reserve, f.scope);
  await expect(f.worker.reserve({ ...reserve, requestToken: differentPrompt }, f.scope)).rejects.toThrow("No matching live");
  f.worker.observe({ type: "tool_execution_end", toolName: "result_attach", toolCallId, isError: false,
    result: { details: f.details(toolCallId, path) } });
  await pending;
  expect(() => f.worker.copy({ ...reserve, sourceId: "foreign-source" }, f.scope)).toThrow("No matching live");
  expect(() => f.worker.copy(reserve, { ...f.scope, sessionId: "foreign-native-session" })).toThrow("No matching live");
  f.worker.finishRun();
  const result = f.worker.copy({ ...cmd, op: "begin" }, f.scope);
  expect(result.name).toBe(path);
  expect(result.data).toBe(data.toString("base64"));
  f.nominate(toolCallId, path);
  expect(() => f.worker.copy(reserve, f.scope)).toThrow("No matching live");
});

test("distinct worker results reserved before settlement survive a slow first transfer, not expiry or a new run", () => {
  const f = fixture();
  const first = Buffer.alloc(WORKER_RESULT_CHUNK, 0x69);
  const second = Buffer.from("distinct file and original request");
  const make = (file: string, source: string, data: Buffer) => {
    const token = crypto.randomUUID();
    writeFileSync(join(f.scope.cwd, file), data);
    f.admit(file, source, token);
    return f.nominate(`result-${source}`, file, source, token);
  };
  const a = make("a.bin", "first", first);
  const b = make("b.bin", "second", second);
  const c = make("c.bin", "expired", second);
  f.worker.copy({ ...a, op: "reserve" }, f.scope);
  f.worker.copy({ ...b, op: "reserve" }, f.scope);
  f.worker.finishRun();
  const opening = f.worker.copy({ ...a, op: "begin" }, f.scope);
  f.advance(WORKER_RESULT_GRACE_MS + 1);
  expect(() => f.worker.copy({ ...c, op: "reserve" }, f.scope)).toThrow("No matching live");
  expect(() => f.worker.copy({ ...b, op: "begin" }, f.scope)).toThrow("No matching live");
  expect(() => f.worker.copy({ ...a, op: "read", offset: WORKER_RESULT_CHUNK, requestToken: b.requestToken }, f.scope)).toThrow("No matching live");
  const final = f.worker.copy({ ...a, op: "read", offset: WORKER_RESULT_CHUNK }, f.scope);
  expect(`${opening.data}${final.data}`).toBe(first.toString("base64"));
  expect(() => f.worker.copy({ ...a, op: "read", offset: WORKER_RESULT_CHUNK }, f.scope)).toThrow("No matching live");
  expect(f.worker.copy({ ...b, op: "begin" }, f.scope).data).toBe(second.toString("base64"));

  f.worker.setActive(true);
  const later = make("later.bin", "later", first);
  f.worker.copy({ ...later, op: "reserve" }, f.scope);
  f.worker.finishRun();
  f.advance(WORKER_RESULT_GRACE_MS + WORKER_RESULT_TRANSFER_MS + 1);
  expect(() => f.worker.copy({ ...later, op: "begin" }, f.scope)).toThrow("No matching live");
  f.worker.setActive(true);
  expect(() => f.worker.copy({ ...later, op: "reserve" }, f.scope)).toThrow("No matching live");

  const stalled = make("stalled.bin", "stalled", first);
  f.worker.copy({ ...stalled, op: "reserve" }, f.scope);
  f.worker.copy({ ...stalled, op: "begin" }, f.scope);
  f.advance(WORKER_RESULT_TRANSFER_MS + 1);
  expect(() => f.worker.copy({ ...stalled, op: "read", offset: WORKER_RESULT_CHUNK }, f.scope)).toThrow("No matching live");
  expect(() => f.worker.copy({ ...stalled, op: "reserve" }, f.scope)).toThrow("No matching live");
});

test("worker copy refuses protected files and a substituted checkout even for a nominated path", () => {
  const f = fixture();
  const { cwd, agentDir } = f.scope;
  writeFileSync(join(agentDir, "credentials.json"), "provider secret");
  writeFileSync(join(cwd, "ordinary.bin"), "ordinary result");
  symlinkSync(join(agentDir, "credentials.json"), join(cwd, "alias.json"));
  linkSync(join(cwd, "ordinary.bin"), join(cwd, "hardlink.bin"));
  mkdirSync(join(cwd, "directory"));
  writeFileSync(join(cwd, "empty.bin"), "");
  writeFileSync(join(cwd, "too-big.bin"), "");
  truncateSync(join(cwd, "too-big.bin"), 8 * 1024 * 1024 + 1);

  const denied = [
    ["private-state/credentials.json", "Private state"],
    ["alias.json", "cannot follow links"],
    ["hardlink.bin", "without hard links"],
    ["directory", "regular file"],
    ["empty.bin", "nonempty and at most 8 MiB"],
    ["too-big.bin", "nonempty and at most 8 MiB"],
  ] as const;
  for (const [index, [path, reason]] of denied.entries()) {
    const source = `source-${index}`;
    f.admit(path, source, f.requestToken);
    const command = f.nominate(`result-${index}`, path, source);
    f.worker.copy({ ...command, op: "reserve" }, f.scope);
    expect(() => f.worker.copy({ ...command, op: "begin" }, f.scope)).toThrow(reason);
    expect(() => f.worker.copy({ ...command, op: "reserve" }, f.scope)).toThrow("No matching live");
  }
  renameSync(cwd, join(f.root, "old-checkout"));
  mkdirSync(cwd);
  writeFileSync(join(cwd, "ordinary.bin"), "from a different checkout");
  f.admit("ordinary.bin", f.sourceId, f.requestToken);
  const command = f.nominate("replaced-workspace", "ordinary.bin");
  f.worker.copy({ ...command, op: "reserve" }, f.scope);
  expect(() => f.worker.copy({ ...command, op: "begin" }, f.scope)).toThrow("canonical workspace root has changed");
});
