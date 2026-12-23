import OpenAI from "openai";
import { LiveWS } from "openai/resources/live/ws";
import { serve, testRoot } from "./sdk-worker";

type LiveConfig = { readonly key: string; readonly testRoot: string | null };

await serve<LiveConfig, { readonly send: OpenAI.Live.ClientEvent }>((config, peer) => {
  const root = testRoot(config.testRoot);
  const connection = new LiveWS(new OpenAI({
    apiKey: config.key, baseURL: root ? `${root}/v1` : undefined, maxRetries: 0,
  }), { maxPayload: 256 * 1024, maxQueueSize: 128 * 1024, handshakeTimeout: 15_000 });
  let closed = false;
  const failed = () => {
    if (!closed) peer.emit({ event: "live", value: { type: "error" } });
  };
  void (async () => {
    try {
      for await (const entry of connection.stream({ maxBufferedEvents: 64 })) {
        if (closed) return;
        if (entry.type === "message") {
          peer.emit({ event: "live", value: entry.message.type === "error" ? { type: "error" } : entry.message });
        } else if (entry.type === "error" || entry.type === "raw" || entry.type === "close") {
          failed();
          connection.close();
          return;
        }
      }
    } catch { failed(); connection.close(); }
  })();
  return {
    async call({ method, body: event }) {
      if (method !== "send" || closed) throw new Error("Live connection is unavailable");
      connection.send(event);
    },
    async close() { closed = true; connection.close(); },
  };
});
