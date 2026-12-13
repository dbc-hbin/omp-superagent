import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseSessionEntries } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { readCompletionProof } from "../src/omp/head-completion-index";
import { indexServiceCompletions, serviceGenerationKey } from "../src/omp/host-protocol";

const daemon = { owner: "owner", id: "수집🙂/\"\\\t", generation: "first", startedAt: 10, restartCount: 0, exitedAt: 11, state: "exited" };
const row = (daemons: unknown[]) => ({ type: "custom_message", customType: "launch-completion", details: { daemons } });

test("the disk index preserves exact completion and generation lookups", async () => {
  const legacy = { owner: "", id: "", startedAt: 0, restartCount: 0, exitedAt: 0, state: "exited" };
  const later = { ...daemon, state: "failed", generation: "next" };
  const many = Array.from({ length: 64 }, (_, i) => ({ ...daemon, id: `job-${i}` }));
  const text = [JSON.stringify({ type: "session", id: "test" }), JSON.stringify(row([daemon, legacy, ...many])),
    JSON.stringify({ type: "message", content: "launch-completion" }), JSON.stringify(row([null, later]))].join("\r\n");
  const old = indexServiceCompletions(parseSessionEntries(text));
  const root = await mkdtemp(join(tmpdir(), "sa-index-"));
  try {
    const file = join(root, "journal");
    await writeFile(file, text);
    const current = await readCompletionProof(file);
    for (const probe of [daemon, legacy, later, ...many, { ...later, state: "running" },
      { ...daemon, exitedAt: Infinity }, { ...daemon, id: "\ud800" }, { ...daemon, generation: null }]) {
      expect(current.hasGeneration(serviceGenerationKey(probe))).toBe(old.hasGeneration(serviceGenerationKey(probe)));
      expect(current.hasCompletion(probe)).toBe(old.hasCompletion(probe));
    }
    expect(current.hasGeneration(serviceGenerationKey(later))).toBe(false);
    expect(current.hasCompletion(later)).toBe(true);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("noncanonical journal data and file read errors go through the original SDK contract", async () => {
  const root = await mkdtemp(join(tmpdir(), "sa-index-"));
  try {
    const file = join(root, "journal");
    const text = JSON.stringify(row([daemon]));
    for (const source of ["bad\n" + text, JSON.stringify(row([daemon]), null, 2), text.replace('"startedAt":10', '"startedAt":1.25'),
      text.replace('"startedAt":10', '"startedAt":1e400'), text.replace('"owner":"owner"', '"owner":"\\ud800"')]) {
      await writeFile(file, source);
      const old = indexServiceCompletions(parseSessionEntries(source));
      const current = await readCompletionProof(file);
      for (const probe of [daemon, { ...daemon, startedAt: 1.25 }, { ...daemon, startedAt: Infinity }, { ...daemon, owner: "\ud800" }]) {
        expect(current.hasCompletion(probe)).toBe(old.hasCompletion(probe));
        expect(current.hasGeneration(serviceGenerationKey(probe))).toBe(old.hasGeneration(serviceGenerationKey(probe)));
      }
    }
    const dir = join(root, "directory");
    await mkdir(dir);
    for (const path of [dir, join(root, "absent")]) {
      const error = await readFile(path, "utf8").catch((e: NodeJS.ErrnoException) => e);
      if (typeof error === "string") throw new Error("Expected filesystem refusal");
      await expect(readCompletionProof(path)).rejects.toMatchObject({ code: error.code, syscall: error.syscall, message: error.message });
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});
