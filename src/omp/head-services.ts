import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { HeadQuotaFailure } from "../runtime/head-recovery";
import { readHeadQuota } from "../runtime/head-quota";

export const HEAD_SERVICE = "superagent:head-service";
export const HEAD_SERVICE_OPERATIONS = ["models", "memory_status", "memory_search", "memory_remember", "read_quota", "reap_jobs"] as const;
export type HeadServiceOperation = typeof HEAD_SERVICE_OPERATIONS[number];
type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
export interface HeadServiceEvent {
  readonly sessionId: string;
  readonly operation: HeadServiceOperation;
  readonly args: unknown;
  readonly respond: (result: Promise<unknown>) => void;
}

const record = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid native HEAD service arguments");
  return value as Record<string, unknown>;
};

/** These operations use the exact live OMP session; the coordinator owns all application receipts. */
export function registerHeadServices(pi: ExtensionAPI): () => void {
  let context: ExtensionContext | undefined;
  const shutdown = new AbortController();
  const exact = (sessionId: string) => {
    const ref = pi.pi.AgentRegistry.global().get(pi.pi.MAIN_AGENT_ID);
    const session = ref?.session;
    if (shutdown.signal.aborted || !context || context.agent.kind !== "main" || context.agent.id !== ref?.id
      || !(session instanceof pi.pi.AgentSession) || session.sessionId !== sessionId
      || context.sessionManager.getSessionId() !== sessionId
      || context.sessionManager.getSessionFile() !== session.sessionManager.getSessionFile())
      throw new Error("Native HEAD service ownership changed");
    return { context, ref, session };
  };
  const run = async ({ sessionId, operation, args }: HeadServiceEvent): Promise<unknown> => {
    const { context: ctx, ref, session } = exact(sessionId);
    const input = record(args ?? {});
    switch (operation) {
      case "models": {
        const selectors = input.selectors;
        if (selectors !== undefined && (!Array.isArray(selectors) || !selectors.every(value => typeof value === "string")))
          throw new Error("Model selectors must be strings");
        return { current: ctx.models.current() ?? null, models: ctx.models.list(),
          agentDir: session.settings.getAgentDir(), cwd: ctx.cwd,
          ...(selectors ? { resolutions: selectors.map(selector => ({ selector, model: ctx.models.resolve(selector) ?? null })) } : {}) };
      }
      case "memory_status": {
        if (!ctx.memory) throw new Error("Native HEAD memory is unavailable");
        return ctx.memory.status();
      }
      case "memory_search": {
        if (!ctx.memory) throw new Error("Native HEAD memory is unavailable");
        if (typeof input.query !== "string" || !input.query.trim()) throw new Error("A memory query is required");
        const result = await ctx.memory.search(input.query, { signal: shutdown.signal });
        exact(sessionId);
        return result;
      }
      case "memory_remember": {
        if (typeof input.text !== "string" || !input.text.trim()) throw new Error("A memory observation is required");
        const metadata = record(input.metadata) as Record<string, JsonValue>;
        const memory = session.getMnemopiSessionState();
        if (!memory) throw new Error("Native HEAD Mnemopi memory is unavailable");
        await memory.opened();
        exact(sessionId);
        const memoryId = await memory.rememberScoped(input.text, {
          source: "superagent-worker-note", scope: "bank", trustTier: "IMPORTED", memoryType: "fact",
          extract: false, extractEntities: false, metadata,
        }, memory.getScopedRetainTarget());
        exact(sessionId);
        return { memoryId };
      }
      case "read_quota": {
        const failure = record(input.failure);
        const model = record(failure.model);
        if (typeof model.provider !== "string" || typeof model.id !== "string" || typeof failure.failedAt !== "number")
          throw new Error("Invalid source quota observation");
        const available = await readHeadQuota(session, failure as unknown as HeadQuotaFailure, shutdown.signal);
        exact(sessionId);
        return available;
      }
      case "reap_jobs": {
        if (typeof input.sessionFile !== "string" || session.sessionManager.getSessionFile() !== input.sessionFile)
          throw new Error("Native HEAD job ownership changed before restart");
        const manager = session.asyncJobManager;
        if (typeof manager?.cancelAndReapOwnerJobs !== "function")
          return !session.getAsyncJobSnapshot({ recentLimit: 0 })?.running.length;
        const settled = (await manager.cancelAndReapOwnerJobs(ref.id, Date.now() + 10_000)).settled;
        exact(sessionId);
        return settled;
      }
    }
  };
  const stop = pi.events.on(HEAD_SERVICE, value => {
    const event = value as HeadServiceEvent;
    event.respond(run(event));
  });
  pi.on("session_start", async (_event, ctx) => {
    if (ctx.agent.kind === "main") context = ctx;
  });
  return () => { shutdown.abort(); context = undefined; stop(); };
}
