import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { nativeRequestEnvelope } from "./native-request-envelope";

const provider = "model-selection-native";
export const modelFixtureModels = {
  head: { provider, id: "head" },
  lane: { provider, id: "lane" },
  changedLane: { provider, id: "changed-lane" },
} as const;

export default function modelSelectionFixture(pi: ExtensionAPI): void {
  const home = process.env.HOME;
  if (!home) throw new Error("Native fixture HOME is unavailable");
  const models = Object.values(modelFixtureModels);
  const mocks = new Map(models.map(identity => [identity.id, createMockModel({
    ...identity,
    handler: async (context, options) => {
      const user = context.messages.findLast(message => message.role === "user");
      const text = user?.role === "user" ? typeof user.content === "string" ? user.content
        : user.content.filter(part => part.type === "text").map(part => part.text).join("\n") : "";
      const requestId = nativeRequestEnvelope(text)?.requestId;
      const voice = context.systemPrompt?.filter(part => part.includes("<superagent-reply-voice>")) ?? [];
      appendFileSync(join(home, "model-voices.jsonl"), JSON.stringify({
        requestId: requestId ?? null, model: identity.id, voice,
      }) + "\n", { mode: 0o600 });
      if (["102", "105"].includes(requestId ?? "") && text.includes(`sourceId: ${requestId}\n`)) return { content: [] };
      if (requestId === "106") {
        writeFileSync(join(home, "runtime-held"), String(process.pid), { mode: 0o600 });
        while (!existsSync(join(home, "runtime-release"))) await wait(5, undefined, { signal: options?.signal });
        return { content: ["Recovered while the controller was detached"] };
      }
      return { content: ["Socket host smoke response"] };
    },
  })]));
  pi.registerProvider(provider, {
    baseUrl: `mock://${provider}`, api: provider, apiKey: "local-test-only",
    streamSimple: (model, context, options) => {
      const mock = mocks.get(model.id as typeof models[number]["id"]);
      if (!mock) throw new Error(`Unexpected local model: ${model.id}`);
      return mock.stream(model, context, options);
    },
    models: models.map(model => ({ id: model.id, name: model.id, kind: "chat", reasoning: false, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32_768, maxTokens: 4096 })),
  });
}
