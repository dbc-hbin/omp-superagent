import { expect, spyOn, test } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { create, finalize, Flag, GoogleApiError, is as hasErrorFlag, ProviderHttpError } from "@oh-my-pi/pi-ai/error";
import { CONNECT_END_STREAM_FLAG, frameConnectMessage } from "@oh-my-pi/pi-ai/providers/connect-frame";
import { streamCursor } from "@oh-my-pi/pi-ai/providers/cursor";
import { extractGoogleErrorMessage, googleStreamChunkError } from "@oh-my-pi/pi-ai/providers/google-shared";
import { CodexApiError } from "@oh-my-pi/pi-ai/providers/openai-codex/response-handler";
import { captureOpenAIHttpError } from "@oh-my-pi/pi-ai/utils/openai-http";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { ErrorDetailsSchema } from "@oh-my-pi/pi-catalog/discovery/cursor-proto";
import { create as proto, toBinary } from "@oh-my-pi/pi-catalog/discovery/protobuf";
import { CURSOR_BIDI_APPEND_PATH, CURSOR_RUN_SSE_PATH } from "@oh-my-pi/pi-catalog/wire/cursor";
import { RpcPromptResults } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-prompt-results";
import type { RpcPromptResultFrame } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import { providerRefusalData } from "@oh-my-pi/pi-coding-agent/session/provider-refusal";
import type { ModelUsageEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { headRecoveryEvidence, laneQuotaExhausted, settledLaneReceipt } from "../src/runtime/head-recovery";
import { recoveryEvidenceFromReply } from "../src/runtime/native-frames";
import { nativePromptDigest } from "../src/omp/native-outcome";
import { workflowContext } from "../src/lane/workflow";

const codexMessage = "Codex error event: The usage limit has been reached (code=usage_limit_reached)";
const codexError = { provider: "openai-codex", model: "gpt-5.4", message: codexMessage, retryable: false };
const assistantError = { role: "assistant", provider: "openai-codex", stopReason: "error" };
const billingError = { provider: "openai", httpStatus: 429, retryable: false };
const billingDetail = "You exceeded your current quota, please check your plan and billing details.";
const cursorQuotaMessage = "Cursor USAGE_PRICING_REQUIRED: Your prepaid balance is used up";
const googleErrorInfo = "type.googleapis.com/google.rpc.ErrorInfo";
const googleQuotaBody = JSON.stringify({ error: { status: "RESOURCE_EXHAUSTED",
  details: [{ "@type": googleErrorInfo, reason: "QUOTA_EXHAUSTED" }] } });

test.each<{ name: string; failure: unknown }>([
  { name: "native assistant UsageLimit flag without prose", failure: { ...assistantError, errorId: create(Flag.UsageLimit) } },
  { name: "native RPC UsageLimit flag without prose", failure: { errorId: create(Flag.UsageLimit) } },
  { name: "native billing status without prose", failure: { httpStatus: 402 } },
  { name: "native opaque quota status", failure: { httpStatus: 429, message: "429" } },
  { name: "native Codex error event", failure: codexError },
  { name: "native Codex response failure", failure: { ...codexError,
    message: "Codex response failed (code=usage_limit_reached, status=failed)" } },
  { name: "Codex assistant continuation with a native retry hint", failure: { ...assistantError,
    errorMessage: `${codexMessage} retry-after-ms=45000`, errorId: create(Flag.UsageLimit) } },
  { name: "OpenAI Responses error event", failure: { ...billingError,
    message: `Error Code insufficient_quota: ${billingDetail}` } },
  { name: "OpenAI Responses failed response", failure: { ...billingError,
    message: `insufficient_quota: ${billingDetail}` } },
  { name: "stock HTTP formatter omitting null param", failure: { ...billingError,
    message: `429 ${billingDetail} (type=insufficient_quota param=insufficient_quota)` } },
  { name: "stock HTTP formatter preserving code", failure: { ...billingError,
    message: `429 ${billingDetail} (type=invalid_request_error param=model code=insufficient_quota)` } },
  { name: "OpenAI assistant continuation", failure: { ...assistantError, provider: "openai",
    errorMessage: `429 ${billingDetail} (type=insufficient_quota param=insufficient_quota)`, errorStatus: 429 } },
  { name: "custom model using native Responses API", failure: { ...assistantError, provider: "my-responses",
    api: "openai-responses", errorMessage: `insufficient_quota: ${billingDetail}` } },
])("recognizes provider quota evidence: $name", ({ failure }) => {
  expect(laneQuotaExhausted(failure)).toBe(true);
});

test.each<{ name: string; failure: unknown }>([
  { name: "bare status", failure: billingError },
  { name: "per-minute native throttle", failure: { ...billingError, retryable: true,
    message: "Rate limit reached for requests per minute (code=rate_limit_exceeded)" } },
  { name: "local session cost cap", failure: { code: "cost_cap", message: "Local session cost cap reached", retryable: false } },
  { name: "DashScope per-minute throttle", failure: { type: "insufficient_quota", httpStatus: 429,
    message: `${billingDetail} See https://help.aliyun.com/error-code#token-limit` } },
  { name: "native model capacity", failure: { ...billingError, provider: "google",
    message: `Google API error (429): ${googleQuotaBody.replace("QUOTA_EXHAUSTED", "MODEL_CAPACITY_EXHAUSTED")}` } },
  { name: "Google quota text in assistant content rather than error metadata", failure: { ...assistantError, provider: "google",
    api: "google-generative-ai", errorStatus: 429, errorMessage: "Generic error",
    content: [{ type: "text", text: `Google API error (429): ${googleQuotaBody}` }] } },
  { name: "Cursor generic 429", failure: { ...billingError, provider: "cursor", message: "Cursor RunSSE failed with HTTP 429" } },
  { name: "server overload", failure: { httpStatus: 503, message: "Service overloaded" } },
  { name: "raw prose", failure: codexMessage },
  { name: "user message", failure: { ...codexError, role: "user", code: "usage_limit_reached" } },
  { name: "assistant text instead of error metadata", failure: { ...assistantError,
    content: [{ type: "text", text: codexMessage }], errorMessage: "Connection closed" } },
  { name: "aborted assistant", failure: { ...assistantError, errorMessage: codexMessage, stopReason: "aborted" } },
])("leaves native non-quota outcomes outside the quota hold: $name", ({ failure }) => {
  expect(laneQuotaExhausted(failure)).toBe(false);
});

test.each([
  { provider: "openai", httpStatus: 429, message: billingDetail },
  { provider: "custom-openai-compatible", httpStatus: 429, message: "insufficient_quota" },
  { provider: "cursor", httpStatus: 429, message: cursorQuotaMessage },
])("uses public SDK quota text classification for $provider", failure => {
  expect(laneQuotaExhausted(failure)).toBe(true);
});

test.each([
  ["usage_limit_reached", true],
  ["usage_not_included", true],
  ["rate_limit_exceeded", false],
] as const)("classifies the stock Codex formatted HTTP outcome (%s)", async (type, exhausted) => {
  const http = new Response(JSON.stringify({ error: { type, plan_type: "plus" } }), { status: 429 });
  const native = await finalize(await CodexApiError.fromResponse(http), {
    api: "openai-codex-responses", provider: codexError.provider,
  });
  expect(laneQuotaExhausted({ ...assistantError, stopReason: native.stopReason,
    errorMessage: native.message, errorStatus: native.status, errorId: native.id })).toBe(exhausted);
  expect(laneQuotaExhausted({ ...codexError, message: native.message, httpStatus: native.status,
    retryable: hasErrorFlag(native.id, Flag.Transient) })).toBe(exhausted);
});

test.each([
  ["insufficient_quota", true],
  ["rate_limit_exceeded", false],
] as const)("distinguishes billing from throttling in a stock OpenAI 429 (%s)", async (code, exhausted) => {
  const message = code === "insufficient_quota" ? billingDetail : "Rate limit reached for requests per minute";
  const http = new Response(JSON.stringify({ error: { type: code, param: null, code, message } }), { status: 429 });
  const error = await captureOpenAIHttpError(http);
  const native = await finalize(error, {
    provider: "openai", api: "openai-responses", capturedErrorResponse: error.captured,
    rawRequestDump: { provider: "openai", api: "openai-responses", model: "gpt-5.4" },
  });
  expect(laneQuotaExhausted({ ...billingError, provider: "openai-api", message: native.message, httpStatus: native.status,
    retryable: hasErrorFlag(native.id, Flag.Transient) })).toBe(exhausted);
});

const emptyUsage = {
  input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

async function expectNativeQuota(message: AssistantMessage, exhausted: boolean) {
  const receipt = Promise.withResolvers<RpcPromptResultFrame>();
  const prompts = new RpcPromptResults({
    isRunActive: false, isStreaming: false, hasAdmittedSubmission: false, queuedMessageCount: 0,
  }, receipt.resolve);
  const ticket = prompts.begin("native-quota");
  prompts.observe({ type: "agent_start" });
  prompts.observe({ type: "agent_end", messages: [message] });
  prompts.settle(ticket);
  const frame = await receipt.promise;
  expect(frame.status).toBe("error");
  expect({ receipt: laneQuotaExhausted(frame.error), continuation: laneQuotaExhausted(message) })
    .toEqual({ receipt: exhausted, continuation: exhausted });
}

test.each([
  { reason: "QUOTA_EXHAUSTED", api: "google-generative-ai", provider: "google", wire: "http", exhausted: true },
  { reason: "INSUFFICIENT_G1_CREDITS_BALANCE", api: "google-gemini-cli", provider: "google-antigravity", wire: "cloud", exhausted: true },
  { reason: "QUOTA_EXHAUSTED", api: "google-vertex", provider: "google-vertex", wire: "stream", exhausted: true },
  { reason: "QUOTA_EXHAUSTED", api: "google-generative-ai", provider: "google", wire: "stream", noHttpStatus: true, exhausted: true },
  { reason: "RATE_LIMIT_EXCEEDED", api: "google-gemini-cli", provider: "google-antigravity", wire: "cloud", exhausted: false },
  { reason: "MODEL_CAPACITY_EXHAUSTED", api: "google-vertex", provider: "google-vertex", wire: "stream", exhausted: false },
  { reason: "MODEL_CAPACITY_EXCEEDED", api: "google-generative-ai", provider: "google", wire: "http", simultaneousQuota: true, exhausted: false },
  { reason: "QUOTA_EXHAUSTED", api: "google-generative-ai", provider: "google", wire: "http",
    type: "type.googleapis.com/google.rpc.QuotaFailure", exhausted: true },
  { reason: "QUOTA_EXHAUSTED_WINDOW", api: "google-generative-ai", provider: "google", wire: "http", exhausted: true },
] as const)("classifies Google $wire ErrorInfo $reason for receipts and continuations (quota=$exhausted)", async row => {
  const info = { "@type": "type" in row ? row.type : googleErrorInfo, reason: row.reason, domain: "googleapis.com" };
  const details = "simultaneousQuota" in row ? [info, { ...info, reason: "QUOTA_EXHAUSTED" }] : [info];
  const failure = { ...("noHttpStatus" in row ? {} : { code: 429 }), status: "RESOURCE_EXHAUSTED", message: "Request blocked", details };
  const body = JSON.stringify({ error: failure }, null, 2);
  // Current SDK removed its Cloud Code Assist adapter; older stock Hosts still emit this envelope.
  const error = row.wire === "cloud"
    ? new ProviderHttpError(`Cloud Code Assist API error (429): ${body}`, 429, { headers: new Headers({ "retry-after": "1" }) })
    : row.wire === "stream" ? googleStreamChunkError(failure, row.provider)
      : new GoogleApiError(`Google API error (429): ${extractGoogleErrorMessage(body, 429)}`, 429);
  const native = await finalize(error, { api: row.api, provider: row.provider });
  await expectNativeQuota({
    role: "assistant", provider: row.provider, api: row.api, model: "google-fixture", timestamp: 0, usage: emptyUsage, content: [],
    stopReason: native.stopReason, errorMessage: native.message, errorStatus: native.status, errorId: native.id,
  }, row.exhausted);
});

test.each([[44, true], [45, false], [50, false]] as const)(
  "classifies stock Cursor Connect code %d for receipts and continuations", async (code, exhausted) => {
    const detail = toBinary(ErrorDetailsSchema, proto(ErrorDetailsSchema, { error: code }));
    const trailer = { error: { code: "resource_exhausted", message: "Request blocked",
      details: [{ type: "aiserver.v1.ErrorDetails", value: Buffer.from(detail).toString("base64") }] } };
    const frame = frameConnectMessage(Buffer.from(JSON.stringify(trailer)), CONNECT_END_STREAM_FLAG);
    const baseUrl = "http://127.0.0.1";
    const model = buildModel({ api: "cursor-agent", provider: "cursor", id: "composer-2.5", name: "Composer fixture",
      baseUrl, input: ["text"], reasoning: false, contextWindow: 65_536, maxTokens: 4096, cost: emptyUsage.cost });
    const fetchStub = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: Parameters<typeof fetch>[0]) => {
      const url = new URL(String(input));
      if (url.origin === baseUrl && url.pathname === CURSOR_RUN_SSE_PATH) return new Response(new Uint8Array(frame));
      if (url.origin === baseUrl && url.pathname === CURSOR_BIDI_APPEND_PATH) return new Response(null);
      throw new Error("Unexpected request from the isolated Cursor fixture");
    }, { preconnect() { throw new Error("Unexpected preconnect from the isolated Cursor fixture"); } }));
    try {
      const message = await streamCursor(model, { messages: [{ role: "user", timestamp: 0, content: "Work" }] }, {
        apiKey: "fixture-only", transport: "http1", providerRetryWait: async () => {},
      }).result();
      expect(message.errorStatus).toBe(429);
      await expectNativeQuota(message, exhausted);
    } finally {
      fetchStub.mockRestore();
    }
  },
);


