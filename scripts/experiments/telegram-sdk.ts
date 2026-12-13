#!/usr/bin/env bun
// Offline replacement experiment: run the existing SDK against the same HTTP
// cases checked by the production Rust API test. Never contacts Telegram.
import { strict as assert } from "node:assert";
import { Api, GrammyError } from "grammy";
import cases from "../../test/fixtures/telegram-api-contract.json";

// These guards remain application code even after substituting the SDK.
async function guardedFetch(url: string | URL, options: RequestInit = {}): Promise<Response> {
  // Translate the SDK's Node AbortSignal into Bun's native fetch signal.
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (options.signal?.aborted) abort();
  options.signal?.addEventListener("abort", abort, { once: true });
  let response: Response;
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    response = await fetch(url, { ...options, signal: controller.signal, redirect: "manual" });
    const reader = response.body?.getReader();
    if (!reader) throw new Error("Telegram returned no API response");
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > 16 * 1024 * 1024) {
        await reader.cancel();
        throw new Error("Telegram API response exceeded its size bound");
      }
      chunks.push(value);
    }
  } finally { options.signal?.removeEventListener("abort", abort); }
  const body = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
  const envelope: unknown = JSON.parse(body);
  const malformed = () => new Error("Telegram returned an invalid API response");
  if (response.status >= 300 && response.status < 400 || !envelope ||
    typeof envelope !== "object" || Array.isArray(envelope) || !("ok" in envelope) ||
    typeof envelope.ok !== "boolean") throw malformed();
  const code = "error_code" in envelope ? envelope.error_code : null;
  const result = "result" in envelope ? envelope.result : null;
  const description = "description" in envelope ? envelope.description : "";
  if (typeof description !== "string" || code !== null &&
    (typeof code !== "number" || !Number.isInteger(code) || code < 0 || code > 65_535)) throw malformed();
  if ("parameters" in envelope && envelope.parameters !== null) {
    const parameters = envelope.parameters;
    if (typeof parameters !== "object" || Array.isArray(parameters)) throw malformed();
    if ("retry_after" in parameters && parameters.retry_after !== null &&
      (typeof parameters.retry_after !== "number" || !Number.isSafeInteger(parameters.retry_after) ||
        parameters.retry_after < 0)) throw malformed();
  }
  if (envelope.ok) {
    if (response.status !== 200 || code !== null || result === null) throw malformed();
  } else if (typeof code !== "number" || code < 400 || code > 599 || result !== null ||
    response.status !== 200 && response.status !== code) throw malformed();
  return new Response(body, { status: response.status });
}

const mode = process.argv[2] ?? "plain";
assert.ok(mode === "plain" || mode === "guarded", "usage: telegram-sdk.ts [plain|guarded]");
const observed = [];
for (const item of cases) {
  let requests = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(request) {
      assert.equal(new URL(request.url).pathname, "/bot900:LOCAL_TEST_ONLY/sendMessage");
      requests++;
      return new Response(item.body, { status: item.status });
    },
  });
  const api: Api = new Api("900:LOCAL_TEST_ONLY", {
    apiRoot: `http://127.0.0.1:${server.port}`,
    timeoutSeconds: 45,
    baseFetchConfig: { redirect: "manual" },
    ...(mode === "guarded" ? { fetch: guardedFetch } : {}),
  });
  let outcome;
  try {
    const result: unknown = await api.raw.sendMessage({ chat_id: 42, text: "fixture" });
    outcome = { certainty: "confirmed", retryAfterMs: null, result };
  } catch (error) {
    const code = error instanceof GrammyError ? error.error_code : undefined;
    const rejected = Number.isInteger(code) && code! >= 400 && code! <= 499 && code !== 408;
    outcome = {
      certainty: rejected ? "rejected" : "uncertain",
      retryAfterMs: code === 429 && error instanceof GrammyError
        && Number.isSafeInteger(error.parameters.retry_after)
        ? error.parameters.retry_after! * 1000 : null,
    };
  } finally {
    await server.stop(true);
  }
  assert.equal(requests, 1, item.name);
  let matched = true;
  try { assert.deepEqual(outcome, item.expected); } catch { matched = false; }
  observed.push({ name: item.name, matched, requests, expected: item.expected, observed: outcome });
}
const mismatches = observed.filter(row => !row.matched).length;
console.log(JSON.stringify({
  candidate: `grammy ${mode}, no retry transformer, manual redirects, 45s timeout`,
  cases: observed.length, mismatches, adopted: false,
  scope: "HTTP outcome corpus only; process ownership, ingress, uploads and full adapter equivalence are not established",
  observed,
}, null, 2));
process.exitCode = mismatches ? 1 : 0;
