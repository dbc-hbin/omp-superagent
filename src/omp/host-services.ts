import type { UnitSnapshot } from "@oh-my-pi/pi-coding-agent/daemon/protocol";
import { loadLegacyPiModule } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/legacy-pi-compat";
import { untilAborted } from "@oh-my-pi/pi-utils/abortable";

/** OMP owns daemon startup and upgrades; an inventory failure remains unconfirmed. */
export async function listServiceUnits(projectDir?: string, key?: string): Promise<UnitSnapshot[]> {
  const signal = AbortSignal.timeout(10_000);
  const modulePath = process.env.OMP_SUPERAGENT_DAEMON_CLIENT_MODULE;
  if (!modulePath) throw new Error("Native daemon SDK module was not prepared");
  // Let the stock extension loader bind transitive native imports in compiled OMP.
  const { daemonClient } = await untilAborted(signal, () => loadLegacyPiModule(
    modulePath, { reload: false },
  )) as typeof import("@oh-my-pi/pi-coding-agent/daemon/client");
  const client = await untilAborted(signal, () => daemonClient());
  const { units } = await client.request({ op: "list", kind: "proc",
    ...(projectDir === undefined ? {} : { scope: { kind: "project", dir: projectDir } as const }) }, signal);
  return units.filter(unit => unit.kind === "proc" && (key === undefined || unit.key === key)
    && (projectDir === undefined || unit.scope.kind === "project" && unit.scope.dir === projectDir));
}