const timestamp = "2026-01-01T00:00:00Z";
const sourceId = "discord:lane:original";
const requestId = `sg-${nativePromptDigest(sourceId)}-1`;
const activation = { id: "activation", type: "custom", customType: "session_activation" };
const userEntry = { id: "prompt", type: "message", message: { role: "user", timestamp: Date.parse(timestamp),
  content: workflowContext(`Request ID: ${sourceId}\n\nOriginal source ID: ${sourceId}\n\nOriginal authorized conversation: discord:lane\n\nTask: work`) } };
const assistantEntry = { id: "assistant", type: "message", message: { ...assistantError,
  api: "openai-codex-responses", model: codexError.model, timestamp: Date.parse(timestamp), usage: emptyUsage,
  errorMessage: codexMessage, errorStatus: 429, content: [] } };
type Row = { readonly id: string; readonly type: string; readonly [key: string]: unknown };
const chain = (...entries: readonly Row[]) => entries.map((entry, index) => ({
  ...entry, parentId: entries[index - 1]?.id ?? null, timestamp,
}));
const owner = { sessionId: "lane-session", sessionFile: "/private/lane.jsonl", requestId, hostPid: 42, cursor: activation.id };
const settledEntries = chain(activation, userEntry, assistantEntry);
const toolStart = { id: "tool-start", type: "custom", customType: "tool_execution_start",
  data: { toolCallId: "lookup", toolName: "lookup", startedAt: timestamp } };
