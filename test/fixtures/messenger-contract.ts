import type { RESTPostAPIChatInputApplicationCommandsJSONBody } from "discord-api-types/v10";
import { nativeExample, nativeExampleRequest } from "./native-example";

const executable = await nativeExample("messenger-contract");

export const DISCORD_COMMANDS = nativeExampleRequest<readonly RESTPostAPIChatInputApplicationCommandsJSONBody[]>(
  executable, { operation: "discord-catalog" });

export function parseDiscordCommand(name: string, options: unknown): string | null {
  return nativeExampleRequest(executable, { operation: "discord-command", name, options: options ?? null });
}

type SlackCommand =
  | { readonly kind: "accepted"; readonly text: string }
  | { readonly kind: "unregistered" }
  | { readonly kind: "unexpected-argument" };

export function parseSlackCommand(name: string, text: string): SlackCommand {
  return nativeExampleRequest(executable, { operation: "slack-command", name, text });
}

export function slackSections(text: string): Record<string, unknown>[] {
  return nativeExampleRequest(executable, { operation: "slack-sections", text });
}
