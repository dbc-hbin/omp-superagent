import { strict as assert } from "node:assert";
import { stockHostFixture } from "./stock-host";

const { FIXTURE_SESSION_FILE: sessionFile, FIXTURE_SESSION_ID: sessionId, FIXTURE_CWD: cwd,
  FIXTURE_EXIT_MODE: mode, OMP_SUPERAGENT_WORKER_ATTEMPT: workerAttempt } = process.env;
assert.ok(sessionFile && sessionId && cwd && workerAttempt);

await stockHostFixture({
  sessionFile,
  sessionId,
  state: () => ({ workerCwd: cwd, workerAttempt }),
  async activated() {
    if (mode === "activation-error") return { success: false, error: "Fixture refuses activation" };
    process.stderr.write("Worker fixture activated\n");
  },
  shutdown: () => ({ data: { shutdown: true, sessionFile, sessionId } }),
});
