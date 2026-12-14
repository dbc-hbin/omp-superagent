import { appendFile } from "node:fs/promises";
import { Readable, Writable } from "node:stream";
import {
  agent, methods, ndJsonStream, PROTOCOL_VERSION, RequestError,
  type ContentBlock, type PromptResponse, type SessionConfigOption,
} from "@agentclientprotocol/sdk";

const [logPath, recovery = "resume"] = process.argv.slice(2);
const sessionId = "native-agy-fixture";
const configOptions: SessionConfigOption[] = [{
  id: "model", name: "Model", category: "model", type: "select", currentValue: "agy-a",
  options: [{ group: "fixture", name: "Fixture models",
    options: [{ value: "agy-a", name: "A" }, { value: "agy-b", name: "B" }] }],
}, {
  id: "thought_level", name: "Thinking", category: "thought_level", type: "select", currentValue: "low",
  options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }],
}];
const log = (method: string, params: unknown) => appendFile(logPath, JSON.stringify({ method, params }) + "\n");
let original: ReturnType<typeof Promise.withResolvers<PromptResponse>> | undefined;
let connection: ReturnType<ReturnType<typeof agent>["connect"]>;
const options = () => ({ configOptions });
const app = agent()
  .onRequest(methods.agent.initialize, async ({ params }) => {
    await log("initialize", params);
    return { protocolVersion: PROTOCOL_VERSION, agentInfo: { name: "Antigravity ACP Server", version: "fixture" },
      agentCapabilities: { loadSession: true, mcpCapabilities: { http: true },
        sessionCapabilities: { ...(recovery === "resume" ? { resume: {} } : {}), close: {} } } };
  })
  .onRequest(methods.agent.session.new, async ({ params, client }) => {
    await log("new", params);
    await client.notify(methods.client.session.update, { sessionId, update: {
      sessionUpdate: "available_commands_update", availableCommands: [{ name: "super-plan", description: "Fixture plan skill" }],
    } });
    return { sessionId, ...options() };
  })
  .onRequest(methods.agent.session.resume, async ({ params, client }) => {
    await log("resume", params);
    if (params.sessionId !== sessionId) throw RequestError.sessionNotFound(params.sessionId);
    await client.notify(methods.client.session.update, { sessionId, update: {
      sessionUpdate: "available_commands_update", availableCommands: [{ name: "super-run", description: "Fixture resumed skill" }],
    } });
    return options();
  })
  .onRequest(methods.agent.session.load, async ({ params, client }) => {
    await log("load", params);
    if (params.sessionId !== sessionId) throw RequestError.sessionNotFound(params.sessionId);
    await client.notify(methods.client.session.update, { sessionId, update: {
      sessionUpdate: "available_commands_update", availableCommands: [{ name: "super-run", description: "Fixture resumed skill" }],
    } });
    await client.notify(methods.client.session.update, { sessionId, update: {
      sessionUpdate: "agent_message_chunk", content: { type: "text", text: "OLD REPLAY MUST NOT BE DELIVERED" },
    } });
    await client.notify(methods.client.session.update, { sessionId, update: {
      sessionUpdate: "tool_call", toolCallId: "old-tool", title: "Historical tool", status: "completed",
    } });
    return options();
  })
  .onRequest(methods.agent.session.setConfigOption, async ({ params }) => {
    await log("config", params);
    if (recovery === "config-disconnect") {
      setTimeout(() => process.exit(17), 0);
      return await new Promise<{ configOptions: SessionConfigOption[] }>(() => {});
    }
    const index = configOptions.findIndex(option => option.id === params.configId);
    if (index < 0 || typeof params.value !== "string") throw RequestError.invalidParams();
    configOptions[index] = { ...configOptions[index], currentValue: params.value } as SessionConfigOption;
    return options();
  })
  .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
    await log("prompt", params);
    if (params.sessionId !== sessionId) throw RequestError.sessionNotFound(params.sessionId);
    const text = params.prompt.filter((part): part is Extract<ContentBlock, { type: "text" }> => part.type === "text")
      .map(part => part.text).join("");
    const update = (text: string, messageId?: string) => client.notify(methods.client.session.update, { sessionId, update: {
      sessionUpdate: "agent_message_chunk", content: { type: "text", text }, ...(messageId ? { messageId } : {}),
    } });
    if (text === "disconnect") {
      await update("A partial answer.");
      setTimeout(() => process.exit(17), 0);
      return await new Promise<PromptResponse>(() => {});
    }
    if (text === "blocked") {
      const response = await client.request(methods.client.session.requestPermission, {
        sessionId, toolCall: { toolCallId: "permission-tool", title: "Write requested file", status: "pending" },
        options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" },
          { optionId: "deny", name: "Deny", kind: "reject_once" }],
      });
      await log("permission-result", response);
      await update(response.outcome.outcome === "selected" ? "Permission settled." : "Cancelled.");
      return { stopReason: response.outcome.outcome === "selected" ? "end_turn" : "cancelled" };
    }
    if (text === "begin") {
      original = Promise.withResolvers<PromptResponse>();
      await client.notify(methods.client.session.update, { sessionId, update: {
        sessionUpdate: "available_commands_update", availableCommands: [],
      } });
      await client.notify(methods.client.session.update, { sessionId, update: {
        sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "PRIVATE REASONING MUST NOT ESCAPE" },
      } });
      await update("Starting ", "before-tool");
      await update("investigation.", "before-tool");
      configOptions[0]!.currentValue = "agy-a";
      await client.notify(methods.client.session.update, { sessionId, update: {
        sessionUpdate: "config_option_update", configOptions,
      } });
      await client.notify(methods.client.session.update, { sessionId, update: {
        sessionUpdate: "tool_call", toolCallId: "read-tool", title: "Read workspace", status: "in_progress",
      } });
      return await original.promise;
    }
    if (text === "follow" && original) {
      await update("Finished both requests.", "final");
      await client.notify(methods.client.session.update, { sessionId, update: {
        sessionUpdate: "tool_call_update", toolCallId: "read-tool", status: "completed",
      } });
      configOptions[1]!.currentValue = "low";
      await client.notify(methods.client.session.update, { sessionId, update: {
        sessionUpdate: "config_option_update", configOptions,
      } });
      original.resolve({ stopReason: "end_turn" });
      original = undefined;
      return { stopReason: "end_turn" };
    }
    await update("A fresh answer.", "fresh");
    return { stopReason: "end_turn" };
  })
  .onNotification(methods.agent.session.cancel, async ({ params }) => {
    await log("cancel", params);
    original?.resolve({ stopReason: "cancelled" });
    original = undefined;
  })
  .onRequest(methods.agent.session.close, async ({ params }) => { await log("close", params); return {}; });
connection = app.connect(ndJsonStream(Writable.toWeb(process.stdout) as WritableStream<Uint8Array>,
  Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>));
await connection.closed;
