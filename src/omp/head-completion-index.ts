import { readFile } from "node:fs/promises";
import { parseSessionEntries } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { indexServiceCompletions } from "./host-protocol";

/** Read once and preserve the stock parser's recovery and completion identity rules. */
export async function readCompletionProof(file: string) {
  const bytes = await readFile(file);
  return indexServiceCompletions(parseSessionEntries(bytes.toString("utf8")));
}
