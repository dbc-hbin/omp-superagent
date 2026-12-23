import { tryParseJson } from "@oh-my-pi/pi-utils/json";
import { SocketModeClient } from "@slack/socket-mode";
import { LogLevel, WebClient, WebAPIHTTPError, WebAPIPlatformError, WebAPIRateLimitedError } from "@slack/web-api";
import { OutcomeError, boundedFetch, serve, testRoot, type Driver, type Peer } from "./sdk-worker";

const logger = { debug() {}, info() {}, warn() {}, error() {}, setLevel() {}, setName() {}, getLevel: () => LogLevel.ERROR };

interface SlackEnvelope {
  envelope_id: string;
  type: string;
  body: unknown;
  retry_num?: number;
  accepts_response_payload?: boolean;
  ack(payload?: unknown): Promise<void>;
}

type SlackMethods = {
  readonly api: { readonly method: string; readonly args: Record<string, unknown>; readonly token?: string | null; readonly readRetry?: boolean };
  readonly exportManifest: { readonly token: string; readonly appId: string };
  readonly upload: { readonly file: string; readonly filename: string; readonly channel_id: string }
    & ({ readonly thread_ts?: never } | { readonly thread_ts: string });
  readonly start: { readonly appId: string; readonly repairReady: boolean };
  readonly ready: null;
  readonly ack: { readonly key: number; readonly payload: unknown };
  readonly stop: null;
};