const toolResult = { id: "tool-result", type: "message",
  message: { role: "toolResult", toolCallId: "lookup", toolName: "lookup", content: [], isError: false, timestamp: 0 } };

test("a native quota failure proves no tool effects without relaxing the HEAD quota hold", () => {
  expect(headRecoveryEvidence(settledEntries, owner)).toMatchObject({
    settledToolFreeError: true, toolFreeFailure: false, quotaFailure: { model: { provider: codexError.provider, id: codexError.model } },
  });
  expect(headRecoveryEvidence(chain(activation, userEntry, toolStart, toolResult, assistantEntry), owner)).toMatchObject({
    settledToolFreeError: false, toolFreeFailure: false, quotaFailure: null,
  });
  expect(headRecoveryEvidence(chain(activation, userEntry, toolStart, assistantEntry), owner)).toMatchObject({
    settledToolFreeError: false, toolFreeFailure: false, quotaFailure: null,
  });
});

test("native quota flags preserve the hold without mutating journal evidence or its fingerprint", () => {
  const message = Object.freeze({ ...assistantEntry.message, errorMessage: "Provider request stopped",
    errorId: create(Flag.UsageLimit) });
  const entries = chain(activation, userEntry, { ...assistantEntry, message });
  const before = JSON.stringify(entries);
  expect(laneQuotaExhausted(message)).toBe(true);
  const evidence = headRecoveryEvidence(entries, owner);
  expect(evidence).toMatchObject({ settledToolFreeError: true, toolFreeFailure: false,
    quotaFailure: { model: { provider: codexError.provider, id: codexError.model } } });
  expect(JSON.stringify(entries)).toBe(before);
  expect(headRecoveryEvidence(entries, owner)?.fingerprint).toBe(evidence?.fingerprint);
});

