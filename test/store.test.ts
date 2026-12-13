import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Inbound, Route } from "../src/contracts";
import { Store } from "../src/storage/store";

const stores: Store[] = [];
const directories: string[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});
function open(path: string): Store {
  const store = new Store(path);
  stores.push(store);
  return store;
}
function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "omp-superagent-store-"));
  directories.push(directory);
  const path = join(directory, "coordination.sqlite");
  return { store: open(path), path };
}
const route: Route = {
  platform: "discord", accountId: "account", authorityId: "owner",
  guildId: "guild", channelId: "channel", threadId: "thread",
};
const inbound = (id: string): Inbound => ({
  id, route, messageId: "message-" + id, text: "request " + id, receivedAt: 100, attachments: [],
});

test("original admission, authority and ordering survive duplicate intake and reopen", async () => {
  const { store, path } = fixture();
  const input = { ...inbound("one"), reply: { messageId: "prior", authorId: "owner", text: "Original context" } };
  const accepted = await Promise.all([0, 1].map(() => Promise.resolve().then(() => store.receive(input, null))));
  expect(accepted.filter(Boolean)).toHaveLength(1);
  expect(store.receive(inbound("two"), "main")).toBe(true);
  expect(() => store.receive({ ...input, text: "Changed task" }, null)).toThrow("identity conflict");
  expect(() => store.receive({ ...input, route: { ...route, authorityId: "another" } }, null)).toThrow("identity conflict");
  store.close();
  const reopened = open(path);
  expect(reopened.receive(input, "main")).toBe(false);
  expect(reopened.inputs().map(input => input.id)).toEqual(["one", "two"]);
  expect(reopened.input("one")).toMatchObject({ target: null, route, text: input.text, reply: input.reply });
});

test("settlement and one source-bound answer commit atomically and remain durable", () => {
  const { store, path } = fixture();
  const input = inbound("request");
  store.receive(input, "main", { "user-source:request": "true" });
  store.submit(input.id, "native-request", 0);
  store.queueOutput({ id: "occupied", sourceId: "another", route, text: "Another output" });
  expect(() => store.settle(input.id, "done", { id: "occupied", text: "Answer" })).toThrow("identity conflict");
  expect(store.input(input.id)?.state).toBe("submitted");
  expect(store.settle(input.id, "done", { id: "request:answer", text: "Answer" })).toBe(true);
  expect(store.settle(input.id, "done", { id: "extra", text: "Duplicate" })).toBe(false);
  store.close();
  const reopened = open(path);
  expect(reopened.input(input.id)).toMatchObject({ state: "done", requestId: "native-request" });
  expect(reopened.outputs().filter(output => output.sourceId === input.id)).toHaveLength(1);
  expect(reopened.output("request:answer")).toMatchObject({
    state: "pending", sourceId: input.id, route, text: "Answer", replyTo: { route, messageId: input.messageId },
  });
  expect(reopened.queueOutput({ id: "request:answer", sourceId: input.id, route, text: "Answer" })).toBe(false);
  expect(() => reopened.queueOutput({ id: "request:answer", sourceId: input.id, route, text: "Replacement" })).toThrow();
});

test("delivery recovery preserves sent receipts and quarantines ambiguity without replay", () => {
  const { store, path } = fixture();
  store.receive(inbound("running"), "main");
  store.submit("running", "native-running", 0);
  for (const id of ["pending", "sent", "inflight", "uncertain"])
    store.queueOutput({ id, sourceId: "running", route, text: id });
  for (const id of ["sent", "inflight", "uncertain"]) expect(store.claimOutput(id)).toBe(true);
  store.finishOutput("sent", "sent", "confirmed-remote-id");
  store.finishOutput("uncertain", "uncertain", undefined, "Connection lost after write");
  store.close();
  const reopened = open(path);
  reopened.recoverDeliveries();
  reopened.recoverDeliveries();
  expect(reopened.input("running")).toMatchObject({ state: "submitted", requestId: "native-running", generation: 0 });
  expect(reopened.output("sent")).toMatchObject({ state: "sent", remoteId: "confirmed-remote-id" });
  expect(reopened.output("inflight")?.state).toBe("uncertain");
  expect(reopened.output("uncertain")?.state).toBe("uncertain");
  expect(reopened.outputs().map(output => output.id)).toEqual(["pending"]);
  for (const id of ["sent", "inflight", "uncertain"]) expect(reopened.claimOutput(id)).toBe(false);
  expect(reopened.claimOutput("pending")).toBe(true);
});

test("one writer owns the ledger and cancellation cannot become a late answer", () => {
  const { store, path } = fixture();
  expect(() => new Store(path)).toThrow();
  store.receive(inbound("cancelled"), "main");
  expect(store.settle("cancelled", "cancelled")).toBe(true);
  store.close();
  const reopened = open(path);
  expect(reopened.settle("cancelled", "done", { id: "late-answer", text: "Too late" })).toBe(false);
  expect(reopened.input("cancelled")?.state).toBe("cancelled");
  expect(reopened.output("late-answer")).toBeNull();
});
