import { daemonClient } from "@oh-my-pi/pi-coding-agent/daemon/client";
import type { ServiceUnit } from "./host-protocol";

/** OMP owns daemon startup and upgrades; an inventory failure remains unconfirmed. */
export async function listServiceUnits(projectDir?: string, key?: string): Promise<ServiceUnit[]> {
  const client = await daemonClient("startup-only");
  try {
    const { units } = await client.request({ op: "list", kind: "proc",
      ...(projectDir === undefined ? {} : { scope: { kind: "project", dir: projectDir } as const }) });
    return units.filter(unit => unit.kind === "proc" && (key === undefined || unit.key === key)
      && (projectDir === undefined || unit.scope.kind === "project" && unit.scope.dir === projectDir))
      .map(({ id, key, owner, generation, startedAt, restartCount, state, exitedAt, pids, supervised }) =>
        ({ id, key, owner, generation, startedAt, restartCount, state, exitedAt, pids, supervised }));
  } finally {
    client.close();
  }
}
