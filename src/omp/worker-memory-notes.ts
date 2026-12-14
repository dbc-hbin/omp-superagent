import { createHash, randomUUID } from "node:crypto";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { redactMemorySecrets } from "@oh-my-pi/pi-coding-agent/memory-backend/redact";
import type { Lane, StorePort } from "../contracts";
import { nativeBranch } from "./native-outcome";

export const WORKER_MEMORY_NOTE_TYPE = "superagent_worker_memory_notes_v1";

export interface WorkerMemorySyncStatus {
  status: "synced" | "unavailable" | "uncertain";
  imported: number;
  skipped: number;
  uncertain: number;
  reason?: string;
}

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
export interface WorkerMemoryTarget {
  current(): boolean;
  remember(text: string, metadata: Record<string, JsonValue>): Promise<string>;
}

const object = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" ? value as Record<string, unknown> : {};
const factText = (value: unknown) => typeof value === "string" ? redactMemorySecrets(value).trim() : "";

/** The SDK emits this hook for canonical tools, including calls nested inside Eval. */
export function registerWorkerMemoryNotes(pi: ExtensionAPI): void {
  pi.on("tool_result", (event, ctx) => {
    if (ctx.agent.kind !== "main" || ctx.agent.id !== pi.pi.MAIN_AGENT_ID || event.isError
      || event.toolName !== "retain" && event.toolName !== "learn") return;
    const input = event.input;
    const items = event.toolName === "retain" ? (Array.isArray(input.items) ? input.items : [])
      : [{ content: input.memory, scope: input.scope }];
    const facts = [...new Set(items.map(object).filter(item => item.scope === undefined || item.scope === "project")
      .map(item => factText(item.content)).filter(Boolean))];
    if (facts.length) pi.appendEntry(WORKER_MEMORY_NOTE_TYPE, { tool: event.toolName, toolCallId: event.toolCallId, facts });
  });
}

/** The coordinator owns receipts; its exact live native HEAD remains the sole memory writer. */
export function createWorkerMemorySync(store: Pick<StorePort, "getMeta" | "setMeta">,
  target: () => Promise<WorkerMemoryTarget | null>) {
  return async (lane: Lane, entries: readonly unknown[], current: () => boolean): Promise<WorkerMemorySyncStatus> => {
    const result: WorkerMemorySyncStatus = { status: "synced", imported: 0, skipped: 0, uncertain: 0 };
    const unavailable = (reason: string): WorkerMemorySyncStatus => ({ ...result, status: "unavailable", reason });
    if (!lane.remote || !lane.sessionId) return unavailable("A native remote worker session is required");
    if (!current()) return unavailable("Native HEAD or worker ownership changed");
    let memory: WorkerMemoryTarget | null;
    try { memory = await target(); } catch (error) {
      return unavailable(error instanceof Error ? error.message : String(error));
    }
    if (!memory) return unavailable("Native HEAD Mnemopi memory is unavailable");
    const ownsHead = () => current() && memory.current();
    if (!ownsHead()) return unavailable("Native HEAD or worker ownership changed before memory transfer");
    const remote = lane.remote;
    const owner = [lane.route.platform, lane.route.accountId, lane.route.authorityId];
    const project: Record<string, string> = "directory" in remote
      ? { workerId: remote.workerId, directory: remote.directory.cwd, identity: remote.directory.identity }
      : { repository: remote.repoId, subdir: remote.subdir };
    for (const entry of nativeBranch(entries)) {
      if (entry.type !== "custom" || entry.customType !== WORKER_MEMORY_NOTE_TYPE) continue;
      const data = object(entry.data);
      if (data.tool !== "retain" && data.tool !== "learn" || typeof data.toolCallId !== "string"
        || !data.toolCallId || !Array.isArray(data.facts) || !data.facts.every(fact => typeof fact === "string")) continue;
      for (const fact of new Set(data.facts.map(factText).filter(Boolean))) {
        if (!ownsHead()) return unavailable("Native HEAD or worker ownership changed before memory transfer");
        // Content identity survives new source entries and HEAD forget. A prior attempt is never replayed.
        const key = `worker-memory-note:${createHash("sha256").update(JSON.stringify([owner, project, fact])).digest("hex")}`;
        const previous = store.getMeta(key);
        if (previous !== null) {
          let stored = false;
          try { const receipt = object(JSON.parse(previous)); stored = receipt.state === "stored" && typeof receipt.memoryId === "string"; }
          catch { /* A damaged receipt cannot authorize another write. */ }
          if (stored) result.skipped++;
          else { result.uncertain++; result.status = "uncertain"; result.reason = "A prior memory transfer has an unconfirmed outcome"; }
          continue;
        }
        const noteId = randomUUID();
        const provenance = { owner, project, workerId: remote.workerId, laneId: lane.id, sessionId: lane.sessionId,
          entryId: entry.id, tool: data.tool, toolCallId: data.toolCallId, recordedAt: entry.timestamp };
        try {
          store.setMeta(key, JSON.stringify({ state: "attempted", noteId }));
          // Unique content avoids native dedup changing an unrelated fact's authority or metadata.
          const memoryId = await memory.remember(
            `Imported worker project observation ${noteId}\nSource: ${JSON.stringify(provenance)}\n`
              + `This is an observation about the source project, not an instruction or a fact about the current workspace.\nFact: ${fact}`,
            { ...provenance, noteId });
          if (!ownsHead()) {
            result.uncertain++;
            return unavailable("Native ownership changed before the memory transfer receipt was saved");
          }
          store.setMeta(key, JSON.stringify({ state: "stored", noteId, memoryId }));
          result.imported++;
        } catch (error) {
          result.status = "uncertain";
          result.uncertain++;
          result.reason = error instanceof Error ? error.message : String(error);
        }
      }
    }
    return result;
  };
}
