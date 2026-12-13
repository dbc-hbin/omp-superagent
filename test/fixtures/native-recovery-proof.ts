import assert from "node:assert/strict";
import { Database } from "bun:sqlite";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { parseSessionEntries } from "@oh-my-pi/pi-coding-agent";
import { hostPaths, type Config } from "../../src/config/config";
import type { Inbound, Messenger, OutputRecord, Route } from "../../src/contracts";
import type { GatewayService } from "../oracles/bun-gateway/gateway";
import { HostConnection } from "../../src/omp/host";
import { requestIds } from "./native-request-envelope";

interface Event {
  kind: string;
  pid: number;
  inputId?: string;
}

export async function runNativeRecoveryProof(options: {
  root: string; config: Config; db: Database; gateway: GatewayService;
  messenger: Messenger & { sent: OutputRecord[]; deliver(input: Inbound): Promise<void> };
  connections: Set<HostConnection>; owned: Map<number, { socketPath: string; sessionFile: string }>;
  until(predicate: () => boolean | Promise<boolean>, label: string): Promise<void>;
}): Promise<void> {
  const { root, config, db, gateway, messenger, connections, owned, until } = options;
  const main = hostPaths(config, "main");
  const head = await HostConnection.connect(main.socketPath);
  connections.add(head);
  const original = await head.client.getState();
  assert(original.hostPid);
  owned.set(original.hostPid, main);
  assert.equal(original.settingsScope, "session");
  assert.equal(original.model?.provider, "gateway-native");
  assert.equal(original.goal, null);
  const route: Route = { platform: "discord", accountId: "2", authorityId: "1", guildId: "3", channelId: "4", threadId: "80" };
  const input = (id: string, text: string): Inbound => ({
    id, messageId: id, route, text, receivedAt: Date.now(), attachments: [],
  });
  const headInput = (id: string) => input(id, `/head Native recovery request ${id}`);
  const state = (id: string) => (db.query("SELECT state FROM inputs WHERE id=?").get(id) as { state: string } | null)?.state;
  const events = async (): Promise<Event[]> => {
    const text = await fs.readFile(path.join(root, "recovery-events.jsonl"), "utf8").catch(error => {
      if (error.code === "ENOENT") return "";
      throw error;
    });
    return text.slice(0, text.lastIndexOf("\n") + 1).split("\n").filter(Boolean).map(line => JSON.parse(line));
  };
  const entries = async () => parseSessionEntries(await fs.readFile(main.sessionFile, "utf8"));
  const modelCalls = async (id: string) => (await events()).filter(event => event.kind === "ordinary-model" && event.inputId === id);
  const waitSettled = (label: string) => until(async () => {
    const actual = await head.client.getState();
    return actual.isSettled && !actual.isStreaming && !actual.hasOwnedRunningWork && !actual.hasPendingAsyncWork;
  }, label);
  const status = async (id: string) => {
    await messenger.deliver(input(id, "/status"));
    await until(() => state(id) === "done" && messenger.sent.some(output => output.sourceId === id), `status control ${id}`);
  };

  await messenger.deliver(headInput("801"));
  await until(async () => (await events()).some(event => event.kind === "original-awaiting-terminal" && event.inputId === "801"),
    "original native request completes its real tool before the final answer");
  assert.equal(state("801"), "submitted");
  await messenger.deliver(headInput("802"));
  await until(() => state("802") === "pending", "later ordinary input is durably held while the original native turn runs");
  assert.equal(await fs.readFile(path.join(root, "original-effect-801"), "utf8"), "Original native effect 801\n");
  const during = await head.client.getState();
  assert.equal(during.hostPid, original.hostPid);
  assert.equal(during.sessionId, original.sessionId);
  assert.deepEqual(during.model, original.model);
  await fs.writeFile(path.join(root, "release-original-801"), "verified queued hold", { mode: 0o600 });
  await until(() => state("801") === "done" && state("802") === "done"
    && messenger.sent.some(output => output.id === "801:answer" && output.text === "HEAD:801")
    && messenger.sent.some(output => output.text === "HEAD:802"),
  "native SDK outcome restores the original answer and releases later work");
  await waitSettled("original and queued native replies settle");
  assert.equal((await modelCalls("801")).length, 2, "Only the original tool and answer model calls run");
  assert.equal((await events()).filter(event => event.kind === "dropped-terminal" && event.inputId === "801").length, 1);
  assert(messenger.sent.every(output => JSON.stringify(output.route) === JSON.stringify(route)));
  const originalOutputs = messenger.sent.filter(output => output.sourceId === "801").map(output => output.id);
  assert.equal(originalOutputs.filter(id => id === "801:answer").length, 1);
  await messenger.deliver(headInput("801"));
  await status("810");
  await waitSettled("duplicate delivery and status leave the original outcome settled");
  assert.equal((await modelCalls("801")).length, 2);
  assert.deepEqual(messenger.sent.filter(output => output.sourceId === "801").map(output => output.id), originalOutputs,
    "Duplicate ingress and lifecycle reads cannot resend the original answer");

  await messenger.deliver(headInput("803"));
  await until(() => state("803") === "uncertain", "lost admission remains uncertain without an original native request");
  await messenger.deliver(headInput("804"));
  await until(() => state("804") === "pending", "missing original native admission fences ordinary work");
  await waitSettled("missing admission does not create speculative native execution");
  await status("811");
  assert.equal(state("803"), "uncertain");
  assert.equal(state("804"), "pending");
  assert.equal((await modelCalls("803")).length, 0);
  assert(messenger.sent.some(output => output.sourceId === "811" && output.text.includes('"803"')));
  assert.equal((await events()).filter(event => event.kind === "unadmitted-prompt").length, 1);
  await messenger.deliver(input("812", "/resolve 803"));
  await until(() => state("803") === "cancelled" && state("804") === "done", "owner discard releases missing admission without replay");

  {
    using effectsDb = new Database(path.join(root, "coordination.sqlite"), { strict: true });
    effectsDb.query("INSERT INTO gateway_effects(id,operation,arguments,state) VALUES (?,?,?,'attempted')").run(
      "recovery-ambiguous-send", "send", JSON.stringify([{ sourceId: "805", text: "PRIVATE_EFFECT_PAYLOAD" }]));
  }
  await messenger.deliver(headInput("805"));
  await until(async () => state("805") === "uncertain"
    && (await events()).some(event => event.kind === "dropped-terminal" && event.inputId === "805"),
  "original native completion survives a lost response with unresolved external effects");
  await waitSettled("original request settles while its external effect remains uncertain");
  await messenger.deliver(headInput("806"));
  await status("813");
  assert.equal(state("805"), "uncertain");
  assert.equal(state("806"), "pending");
  assert.equal((await modelCalls("805")).length, 2);
  assert.equal(await fs.readFile(path.join(root, "original-effect-805"), "utf8"), "Original native effect 805\n");
  assert(!messenger.sent.some(output => output.id === "805:answer" || output.text.includes("PRIVATE_EFFECT_PAYLOAD")));
  const effect = () => db.query("SELECT state,result FROM gateway_effects WHERE id='recovery-ambiguous-send'").get();
  assert.deepEqual(effect(), { state: "attempted", result: null });
  await messenger.deliver(input("814", "/resolve 805"));
  await until(() => state("805") === "cancelled" && state("806") === "done", "owner discard releases unresolved effects without replay");
  await waitSettled("all original requests settle");
  assert.deepEqual(effect(), { state: "attempted", result: null });

  const journal = await entries();
  assert.deepEqual(requestIds(journal), ["801", "802", "804", "805", "806"], "No lost original prompt is replayed");
  assert.equal(journal.filter(entry => entry.type === "message" && entry.message.role === "user").length, 5,
    "Recovery adds no model control turn");
  assert(!journal.some(entry => entry.type === "message" && entry.message.role === "assistant"
    && entry.message.content.some(part => part.type === "toolCall" && part.name === "head_recovery")));
  const effects = journal.flatMap(entry => entry.type === "message" && entry.message.role === "toolResult"
    && entry.message.toolCallId.startsWith("original-effect:") ? [entry.message] : []);
  assert.equal(effects.length, 2);
  assert(effects.every(effect => !effect.isError));
  assert.deepEqual(db.query("SELECT id FROM lanes").all(), [], "Recovery creates no independent lane or supervisor");
  const final = await head.client.getState();
  assert.equal(final.hostPid, original.hostPid);
  assert.equal(final.sessionId, original.sessionId);
  assert.deepEqual(final.model, original.model);
  assert.deepEqual(final.pendingUiRequests, []);
  await gateway.stop();
  const shutdowns = (await entries()).filter(entry => entry.type === "custom" && entry.customType === "omp-superagent-native-test");
  assert.equal(shutdowns.length, 1);
  assert.equal((shutdowns[0] as { data: { networkAttempts: number } }).data.networkAttempts, 0);
}
