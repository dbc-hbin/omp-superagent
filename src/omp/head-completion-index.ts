import { constants } from "node:buffer";
import { readFile } from "node:fs/promises";
import { parseSessionEntries } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { completionProof, indexServiceCompletions } from "./host-protocol";
import { optionalHeadQuery } from "./head-core";

const core = optionalHeadQuery({ omp_head_completion_index_v1: { args: ["ptr", "u32", "ptr", "u32"], returns: "i32" } });

export function nativeCompletionProof(input: Buffer) {
  if (input.length > constants.MAX_STRING_LENGTH) return undefined;
  const query = core()?.omp_head_completion_index_v1;
  if (!query) return undefined;
  let output = Buffer.allocUnsafe(1024);
  const size = query(input.length ? input : null, input.length, output, output.length);
  if (size <= 0) return undefined;
  if (size > output.length) {
    output = Buffer.allocUnsafe(size);
    if (query(input, input.length, output, size) !== size) return undefined;
  }
  const [generations, exited, failed]: [string[], string[], string[]] = JSON.parse(output.toString("utf8", 0, size));
  return completionProof(new Set(generations), { exited: new Set(exited), failed: new Set(failed) });
}

/** Never retry the file read: both readers observe the same bytes (or the original filesystem error). */
export async function readCompletionProof(file: string) {
  const bytes = await readFile(file);
  return nativeCompletionProof(bytes) ?? indexServiceCompletions(parseSessionEntries(bytes.toString("utf8")));
}
