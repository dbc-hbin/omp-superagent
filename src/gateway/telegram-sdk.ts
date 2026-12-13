import { Api, InputFile, type RawApi } from "grammy/web";

/** Private, single-request child. Native Gateway owns admission, retries and settlement. */
interface Request {
  token: string;
  method: keyof RawApi;
  body: Record<string, unknown>;
  document?: { name: string; data: string };
  testRoot?: string;
}

async function execute(request: Request): Promise<Uint8Array> {
  let apiRoot = "https://api.telegram.org";
  if (request.testRoot !== undefined) {
    const url = new URL(request.testRoot);
    if (request.token !== "900:LOCAL_TEST_ONLY" || url.protocol !== "http:" ||
      url.hostname !== "127.0.0.1" || url.pathname !== "/" || url.search || url.hash || url.username || url.password) {
      throw new Error("Invalid Telegram SDK test endpoint");
    }
    apiRoot = url.origin;
  }
  let captured: Uint8Array | undefined;
  const api = new Api(request.token, {
    apiRoot, sensitiveLogs: false, timeoutSeconds: 45,
    fetch: async (url: string | URL, options: RequestInit = {}) => {
      const response = await fetch(url, { ...options, redirect: "manual" });
      const chunks: Uint8Array[] = [];
      let length = 0;
      const reader = response.body?.getReader();
      if (reader) for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        length += value.byteLength;
        if (length > 16 * 1024 * 1024) {
          await reader.cancel();
          throw new Error("Telegram SDK response exceeded its size bound");
        }
        chunks.push(value);
      }
      const bytes = Buffer.concat(chunks);
      // Keep raw bytes/status: the native parser owns strict envelope and integer
      // semantics. SDK exceptions must not weaken rejected/uncertain settlement.
      captured = Buffer.concat([Buffer.from(`${response.status}\n`), bytes]);
      return new Response(bytes, { status: response.status });
    },
  });
  const body = request.document ? {
    ...request.body,
    document: new InputFile(Buffer.from(request.document.data, "base64"), request.document.name),
  } : request.body;
  try {
    if (request.method === "getMe" || request.method === "getWebhookInfo") await api.raw[request.method]();
    // Payloads are constructed by the trusted native adapter; the SDK owns their
    // wire serialization, including multipart boundaries and file names.
    else await (api.raw[request.method] as (body: object) => Promise<unknown>)(body);
  } catch {
    if (!captured) throw new Error("Telegram SDK request did not complete");
  }
  if (!captured) throw new Error("Telegram SDK returned no HTTP response");
  return captured;
}

try {
  const request: Request = await Bun.stdin.json();
  await Bun.write(Bun.stdout, await execute(request));
} catch {
  // SDK causes can contain bot tokens, URLs or user payloads. Never log them.
  process.exitCode = 1;
}
