import type { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgOffline } from "@oh-my-pi/pi-coding-agent/config/auxiliary-model-policy";
import type { MemoryRuntimeContext } from "@oh-my-pi/pi-coding-agent/memory-backend";
import { redactRememberWrite } from "@oh-my-pi/pi-coding-agent/memory-backend/redact";
import { cfgMemoryBackend } from "@oh-my-pi/pi-coding-agent/memory-backend/settings";
import { loadMnemopiConfig, type MnemopiBackendConfig } from "@oh-my-pi/pi-coding-agent/mnemopi/config";
import { loadMnemopi, loadMnemopiCore } from "@oh-my-pi/pi-coding-agent/mnemopi/module";
import { openBank } from "@oh-my-pi/pi-coding-agent/mnemopi/state";
import type { MnemopiStoredMemoryRow } from "@oh-my-pi/pi-coding-agent/mnemopi/store-protocol";
import { $env } from "@oh-my-pi/pi-utils";

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
type Bank = ReturnType<typeof openBank>;
interface OpenMemory {
  config: MnemopiBackendConfig;
  retain: Bank;
  banks: Map<string, Bank>;
  recallBanks: string[];
  promoted?: Promise<void>;
}

export interface AgyMemory extends Pick<MemoryRuntimeContext, "status" | "search"> {
  read(id: string): Promise<{ bank: string; row: MnemopiStoredMemoryRow } | null>;
  remember(text: string, metadata: Record<string, JsonValue>): Promise<string>;
  close(): Promise<void>;
}

/** Use the configured HEAD banks through the native SDK, without another agent session. */
export function createAgyMemory(settings: Settings, agentDir: string,
  openrouterKey?: () => MnemopiBackendConfig["providerOptions"]["embeddingApiKey"]): AgyMemory {
  let opened: Promise<OpenMemory> | undefined;
  let closed = false;
  let closing: Promise<void> | undefined;
  const pending = new Set<Promise<unknown>>();
  const open = (): Promise<OpenMemory> => opened ??= (async () => {
    const config = loadMnemopiConfig(settings, agentDir);
    await loadMnemopiCore();
    const retainBank = config.retainBank ?? config.bank;
    const recallBanks = [...new Set(config.recallBanks ?? [retainBank])];
    const offline = cfgOffline.get(settings);
    let embeddingApiKey = config.providerOptions.embeddingApiKey;
    if (openrouterKey && !offline && !config.providerOptions.noEmbeddings
      && embeddingApiKey === undefined && !$env.MNEMOPI_EMBEDDING_API_KEY) {
      const endpoint = config.providerOptions.embeddingApiUrl ?? ($env.MNEMOPI_EMBEDDING_API_URL || $env.OPENROUTER_BASE_URL);
      let official = endpoint === undefined;
      if (endpoint !== undefined) {
        try { official = new URL(endpoint).origin === "https://openrouter.ai"; }
        catch { /* An invalid or custom endpoint cannot receive an implicit provider credential. */ }
      }
      if (official && (await loadMnemopi()).isApiModel(config.providerOptions.embeddingModel ?? ""))
        embeddingApiKey = openrouterKey();
    }
    const banks = new Map([...new Set([retainBank, ...recallBanks])].map(bank => [bank, openBank(config, bank, {
      reconcile: false, proactiveLinking: config.proactiveLinking,
      polyphonicRecall: config.polyphonicRecall, enhancedRecall: config.enhancedRecall,
      noEmbeddings: offline || config.providerOptions.noEmbeddings,
      embeddingApiKey,
      llm: offline ? false : config.providerOptions.llm,
    })]));
    try {
      await Promise.all([...banks.values()].map(bank => bank.opened()));
      return { config, retain: banks.get(retainBank)!, banks, recallBanks };
    } catch (error) {
      await Promise.allSettled([...banks.values()].map(bank => bank.close()));
      throw error;
    }
  })().catch(error => { opened = undefined; throw error; });
  const run = <T>(operation: (memory: OpenMemory) => Promise<T>): Promise<T> => {
    if (closed) return Promise.reject(new Error("AGY memory is closed"));
    if (cfgMemoryBackend.get(settings) !== "mnemopi")
      return Promise.reject(new Error("The configured native memory backend is not Mnemopi"));
    const task = open().then(operation);
    pending.add(task);
    return task.finally(() => { pending.delete(task); });
  };
  return {
    async status() {
      const backend = cfgMemoryBackend.get(settings);
      if (closed || backend !== "mnemopi") return { backend, active: false, writable: false, searchable: false,
        message: closed ? "AGY memory is closed" : "AGY memory requires the configured Mnemopi backend" };
      try {
        return await run(async memory => ({ backend: "mnemopi" as const, active: true, writable: true, searchable: true,
          scope: memory.config.scoping, retainBank: memory.config.retainBank ?? memory.config.bank,
          recallBanks: memory.recallBanks, database: memory.retain.dbPath }));
      } catch (error) {
        return { backend, active: false, writable: false, searchable: false,
          error: error instanceof Error ? error.message : String(error) };
      }
    },
    async search(query, options) {
      if (!query.trim()) throw new Error("A memory query is required");
      options?.signal?.throwIfAborted();
      return run(async memory => {
        const limit = Number.isFinite(options?.limit) ? Math.max(1, Math.min(50, Math.trunc(options!.limit!))) : 10;
        // A different OMP process may have written since the previous query.
        const results = (await Promise.all(memory.recallBanks.map(bank =>
          memory.banks.get(bank)!.recallEnhanced(query, limit, { useCache: false })))).flat();
        options?.signal?.throwIfAborted();
        results.sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || (b.timestamp ?? "").localeCompare(a.timestamp ?? ""));
        const seen = new Set<string>();
        const items = results.filter(result => {
          const key = result.id || result.content;
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        }).slice(0, limit).map(result => ({ id: result.id, content: result.content,
          source: result.source ?? undefined, timestamp: result.timestamp ?? undefined, score: result.score }));
        return { backend: "mnemopi", query, count: items.length, items };
      });
    },
    async read(id) {
      if (!id.trim()) throw new Error("A memory ID is required");
      return run(async memory => {
        for (const [bank, handle] of memory.banks) {
          const row = await handle.get(id);
          if (row) return { bank, row };
        }
        return null;
      });
    },
    async remember(text, metadata) {
      if (!text.trim()) throw new Error("An AGY activity record is required");
      return run(async memory => {
        // Stock OMP promotes old rows before its first write, which can otherwise TTL-trim them.
        await (memory.promoted ??= memory.retain.sleep().catch(error => { memory.promoted = undefined; throw error; }));
        const [content, options] = redactRememberWrite(text, { source: "superagent-agy-activity", scope: "bank",
          trustTier: "IMPORTED", memoryType: "episode", veracity: "unknown", extract: false, extractEntities: false, metadata });
        return memory.retain.remember(content, options);
      });
    },
    close() {
      return closing ??= (async () => {
        closed = true;
        await Promise.allSettled([...pending]);
        const memory = await opened?.catch(() => undefined);
        if (!memory) return;
        const results = await Promise.allSettled([...memory.banks.values()].map(async bank => {
          try { await bank.flushExtractions(); } finally { await bank.close(); }
        }));
        const failures = results.flatMap(result => result.status === "rejected" ? [result.reason] : []);
        if (failures.length) throw new AggregateError(failures, "AGY memory closure failed");
      })();
    },
  };
}
