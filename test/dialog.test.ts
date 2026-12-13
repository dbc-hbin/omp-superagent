import { describe, expect, test } from "bun:test";
import { parseDialog } from "../src/messaging/dialog";

describe("shared native dialog normalization", () => {
  test("preserves exact native values, marker bounds, details, and initial focus", () => {
    expect(parseDialog({ method: "select", title: "Choose", options: [" A ", "Beta", "Done selecting"], selectionMarker: "checkbox", markableCount: 2, checkedIndices: [1], initialIndex: 2, optionDetails: [{ description: "first" }, {}, { description: "action" }] })).toEqual({
      method: "select", title: "Choose", options: [" A ", "Beta", "Done selecting"], marker: "checkbox", markableCount: 2, checked: [1], initialIndex: 2, details: ["first", undefined, "action"],
    });
    expect(parseDialog({ method: "select", title: "Radio", options: ["first", "second"], selectionMarker: "radio" })).toMatchObject({ marker: "radio", markableCount: 2, checked: [] });
    expect(parseDialog({ method: "select", title: "Plain", options: ["one"] })).toMatchObject({ marker: undefined, markableCount: 0, checked: [], details: [undefined] });
  });

  test("normalizes all native methods without imposing Discord capacities", () => {
    expect(parseDialog({ method: "confirm", title: "Confirm", message: "exact\nmessage" })).toEqual({ method: "confirm", title: "Confirm", message: "exact\nmessage" });
    for (const method of ["input", "editor"] as const) expect(parseDialog({ method, title: "T".repeat(46), placeholder: "P".repeat(101), prefill: "x".repeat(4001) })).toEqual({ method, title: "T".repeat(46), placeholder: "P".repeat(101), prefill: "x".repeat(4001) });
    const labels = Array.from({ length: 26 }, (_, index) => `${index}:${"L".repeat(101)}`);
    expect(parseDialog({ method: "select", title: "Many", options: labels })).toMatchObject({ options: labels });
    const questions = [{ id: "q", question: "Question?", header: "Header", multi: true, recommended: 25, options: labels.map(label => ({ label, description: "D".repeat(101), preview: "full preview" })) }];
    expect(parseDialog({ method: "ask", questions })).toEqual({ method: "ask", questions });
    expect(parseDialog({ method: "ask", questions: [{ id: "free", question: "Anything?", options: [] }] })).toMatchObject({ questions: [{ id: "free", options: [] }] });
  });

  test("rejects malformed native state rather than silently changing it", () => {
    const select = { method: "select", title: "Pick", options: ["one", "two"], selectionMarker: "checkbox", markableCount: 1 };
    for (const patch of [
      { selectionMarker: "custom" }, { markableCount: 3 }, { markableCount: -1 }, { markableCount: 0.5 },
      { checkedIndices: [1] }, { checkedIndices: [0, 0] }, { checkedIndices: ["0"] }, { initialIndex: 2 },
      { initialIndex: 0.5 }, { options: ["same", "same"] }, { optionDetails: {} }, { optionDetails: [{ description: 2 }] },
    ]) expect(() => parseDialog({ ...select, ...patch })).toThrow();
    for (const request of [
      { method: "confirm", title: "Missing message" }, { method: "input", title: "Secret", secret: true },
      { method: "input", title: "Input", placeholder: 2 }, { method: "editor", title: "Editor", prefill: {} },
      { method: "ask", questions: [] }, { method: "ask", questions: [{ id: "q", question: "?", options: [], recommended: 0 }] },
      { method: "ask", questions: [{ id: "q", question: "?", options: [{ label: "A" }, { label: "A" }] }] },
      { method: "ask", questions: [{ id: "q", question: "?", options: [] }, { id: "q", question: "?", options: [] }] },
      { method: "unsupported", title: "Unsupported" },
    ]) expect(() => parseDialog(request)).toThrow();
  });
});
