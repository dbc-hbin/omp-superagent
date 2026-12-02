import { expect, test } from "bun:test";
import type { ToolResultMessage } from "@oh-my-pi/pi-ai";
import { nativeToolResultJson } from "./fixtures/native-tool-transport";

const output = (text: string, toolName: string, details?: unknown): ToolResultMessage =>
  ({ role: "toolResult", toolCallId: "fixture", toolName, content: [{ type: "text", text }],
    isError: false, timestamp: 0, details });

test("native JSON survives the stock mounted Bash wall-time footer", () => {
  const payload = { workState: "completed", text: "Wall time: 1.39 seconds" };
  const json = JSON.stringify(payload, null, 2);
  const details = { wallTimeNoticeEmitted: true, wallTimeMs: 1_394.959004 };
  for (const notice of ["\n\n\nWall time: 1.39 seconds", "\n\n\n[took 1.39s]"]) {
    expect(nativeToolResultJson(output(json + notice, "bash", details))).toEqual(payload);
    expect(() => nativeToolResultJson(output(json + notice, "bash"))).toThrow(SyntaxError);
    expect(() => nativeToolResultJson(output(json + notice, "bash", { ...details, wallTimeMs: 1_405 }))).toThrow(SyntaxError);
    expect(() => nativeToolResultJson(output(json + notice, "write", details))).toThrow(SyntaxError);
    expect(() => nativeToolResultJson(output("{\n" + notice, "bash", details))).toThrow(SyntaxError);
    expect(() => nativeToolResultJson(output(json + notice + "\nunexpected text", "bash", details))).toThrow(SyntaxError);
  }
  expect(nativeToolResultJson(output(json, "bash", { wallTimeMs: 75 }))).toEqual(payload);
  expect(nativeToolResultJson(output("null", "write"))).toBeNull();
  expect(nativeToolResultJson(output("[]", "pr_watch_list"))).toEqual([]);
});