test("a recovery journal read preserves SDK evidence and does not reinterpret a refusal", () => {
  const operation = "read native failure evidence";
  const expected = headRecoveryEvidence(settledEntries, owner);
  expect(expected).not.toBeNull();
  expect(recoveryEvidenceFromReply({ success: true, data: { entries: settledEntries } }, owner, operation)).toEqual(expected);
  expect(() => recoveryEvidenceFromReply({ success: false, error: "fixture unavailable" }, owner, operation))
    .toThrow("read native failure evidence was not acknowledged by the native host");
  expect(recoveryEvidenceFromReply({ success: true, data: { entries: "malformed" } }, owner, operation)).toBeNull();
});

const refusalAssistant: AssistantMessage = {
  role: "assistant", stopReason: "error", stopDetails: { type: "refusal" }, content: [],
  provider: "anthropic", api: "anthropic-messages", model: "refusal-fixture", timestamp: 0, usage: emptyUsage,
  errorMessage: "Refusal (reasoning_extraction): blocked by provider policy",
};
const passiveRefusalContent: AssistantMessage["content"] = [
  { type: "thinking", thinking: "Partial reasoning" },
  { type: "redactedThinking", data: "opaque" },
  { type: "fallback", from: { model: "original" }, to: { model: "fallback" } },
  { type: "text", text: "Partial response" },
];
const refusalEntry = { id: "refusal", type: "custom", customType: "provider_refusal",
  data: providerRefusalData({ ...refusalAssistant, content: passiveRefusalContent }) };
