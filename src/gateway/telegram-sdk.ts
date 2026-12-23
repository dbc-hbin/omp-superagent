import { Api, Bot, GrammyError, InputFile, type RawApi } from "grammy/web";
import { OutcomeError, boundedFetch, serve, testRoot, type CancelSignal, type Driver, type Peer } from "./sdk-worker";

type TelegramMethods = {
  readonly api: {
    readonly method: keyof RawApi;
    readonly args: Record<string, unknown>;
    readonly file: { readonly field: "photo" | "document"; readonly name: string; readonly data: string } | null;
    readonly readRetry?: boolean;
  };
  readonly start: { readonly recovering: boolean } | null;
  readonly stop: null;
};

function driver(config: { token: string; testRoot?: string | null }, peer: Peer): Driver<TelegramMethods> {
  const apiRoot = testRoot(config.testRoot) ?? "https://api.telegram.org";
  const lifetime = new AbortController();
  function options() {
    return {
      apiRoot, sensitiveLogs: false, timeoutSeconds: 45,
      fetch: async (url: string | URL, init?: RequestInit) => {
        const response = await boundedFetch(url, init, lifetime.signal);
        const parse = response.json.bind(response);
        // A contradictory proxy/envelope cannot authorize retry of a mutation.
        // grammY owns JSON parsing and produces the actual platform error.
        Object.defineProperty(response, "json", { value: async () => {
          const body = await parse() as { ok?: unknown; result?: unknown; error_code?: number } | null;
          if (!body || typeof body.ok !== "boolean" || (body.ok
            ? response.status !== 200 || body.result == null || body.error_code !== undefined
            : body.result !== undefined || typeof body.error_code !== "number" || !Number.isInteger(body.error_code) || body.error_code < 400 ||
              body.error_code > 599 || (response.status !== 200 && response.status !== body.error_code))) {
            throw new Error("Telegram returned no authoritative result");
          }
          return body;
        } });
        return response;
      },
    };
  }
  const api = new Api(config.token, options());
  let identity: Awaited<ReturnType<Api["getMe"]>> | undefined;
  let bot: Bot | undefined;
  let running: Promise<void> | undefined;
  let stopping = false;
  async function close() {
    stopping = true;
    lifetime.abort();
    if (bot?.isRunning()) await bot.stop();
    await running;
    bot = undefined;
  }
  return {
    close,
    async call({ method, body }) {
      try {
        if (method === "api") {
          const args = { ...body.args };
          if (body.file) {
            const file = new InputFile(Buffer.from(body.file.data, "base64"), body.file.name);
            args[body.file.field] = body.file.field === "photo" ? { type: "static", photo: file } : file;
          }
          const raw = api.raw;
          if (body.method === "getMe") {
            if (body.readRetry) {
              const initialized = new Bot(config.token, { client: options() });
              // grammY web observes cancellation; its Node declarations also require polyfill-only dispatchEvent.
              const web: { init(signal?: CancelSignal): Promise<void> } = initialized;
              await web.init(lifetime.signal);
              return identity = initialized.botInfo;
            }
            return identity = await api.getMe();
          }
          if (body.method === "getWebhookInfo") return await api.getWebhookInfo();
          return await (raw[body.method] as (args: object) => Promise<unknown>)(args);
        }
        if (method === "start") {
          stopping = false;
          let recovering = body?.recovering === true;
          let groupSince = Math.floor(Date.now() / 1000);
          bot = new Bot(config.token, { client: options(), botInfo: identity });
          bot.api.config.use(async (previous, name, payload, signal) => {
            if (name === "deleteWebhook") {
              const info = await api.getWebhookInfo();
              if (info.url) throw new OutcomeError({ kind: "identity" });
              return { ok: true, result: true } as never;
            }
            if (name !== "getUpdates") return previous(name, payload, signal);
            // A stop does not ACK the SDK's last tried update. The next start
            // acknowledges only the cursor already persisted by native admission.
            if (stopping) return { ok: true, result: [] } as never;
            try {
              const cursor = await peer.request("cursor", {}, signal) as Record<string, unknown>;
              if (recovering) groupSince = Math.floor(Date.now() / 1000);
              const request = { ...payload, ...cursor };
              if (!Object.hasOwn(cursor, "offset")) delete (request as { offset?: number }).offset;
              const response = await previous(name, request, signal);
              if (response.ok) {
                await peer.request("batch", { updates: response.result, recovering, groupSince }, signal);
                recovering = false;
              } else recovering = true;
              return response;
            } catch (error) {
              recovering = true;
              throw error;
            }
          });
          const ready = Promise.withResolvers<void>();
          running = bot.start({ onStart: () => ready.resolve() }).catch((error) => {
            ready.reject(error);
            peer.emit({ event: "stopped" });
          });
          await ready.promise;
          return null;
        }
        if (method === "stop") { await close(); return null; }
        throw new Error("Unsupported Telegram SDK operation");
      } catch (error) {
        if (error instanceof OutcomeError) throw error;
        if (error instanceof GrammyError) {
          const retry = (error.parameters.retry_after ?? -1) * 1000;
          throw new OutcomeError({ kind: "platform", code: error.error_code,
            retryAfterMs: error.error_code === 429 && Number.isSafeInteger(retry) && retry >= 0 ? retry : null,
            edit: error.error_code === 400 && error.description?.includes("message is not modified") ? "unchanged" :
              error.error_code === 400 && error.description?.includes("message to edit not found") ? "missing" : null });
        }
        throw new OutcomeError({ kind: "transport" });
      }
    },
  };
}

serve(driver).catch(() => { process.exitCode = 1; });
