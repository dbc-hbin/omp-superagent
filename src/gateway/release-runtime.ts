import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { version as bundledVersion } from "../../package.json" with { type: "json" };
import { installedReleaseRoot, parseReleaseTarget, type ReleaseTarget } from "./release-stage";

const releaseKey = "gateway:active-release";
const rootEnv = "OMP_SUPERAGENT_RELEASE_SUPERKIT_ROOT";
const handoffEnv = "OMP_SUPERAGENT_RELEASE_CLI_HANDOFF";

interface ConfigIdentity {
  configPath: string;
  sourceHash: string;
  stateDir: string;
}

interface Handoff extends ConfigIdentity {
  target: ReleaseTarget;
  root: string;
  superkitRoot: string | null;
}

function readActiveRelease(stateDir: string): { target?: unknown; superkitRoot?: unknown } | null {
  const dbPath = join(stateDir, "coordination.sqlite");
  if (!existsSync(dbPath)) return null;
  // OMP's SQLite import reads .env before the CLI has chosen its credential sources.
  // Allow SQLite to rebuild missing WAL sidecars, never to create or edit the store.
  using db = new Database(dbPath, { readwrite: true, create: false, strict: true });
  db.run("PRAGMA query_only = ON");
  if (!db.query("SELECT 1 FROM sqlite_schema WHERE name='metadata' AND type='table'").get()) return null;
  const row = db.query<{ value: string }, [string]>("SELECT value FROM metadata WHERE key=?").get(releaseKey);
  if (!row) return null;
  const active = JSON.parse(row.value);
  if (!active || typeof active !== "object") throw new Error("Invalid selected Superagent release");
  return active;
}

/** The installed CLI remains the login entry point. A newer manual install wins;
 * a broken selected installation never causes a silent downgrade. A continuation
 * must prove the original snapshot and release instead of choosing again. */
export async function useActiveRelease(identity: ConfigIdentity, args: string[]): Promise<boolean> {
  const { configPath, sourceHash, stateDir } = identity;
  const pending = process.env[handoffEnv];
  let handoff: Handoff | undefined;
  if (pending !== undefined) {
    delete process.env[handoffEnv];
    handoff = JSON.parse(pending);
    if (handoff?.configPath !== configPath || handoff.sourceHash !== sourceHash || handoff.stateDir !== stateDir)
      throw new Error("Configuration changed during the selected Superagent CLI handoff");
  }
  const active = readActiveRelease(stateDir);
  if (!active) {
    if (handoff) throw new Error("The selected Superagent release changed during CLI handoff");
    return false;
  }
  const target = parseReleaseTarget(active.target);
  if (handoff) {
    if (target.version !== bundledVersion || handoff.target?.version !== target.version ||
        handoff.target.sha256 !== target.sha256 || handoff.superkitRoot !== active.superkitRoot ||
        process.env[rootEnv] !== (handoff.superkitRoot ?? undefined))
      throw new Error("The selected Superagent release changed during CLI handoff");
  } else if (Bun.semver.order(target.version, bundledVersion) <= 0) return false;
  if (active.superkitRoot !== null && (typeof active.superkitRoot !== "string" || !isAbsolute(active.superkitRoot)))
    throw new Error("The selected Superagent release has an invalid managed Superkit root");
  const root = await installedReleaseRoot(stateDir, target);
  if (handoff) {
    if (handoff.root !== root || await realpath(resolve(import.meta.dir, "../..")) !== root)
      throw new Error("The selected Superagent release changed during CLI handoff");
    return true;
  }
  if (!process.execve) throw new Error("Starting the selected Superagent release requires Bun execve support");
  const continuation: Handoff = { ...identity, target, root, superkitRoot: active.superkitRoot };
  const environment: NodeJS.ProcessEnv = { ...process.env, [handoffEnv]: JSON.stringify(continuation) };
  if (active.superkitRoot !== null) environment[rootEnv] = active.superkitRoot;
  else delete environment[rootEnv];
  return process.execve(process.execPath, [process.execPath, "--no-env-file", "--no-install", join(root, "src/cli.ts"), ...args], environment);
}