const passiveExit = { id: "exit", type: "custom", customType: "session_exit",
  data: { kind: "normal", reason: "dispose", recordedAt: timestamp } };

test("a native pre-tool refusal with passive output remains tool-free across restart bookkeeping", () => {
  const snapshot = { id: "snapshot", type: "custom_message", customType: "eval-state-context", content: "Kernel state", display: false };
  expect(headRecoveryEvidence(chain(activation, userEntry, refusalEntry, passiveExit, snapshot), owner))
    .toMatchObject({ settledToolFreeError: true, toolFreeFailure: true, quotaFailure: null });
});

test.each([
  { type: "anthropicServerTool", block: { type: "server_tool_use", name: "web_search", id: "srvtoolu_lookup", input: { query: "weather" } } },
  { type: "anthropicServerTool", block: { type: "web_search_tool_result", tool_use_id: "srvtoolu_lookup", content: [] } },
  { type: "toolCall", id: "tool-call", name: "lookup", arguments: {} },
  { type: "image", data: "cG5n", mimeType: "image/png" },
] satisfies AssistantMessage["content"])("a native failure with $type does not authorize tool-free recovery", part => {
  const failed = { ...refusalAssistant, content: [...passiveRefusalContent, part] };
  for (const entry of [
    { id: "failed", type: "message", message: failed },
    { ...refusalEntry, data: providerRefusalData(failed) },
  ]) {
    const evidence = headRecoveryEvidence(chain(activation, userEntry, entry), owner);
    expect(evidence?.settledToolFreeError ?? false).toBe(false);
    expect(evidence?.toolFreeFailure ?? false).toBe(false);
  }
});

