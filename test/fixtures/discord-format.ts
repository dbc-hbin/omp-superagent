import { nativeExample, nativeExampleRequest } from "./native-example";

const executable = await nativeExample("discord-format");

export interface DiscordEmbed {
  title?: string;
  description?: string;
  color?: number;
  fields?: Array<{ name: string; value: string; inline: boolean }>;
  image?: { url: string };
}

export function renderDiscordMarkdown(text: string, maxBytes: number): string {
  return nativeExampleRequest(executable, { operation: "markdown", text, budget: Number.isFinite(maxBytes) ? maxBytes : undefined });
}

export function extractDiscordCards(text: string): { text: string; embeds: DiscordEmbed[] } {
  return nativeExampleRequest(executable, { operation: "cards", text });
}
