import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { nativeCompletionProof } from "../../src/omp/head-completion-index";
import nativeFixture from "./native-extension";

export default function headIndexFixture(pi: ExtensionAPI) {
  nativeFixture(pi);
  pi.on("session_start", async (_event, ctx) => {
    if (ctx.agent.kind !== "main") return;
    const root = process.env.OMP_TEST_HOST_FIXTURE_ROOT!;
    const bytes = await readFile(join(root, "completed.jsonl"));
    const proof = await nativeCompletionProof(bytes);
    const daemon = { owner: "main", id: "named", state: "exited", startedAt: 1, restartCount: 0, exitedAt: 2 };
    await writeFile(join(root, "native-index.json"), JSON.stringify({
      pid: process.pid, exact: proof?.hasCompletion(daemon), changed: proof?.hasCompletion({ ...daemon, exitedAt: 3 }),
    }), { flag: "wx", mode: 0o600 });
  });
}
