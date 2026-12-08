// One shot, under the recorded restart-runner PID. Resolve FILE.env with the
// same private-file checks as `start`; never serialize tokens to argv or pipes.
import { join, resolve } from "node:path";
import { loadConfigSnapshot, requireMessengerCredentials } from "./config/config";
import { loadCredentials } from "./config/credentials";
import { requireGateway } from "./gateway/gateway-native";
import { parseReleaseTarget, stageRelease } from "./gateway/release-stage";

const [file, request, originalStateDir, ...extra] = process.argv.slice(2);
if (!file || !request || !originalStateDir || extra.length) throw new Error("Missing restart identity");
const expectedHash = process.env.OMP_SUPERAGENT_RUNNER_CONFIG_SHA256;
delete process.env.OMP_SUPERAGENT_RUNNER_CONFIG_SHA256;
const release = process.env.OMP_SUPERAGENT_RELEASE_TARGET;
delete process.env.OMP_SUPERAGENT_RELEASE_TARGET;
const predecessor = await requireGateway();
let binary = predecessor;
let command = "__restart-rejected";
try {
  const { config, sourceHash } = await loadConfigSnapshot(file);
  if (config.stateDir !== resolve(originalStateDir)) throw new Error("Restart state directory changed");
  // Never load credential names from an intervening config revision into the
  // runner (and therefore the eventual Gateway or native HEAD environment).
  if (sourceHash !== expectedHash) throw new Error("Restart configuration changed");
  if (release !== undefined && config.discord?.releaseUpdates !== true)
    throw new Error("Release authorization is disabled");
  const stageRoot = release === undefined ? undefined
    : await stageRelease(config.stateDir, parseReleaseTarget(JSON.parse(release)));
  if (stageRoot !== undefined) {
    // The predecessor stays available throughout staging; authorization may
    // have been revoked while the package was being prepared.
    const snapshot = await loadConfigSnapshot(file);
    if (snapshot.sourceHash !== sourceHash || snapshot.config.discord?.releaseUpdates !== true)
      throw new Error("Release authorization changed during staging");
  }
  loadCredentials(config);
  requireMessengerCredentials(config);
  if (stageRoot !== undefined) process.env.OMP_SUPERAGENT_ROOT = stageRoot;
  binary = stageRoot === undefined ? predecessor
    : join(stageRoot, "gateway", "bin", `omp-gateway-${process.platform}-${process.arch}`);
  command = "__restart-validated";
} catch {
  // The Rust runner conditionally records failure only for its exact PID.
  console.error(release === undefined ? "Gateway restart configuration or private credentials were rejected"
    : "Superagent release preparation or its authorization was rejected; no installation was replaced");
}
if (!process.execve) throw new Error("Gateway restart requires Bun execve support");
process.execve(binary, [binary, command, "--config", file, "--restart-request", request, "--state-dir", originalStateDir], process.env);
