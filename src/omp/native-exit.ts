import { isDeepStrictEqual } from "node:util";
import { visitNativeJournal } from "./native-journal";

export type NativeExit = {
  readonly pid: number;
  readonly sessionId: string;
  readonly sessionFile: string;
  readonly instanceKey?: unknown;
  readonly runOrdinal: number;
  readonly observationFailure: boolean;
  readonly expectedObservations: Readonly<Record<string, unknown>>;
};

/** OMP owns journal decoding; only Superagent's observed receipt obligations remain here. */
export async function verifyNativeExit(exit: NativeExit) {
  const expected = new Map(Object.entries(exit.expectedObservations));
  const starts = new Set<number>();
  let duplicate = false;
  const persisted = await visitNativeJournal(exit.sessionFile, exit.sessionId, entry => {
    if (entry.type !== "custom" || !entry.data || typeof entry.data !== "object") return;
    const data = entry.data as Record<string, unknown>;
    if (data.instanceKey !== (exit.instanceKey ?? undefined)) return;
    if (entry.customType === "rpc_prompt_result" && typeof entry.id === "string" && expected.has(entry.id)
      && isDeepStrictEqual(data.frame, expected.get(entry.id))) expected.delete(entry.id);
    if (entry.customType === "rpc_agent_start" && data.hostPid === exit.pid
      && typeof data.runOrdinal === "number" && Number.isSafeInteger(data.runOrdinal)
      && data.runOrdinal >= 1 && data.runOrdinal <= exit.runOrdinal) {
      duplicate ||= starts.has(data.runOrdinal);
      starts.add(data.runOrdinal);
    }
  });
  return { persisted, observationsFlushed: persisted
    && !exit.observationFailure && !expected.size && !duplicate && starts.size === exit.runOrdinal };
}
