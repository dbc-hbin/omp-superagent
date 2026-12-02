import { strict as assert } from "node:assert";
import { existsSync } from "node:fs";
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
    if (mode === "checkout-identity-error") {
      process.stderr.write(existsSync(process.env.OMP_SUPERAGENT_HOST_SOCKET!)
        ? "Worker checkout mismatch was exposed\n" : "Worker checkout mismatch was private\n");
      return { data: { hostPid: process.pid, workerAttempt, sessionId, sessionFile, generation: 1,
        workerCheckoutProof: { checkoutIdentity: "0:1/0:2/0:3", revision: "f".repeat(40) } } };
    }
    process.stderr.write("Worker fixture activated\n");
  },
  shutdown: () => ({ data: { shutdown: true, sessionFile, sessionId } }),
});
