import { mock } from "bun:test";
import { strict as assert } from "node:assert";
import { mkdtempDisposable, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
const mode = process.argv[2];
assert(mode === "native" || mode === "js");
// The baseline checkout retains both arms after the worktree removes one.
const sourceRoot = process.argv[3] ?? join(import.meta.dir, "../../../omp-superagent");
if (mode === "js") mock.module(join(sourceRoot, "src/omp/head-core.ts"), () => ({ optionalHeadQuery: () => () => undefined }));
const { readCompletionProof, nativeCompletionProof } = await import(join(sourceRoot, "src/omp/head-completion-index.ts"));
assert.equal(nativeCompletionProof(Buffer.from("")) !== undefined, mode === "native");
const { serviceGenerationKey } = await import(join(sourceRoot, "src/omp/host-protocol.ts"));
await using fixture = await mkdtempDisposable(join(tmpdir(), "omp-sa-completion-"));
const root = fixture.path;
const probe = { owner: "head", id: "service", generation: "one", state: "exited", startedAt: 1, restartCount: 0, exitedAt: 2 };
for (const [rows, payload, stride, count] of [[32,1024,32,100],[128,1024,32,70],[4096,1024,32,15],[512,16384,32,10],[32,262144,32,10],[4096,0,1,10]]) {
  const text = Array.from({ length: rows }, (_, i) => JSON.stringify(i % stride === 0 ? {
    type: "custom_message", customType: "launch-completion", details: { daemons: [{ ...probe, id: "service-" + i }] },
  } : { type: "message", id: "m" + i, message: { role: "assistant", content: [{ type: "text", text: "x".repeat(payload) }] } })).join("\n") + "\n";
  const file = join(root, "completion-" + rows + "-" + payload + "-" + stride + ".jsonl");
  await writeFile(file, text);
  const run = () => readCompletionProof(file);
  const proof = await run();
  for (let i = 0; i < rows; i++) {
    const item = { ...probe, id: "service-" + i };
    assert.equal(proof.hasCompletion(item), i % stride === 0);
    assert.equal(proof.hasGeneration(serviceGenerationKey(item)), i % stride === 0);
  }
  for (let i = 0; i < 12; i++) await run();
  const start = performance.now();
  for (let i = 0; i < count; i++) assert((await run()).hasCompletion({ ...probe, id: "service-0" }));
  console.log(JSON.stringify({ mode, case: [rows,payload,stride].join("-"), bytes: Buffer.byteLength(text), count, usPerCall: (performance.now()-start)*1000/count }));
}