function driver(config: { bot: string; app?: string; team?: string; testRoot?: string | null }, peer: Peer): Driver<SlackMethods> {
  const local = testRoot(config.testRoot);
  const lifetime = new AbortController();
  const root = local ? local + "/api/" : "https://slack.com/api/";
  const apiFetch = async (target: string | URL, init?: RequestInit) => {
    const url = new URL(target);
    if (url.origin + "/api/" !== root || !url.pathname.startsWith("/api/")) {
      if (url.protocol !== "https:" || url.hostname !== "files.slack.com" ||
          !url.pathname.startsWith("/upload/v1/") || url.username || url.password || (url.port && url.port !== "443")) {
        throw new Error("Unauthorized Slack upload URL");
      }
      if (local) target = local + url.pathname + url.search;
      const headers = new Headers(init?.headers);
      headers.delete("authorization");
      init = { ...init, headers };
    }
    return boundedFetch(target, init, lifetime.signal);
  };
  const options = { slackApiUrl: root, logger, fetch: apiFetch, timeout: 15_000,
    retryConfig: { retries: 0 }, rejectRateLimitedCalls: true, allowAbsoluteUrls: false, teamId: config.team };
  const web = new WebClient(config.bot, options);
  const reads = new WebClient(config.bot, { ...options, retryConfig: { retries: 2 }, rejectRateLimitedCalls: false });
  let app: SocketModeClient | undefined;
  let appId = "";
  let connectedOnce = false;
  let identityRejected = false;
  let repairReady = false;
  let key = 0;
  const acknowledgements = new Map<number, SlackEnvelope["ack"]>();

  // This public extension hook adds the configured application identity check;
  // Slack's SDK still parses envelopes, binds ACKs to sockets and owns lifecycle.
  class OwnedSocket extends SocketModeClient {
    protected override async onWebSocketMessage(data: string | ArrayBuffer, binary: boolean, socket?: SocketModeClient["websocket"]) {
      if (binary) return super.onWebSocketMessage(data, binary, socket);
      const text = typeof data === "string" ? data : Buffer.from(data).toString();
      if (Buffer.byteLength(text) > 2 * 1024 * 1024) {
        if (connectedOnce) socket?.disconnect();
        else await this.disconnect();
        return;
      }
      const message = tryParseJson<{ type?: string; connection_info?: { app_id?: string } }>(text);
      if (!message) return;
      if (message.type === "hello" && message.connection_info?.app_id !== appId) {
        identityRejected = true;
        if (connectedOnce) socket?.disconnect();
        else await this.disconnect();
        return;
      }
      if (message.type === "hello") { connectedOnce = true; identityRejected = false; }
      await super.onWebSocketMessage(text, binary, socket);
    }
  }

  async function close() {
    lifetime.abort();
    await app?.disconnect();
    app = undefined;
    acknowledgements.clear();
  }
  return {
    close,
    async call({ method, body }) {
      try {
        if (method === "api") {
          const client = body.token ? new WebClient(body.token, options) :
            body.readRetry && ["auth.test", "bots.info", "users.info"].includes(body.method) ? reads : web;
          const result = await client.apiCall(body.method, body.args);
          if (result.ok !== true) throw new OutcomeError({ kind: "invalid" });
          if (result.response_metadata?.warnings?.includes("message_truncated")) throw new OutcomeError({ kind: "truncated" });
          return result;
        }
        if (method === "exportManifest") {
          let raw: string | undefined;
          const manifest = new WebClient(body.token, { ...options, fetch: async (target, init) => {
            const response = await apiFetch(target, init);
            raw = await response.clone().text();
            return response;
          } });
          const result = await manifest.apps.manifest.export({ app_id: body.appId });
          if (result.ok !== true || raw === undefined) throw new OutcomeError({ kind: "invalid" });
          // Preserve unrelated manifest numeric lexemes through the native projection.
          return raw;
        }
        if (method === "upload") {
          let publishing = false;
          const upload = new WebClient(config.bot, { ...options, timeout: 60_000, fetch: async (target, init) => {
            if (new URL(String(target)).pathname.endsWith("/files.completeUploadExternal")) publishing = true;
            return apiFetch(String(target), init);
          } });
          try {
            return await upload.files.uploadV2({ ...body, file: Buffer.from(body.file, "base64") });
          } catch (error) {
            if (!publishing) throw new OutcomeError({ kind: "unpublished" });
            throw error;
          }
        }
        if (method === "start") {
          if (!config.app) throw new Error("Slack Socket Mode requires an app token");
          appId = body.appId;
          repairReady = body.repairReady === true;
          app = new OwnedSocket({
            appToken: config.app, logger,
            clientOptions: { ...options, teamId: undefined, retryConfig: { retries: 2 } },
            serverPingTimeout: 35_000,
          });
          app.on("authenticated", (result: { url?: string }) => {
            const url = new URL(result.url ?? "");
            if (url.username || url.password || url.hash || !(
              (url.protocol === "wss:" && url.hostname.endsWith(".slack.com") && (!url.port || url.port === "443")) ||
              (local && url.protocol === "ws:" && url.hostname === "127.0.0.1")
            )) throw new Error("Unauthorized Slack Socket Mode URL");
          });
          app.on("connected", () => peer.emit({ event: "connected" }));
          app.on("reconnecting", () => peer.emit({ event: "reconnecting" }));
          app.on("disconnected", () => { acknowledgements.clear(); peer.emit({ event: "disconnected" }); });
          app.on("slack_event", (event: SlackEnvelope) => {
            if (typeof event.envelope_id !== "string" || !event.envelope_id) return;
            const id = ++key;
            acknowledgements.set(id, event.ack);
            peer.emit({ event: "envelope", key: id, id: event.envelope_id, type: event.type,
              body: event.body, retry: event.retry_num, acceptsPayload: event.accepts_response_payload === true,
              repairReady, receivedAt: Date.now() });
          });
          await app.start();
          return null;
        }
        if (method === "ready") { repairReady = true; return null; }
        if (method === "ack") {
          const ack = acknowledgements.get(body.key);
          acknowledgements.delete(body.key);
          if (!ack) throw new Error("Slack ACK is no longer owned");
          await ack(body.payload ?? undefined);
          return null;
        }
        if (method === "stop") { await close(); return null; }
        throw new Error("Unsupported Slack SDK operation");
      } catch (error) {
        if (error instanceof OutcomeError) throw error;
        if (identityRejected) throw new OutcomeError({ kind: "identity" });
        if (error instanceof WebAPIRateLimitedError) {
          const retry = error.retryAfter * 1000;
          throw new OutcomeError({ kind: "rateLimited", retryAfterMs: Number.isSafeInteger(retry) && retry >= 0 ? retry : null });
        }
        if (error instanceof WebAPIHTTPError) throw new OutcomeError({ kind: "status", status: error.statusCode });
        if (error instanceof WebAPIPlatformError && /^[a-z_]{1,64}$/.test(error.data.error)) {
          throw new OutcomeError({ kind: "platform", code: error.data.error });
        }
        throw new OutcomeError({ kind: "transport" });
      }
    },
  };
}

serve(driver).catch(() => { process.exitCode = 1; });
