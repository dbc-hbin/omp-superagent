import type { InputRecord, StorePort } from "../contracts";
import { canReopenAgy, type AgyLive } from "./agy";

export interface CapacityHold {
  readonly resident: number;
  readonly maxHosts: number;
  readonly unverifiedLocalLaneIds: readonly string[];
}

interface OmpResident {
  readonly id: string;
  readonly lastActivity: number;
  readonly busy: boolean;
  readonly input?: InputRecord;
  readonly releasing?: object;
}

export function agyIdle(live: AgyLive): boolean {
  return !live.closing && !live.cancelling && !live.driver.busy && !live.input && !live.admitted.size;
}

// Capacity is shared per destination, not per queued message.
export type LaneDemand = Map<string, CapacityHold>;

export function idleResidents<T extends OmpResident>(
  hosts: Iterable<T>, drivers: Iterable<AgyLive>, store: StorePort,
) {
  const idle: { readonly live: T | AgyLive; readonly at: number }[] = [];
  let closing = 0;
  for (const live of hosts) {
    if (live.id === "main") continue;
    // A disconnect is not a free slot or a reason to shut down another Host.
    if (live.releasing) closing++;
    else if (!live.busy && !live.input) idle.push({ live, at: live.lastActivity });
  }
  for (const live of drivers) {
    if (live.id === "main") continue;
    if (live.closing) closing++;
    else if (agyIdle(live) && canReopenAgy(live)) {
      const lane = store.lane(live.id);
      if (lane) idle.push({ live, at: lane.lastActivityAt });
    }
  }
  return { closing, idle };
}