test.each([
  { name: "one web search", server: { webSearch: 1, webFetch: 0 }, toolFree: false },
  { name: "one web fetch", server: { webSearch: 0, webFetch: 1 }, toolFree: false },
  { name: "both counters zero", server: { webSearch: 0, webFetch: 0 }, toolFree: true },
])("classifies $name from native usage without retained tool blocks", ({ server, toolFree }) => {
  const failed = { ...refusalAssistant, content: passiveRefusalContent,
    usage: { ...emptyUsage, input: 12, output: 4, totalTokens: 16, server } };
  const assistant = { id: "failed", type: "message", message: failed };
  const refusal = { ...refusalEntry, data: providerRefusalData(failed) };
  const usage = { id: "usage", type: "model_usage", parentId: userEntry.id, timestamp,
    purpose: "recap", api: failed.api, provider: failed.provider, model: failed.model, usage: failed.usage,
    stopReason: failed.stopReason } satisfies ModelUsageEntry;
  const prove = (...entries: readonly Row[]) =>
    headRecoveryEvidence(chain(activation, userEntry, ...entries), owner)?.settledToolFreeError;
  expect({ assistant: prove(assistant), refusal: prove(refusal),
    separateUsageBefore: prove(usage, refusalEntry), separateUsageAfter: prove(refusalEntry, usage) })
    .toEqual({ assistant: toolFree, refusal: toolFree, separateUsageBefore: toolFree, separateUsageAfter: toolFree });
});

test.each<{ name: string; before?: Row; after?: Row }>([
  { name: "a future assistant block",
    before: { id: "assistant", type: "message", message: { ...refusalAssistant, content: [{ type: "futureToolResult" }] } } },
  { name: "an opaque provider history payload", before: { id: "assistant", type: "message", message: { ...refusalAssistant,
    providerPayload: { type: "openaiResponsesHistory", items: [{ type: "web_search_call", status: "completed" }] },
  } } },
  { name: "a refusal without retained content", before: { ...refusalEntry, data: { stopType: "refusal" } } },
  { name: "a future refusal block", before: { ...refusalEntry, data: { ...refusalEntry.data, content: [{ type: "futureToolResult" }] } } },
  { name: "an unknown custom entry", after: { id: "marker", type: "custom", customType: "extension-work-start" } },
  { name: "an unknown custom message", after: { id: "message", type: "custom_message", customType: "extension-prompt", content: "Continue" } },
  { name: "a later exit with pending tools", after: { ...passiveExit,
    data: { ...passiveExit.data, pendingToolCalls: [{ toolName: "lookup", toolCallId: "late-tool" }] } } },
])("does not release a tool-free failure with $name", ({ before, after }) => {
  const evidence = headRecoveryEvidence(chain(activation, userEntry, before ?? refusalEntry, ...(after ? [after] : [])), owner);
  expect(evidence?.settledToolFreeError ?? false).toBe(false);
  expect(evidence?.toolFreeFailure ?? false).toBe(false);
});

test.each([
  { provider: "cursor", api: "cursor-agent", model: "composer-2.5", message: cursorQuotaMessage },
  { provider: "google-antigravity", api: "google-gemini-cli", model: "gemini-fixture",
    message: `Cloud Code Assist API error (429): ${googleQuotaBody.replace("QUOTA_EXHAUSTED", "INSUFFICIENT_G1_CREDITS_BALANCE")}` },
])("$provider quota leaves HEAD held without granting Codex auto-release", error => {
  const terminal = { ...assistantEntry, message: { ...assistantEntry.message, ...error, errorMessage: error.message } };
  expect(headRecoveryEvidence(chain(activation, userEntry, terminal), owner))
    .toMatchObject({ settledToolFreeError: true, toolFreeFailure: false, quotaFailure: null });
});

test("recovers the native terminal after finished tools without borrowing an intermediate response", () => {
  const intermediate = { id: "intermediate", type: "message", message: { ...assistantEntry.message, stopReason: "toolUse",
    content: [{ type: "toolCall", id: "lookup", name: "lookup", arguments: {} }] } };
  const outcome = settledLaneReceipt(chain(activation, userEntry, intermediate, toolStart, toolResult, assistantEntry, passiveExit), owner);
  expect(outcome).toMatchObject({ frame: { id: requestId, status: "error", agentInvoked: true, sessionSettled: true,
    error: { provider: codexError.provider, model: codexError.model, message: codexMessage } } });
  expect(outcome?.assistant).toEqual(assistantEntry.message);
});

test.each<{ name: string; entries: Row[] }>([
  { name: "different source", entries: chain(activation, { ...userEntry,
    message: { ...userEntry.message, content: workflowContext("Request ID: another-source\n\nTask: quoted work") } }, assistantEntry) },
  { name: "missing original user", entries: chain(activation, assistantEntry) },
  { name: "duplicated source", entries: chain(activation, userEntry, { ...userEntry, id: "second-user" }, assistantEntry) },
  { name: "overlapping unrelated user", entries: chain(activation, userEntry,
    { ...userEntry, id: "second-user", message: { ...userEntry.message, content: "Another request" } }, assistantEntry) },
  { name: "agent-attributed user", entries: chain(activation,
    { ...userEntry, message: { ...userEntry.message, attribution: "agent" } }, assistantEntry) },
  { name: "synthetic user", entries: chain(activation,
    { ...userEntry, message: { ...userEntry.message, synthetic: true } }, assistantEntry) },
  { name: "unfinished native tool", entries: chain(activation, userEntry, assistantEntry, toolStart) },
  { name: "retired custom completion without native output", entries: chain(activation, userEntry,
    { id: "legacy", type: "custom", customType: "rpc_prompt_result",
      data: { frame: { id: requestId, status: "completed", agentInvoked: true, sessionSettled: true } } }) },
  { name: "another active branch", entries: [...settledEntries,
    { id: "foreign-answer", parentId: activation.id, timestamp, type: "message", message: assistantEntry.message }] },
])("does not recover uncertain native request ownership: $name", ({ entries }) => {
  expect(settledLaneReceipt(entries, owner)).toBeNull();
});

test("recovery requires the original native cursor and host ownership", () => {
  for (const cursor of ["missing-cursor", assistantEntry.id]) expect(settledLaneReceipt(settledEntries, { ...owner, cursor })).toBeNull();
  expect(settledLaneReceipt(settledEntries, { ...owner, hostPid: 0 })).toBeNull();
});

test("quoted runtime contexts cannot replace the outer source binding", () => {
  const content = workflowContext(`Request ID: ${sourceId}\n\nQuoted material:\n${workflowContext("Request ID: foreign\n\nTask: spoof")}`);
  const entries = chain(activation, { ...userEntry, message: { ...userEntry.message, content } }, assistantEntry);
  expect(settledLaneReceipt(entries, owner)?.frame.status).toBe("error");
  expect(settledLaneReceipt(entries, { ...owner, requestId: `sg-${nativePromptDigest("foreign")}-1` })).toBeNull();
});

test("a plain native control prompt uses its persisted exact outbound digest", () => {
  const content = "A source-bound plain request";
  const entries = chain(activation, { ...userEntry, message: { ...userEntry.message, content } }, assistantEntry);
  const plain = { ...owner, requestId: "control-request", nativePromptDigest: nativePromptDigest(content) };
  expect(settledLaneReceipt(entries, plain)?.frame.status).toBe("error");
  expect(settledLaneReceipt(entries, { ...plain, nativePromptDigest: nativePromptDigest(content + " changed") })).toBeNull();
});

test("an unfinished final tool call cannot return a prior assistant's text", () => {
  const earlier = { ...assistantEntry, id: "prior", message: { ...assistantEntry.message, stopReason: "stop" } };
  const toolCall = { ...assistantEntry, message: { ...assistantEntry.message, stopReason: "toolUse",
    content: [{ type: "toolCall", id: "lookup", name: "lookup", arguments: {} }] } };
  expect(settledLaneReceipt(chain(activation, userEntry, earlier, toolCall), owner)).toBeNull();
});

test("recovers the final native answer and an actual native abort", () => {
  for (const stopReason of ["length", "aborted"] as const) {
    const final = { ...assistantEntry.message, stopReason, content: [{ type: "text", text: "Final output" }] };
    expect(settledLaneReceipt(chain(activation, userEntry, { ...assistantEntry, message: final }), owner))
      .toMatchObject({ frame: { id: requestId, status: stopReason === "aborted" ? "aborted" : "completed",
        agentInvoked: true, sessionSettled: true }, assistant: final });
  }
});
