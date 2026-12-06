import { test } from "bun:test";
import { strict as assert } from "node:assert";
import type { Inbound, OutputRecord, Route } from "../src/contracts";
import { DeliveryError } from "../src/messaging/delivery";
import { HEAD, REPLACEMENT, record, withGateway } from "./fixtures/native-gateway-contract";

const nativeTest = process.env.OMP_SUPERAGENT_NATIVE_TEST === "1" ? test : test.skip;

const route: Route = {
  platform: "slack", accountId: "B1", authorityId: "T1", guildId: null, channelId: "D1", threadId: null, topicId: "original",
};
const otherTopic: Route = { ...route, topicId: "other" };
const success = { http: 200, ok: true } as const;
const rejected = (error: string) => ({ http: 400, ok: false, certainty: "rejected", error });
const admitted = { admitted: true };
const conflict = { admitted: false, conflict: true };

function status(pendingEvents: number, head: "ready" | "waiting" | "detached", { admissionReady = true, unresolvedEvents = 0 } = {}) {
  return { gateway: { ready: true, stopping: false, pendingEvents, admissionReady, unresolvedEvents },
    head: { connected: head !== "detached", ready: head === "ready" } };
}

function message(messageId: string, text: string): Inbound {
  return {
    id: `slack:B1:D1:${messageId}`, messageId, route, text,
    receivedAt: 100, attachments: [],
  };
}

function checkBarrier(frame: Record<string, unknown>, sequence: number) {
  const id = record(frame.event).barrier;
  assert.ok(typeof id === "string", "expected a reconciliation barrier ID");
  assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.deepEqual(frame, { sequence, event: { kind: "reconnect", barrier: id } });
}

nativeTest("Gateway admits only after readiness and replays unreceipted messages in order", () => withGateway(async fixture => {
  const process = await fixture.start(1);
  const firstInput = message("1750000000.000001", "original");
  const offline = message("1750000000.000002", "while detached");
  const last = message("1750000000.000003", "following message");
  assert.deepEqual(await process.call("/attach", { client: REPLACEMENT, body: { pid: 1 } }), rejected("Fixture head identity rejected"));
  assert.deepEqual(await process.call("/attach", { client: REPLACEMENT, body: { pid: 1 }, unauthenticated: true }), rejected("Gateway head authorization required"));
  const first = await process.attach(HEAD, true);
  assert.deepEqual(await process.call("/attach", { client: REPLACEMENT, body: { pid: globalThis.process.pid } }), rejected("A head client is already attached"));
  assert.deepEqual(await process.call("/ready", { client: HEAD, body: {} }), success);
  const reconciliation = await first.next();
  checkBarrier(reconciliation, 1);
  const admitFirst = await process.beginAdmission({ kind: "message", input: firstInput });
  assert.deepEqual(await process.status(), status(1, "waiting", { admissionReady: false }));
  assert.deepEqual(await process.call("/route", { client: HEAD, body: { route } }), rejected("Authenticated messenger route is not ready"));
  assert.deepEqual(await first.receipt(0), rejected("Gateway receipt is not the outstanding event"));
  assert.deepEqual(await first.receipt(reconciliation.sequence, "unknown"), rejected("Invalid Gateway admission receipt"));
  assert.deepEqual(await first.receipt(reconciliation.sequence), success);
  assert.deepEqual(await admitFirst(), admitted);
  const delivered = await first.next();
  assert.deepEqual(delivered, { sequence: 2, event: { kind: "message", input: firstInput } });
  assert.deepEqual(await process.call("/route", { client: HEAD, body: { route } }), rejected("Gateway intake is still pending"));
  assert.deepEqual(await first.receipt(delivered.sequence), success);
  assert.deepEqual(await process.call("/route", { client: HEAD, body: { route } }), success);
  assert.deepEqual(await process.call("/route", { client: HEAD, body: { route: { ...route, accountId: "B2" } } }), rejected("Fixture route identity rejected"));
  assert.deepEqual(await process.call("/detach", { client: HEAD, body: {} }), success);
  await first.end();

  assert.deepEqual(await process.admit({ kind: "message", input: offline }), admitted);
  assert.deepEqual(await process.admit({ kind: "message", input: { ...offline, receivedAt: 200 } }), admitted);
  assert.deepEqual(await process.admit({ kind: "message", input: { ...offline, route: otherTopic } }), conflict);
  assert.deepEqual(await process.admit({ kind: "message", input: last }), admitted);
  assert.deepEqual(await process.status(), status(2, "detached"));
  const unreceipted = await process.attach();
  assert.deepEqual(await process.call("/ready", { client: HEAD, body: {} }), success);
  const firstDelivery = await unreceipted.next();
  assert.deepEqual(firstDelivery, { sequence: 3, event: { kind: "message", input: offline } });
  assert.deepEqual(await process.call("/detach", { client: HEAD, body: {} }), success);
  await unreceipted.end();

  const replacement = await process.attach(REPLACEMENT);
  assert.deepEqual(await process.call("/ready", { client: REPLACEMENT, body: {} }), success);
  const replay = await replacement.next();
  assert.deepEqual(replay, firstDelivery);
  assert.deepEqual(await unreceipted.receipt(replay.sequence), rejected("Gateway client is detached"));
  assert.deepEqual(await replacement.receipt(replay.sequence), success);
  const following = await replacement.next();
  assert.deepEqual(following, { sequence: 4, event: { kind: "message", input: last } });
  assert.deepEqual(await replacement.receipt(following.sequence, "rejected"), success);
  assert.deepEqual(await process.admit({ kind: "message", input: offline }), admitted);
  assert.deepEqual(await process.status(), status(0, "ready"));
  assert.deepEqual(await process.call("/detach", { client: REPLACEMENT, body: {} }), success);
  await replacement.end();
  await process.close();
  const activity = (await fixture.journal("activity")).sort((a, b) => String(a.messageId).localeCompare(String(b.messageId)));
  assert.deepEqual(activity, [firstInput, offline, last].map(({ messageId }) => ({ messageId, route, activity: "received" })));
}), 30_000);

nativeTest("Gateway reconciles an unresolved approval after restart without reopening a closed answer", () => withGateway(async fixture => {
  const original = await fixture.start(1);
  const first = await original.attach();
  assert.deepEqual(await original.call("/ready", { client: HEAD, body: {} }), success);
  const answer = { kind: "answer", approvalId: "native-approval:1", response: { confirmed: true }, route };
  assert.deepEqual(await original.admit(answer), admitted);
  const firstDelivery = await first.next();
  assert.deepEqual(firstDelivery, { sequence: 1, event: answer });
  assert.deepEqual(await first.receipt(firstDelivery.sequence, "unresolved"), success);
  await first.end();
  assert.deepEqual(await original.status(), status(1, "detached", { unresolvedEvents: 1 }));
  const ordinary = message("1750000000.000004", "keep ordering");
  const stop = message("1750000000.000005", "/stop head");
  assert.deepEqual(await original.admit({ kind: "message", input: ordinary }), admitted);
  assert.deepEqual(await original.admit({ kind: "message", input: stop }), admitted);
  await original.close();

  // Same durable queue, new server, no live adapter approval cache. A closed
  // answer must not be revived by redelivery or a response for a different route.
  const restarted = await fixture.start(2);
  assert.deepEqual(await restarted.hasAnswer(answer.approvalId, route), { pending: true });
  assert.deepEqual(await restarted.hasAnswer(answer.approvalId, otherTopic), { pending: false });
  const replacement = await restarted.attach(REPLACEMENT, true);
  assert.deepEqual(await restarted.call("/ready", { client: REPLACEMENT, body: {} }), success);
  const reconciliation = await replacement.next();
  checkBarrier(reconciliation, 4);
  assert.deepEqual(await restarted.status(), status(4, "waiting", { admissionReady: false, unresolvedEvents: 1 }));
  assert.deepEqual(await replacement.receipt(reconciliation.sequence), success);
  const priority = await replacement.next();
  assert.deepEqual(priority, { sequence: 3, event: { kind: "message", input: stop } });
  assert.deepEqual(await restarted.status(), status(3, "waiting", { unresolvedEvents: 1 }));
  assert.deepEqual(await replacement.receipt(priority.sequence), success);
  const attempted = await replacement.next();
  assert.deepEqual(attempted, { ...firstDelivery, reconciliation: true });
  assert.deepEqual(await replacement.receipt(attempted.sequence), success);
  const following = await replacement.next();
  assert.deepEqual(following, { sequence: 2, event: { kind: "message", input: ordinary } });
  assert.deepEqual(await replacement.receipt(following.sequence), success);
  assert.deepEqual(await restarted.hasAnswer(answer.approvalId, route), { pending: false });
  assert.deepEqual(await restarted.admit(answer), admitted);
  assert.deepEqual(await restarted.admit({ ...answer, response: { confirmed: false } }), conflict);
  assert.deepEqual(await restarted.status(), status(0, "ready"));
  assert.deepEqual(await restarted.call("/detach", { client: REPLACEMENT, body: {} }), success);
  await replacement.end();
  await restarted.close();
}), 30_000);

function output(id: string, text: string): OutputRecord {
  return { id, sourceId: "original-source", route, text, state: "sending", remoteId: null, error: null };
}
const send = (id: string, value: OutputRecord) => ({ id, operation: "send", args: [value] });

nativeTest("Gateway never repeats a completed or interrupted remote effect after restart", () => withGateway(async fixture => {
  const done = send("d8e21f03-fcb5-47ba-8b87-bcbaf08bd3de", output("first", "completed before shutdown"));
  const lost = send("e8e21f03-fcb5-47ba-8b87-bcbaf08bd3de", output("lost", "remote mutation with no receipt"));
  const newEffect = send("f8e21f03-fcb5-47ba-8b87-bcbaf08bd3de", output("third", "unrelated effect after restart"));
  const process = await fixture.start(1);
  await process.attach();
  assert.deepEqual(await process.call("/ready", { client: HEAD, body: {} }), success);
  const completed = { ...success, value: "remote:first" };
  const uncertain = { http: 200, ok: false, certainty: "uncertain", error: "Gateway effect outcome uncertain" };
  assert.deepEqual(await process.call("/effect", { client: HEAD, body: done }), completed);
  assert.deepEqual(await process.call("/effect", { client: HEAD, body: done }), completed);
  assert.deepEqual(await process.call("/effect", {
    client: HEAD, body: send(done.id, { ...output("first", "changed argument") }),
  }), { http: 400, ok: false, certainty: "uncertain", error: "Gateway operation failed" });
  const request = assert.rejects(process.call("/effect", { client: HEAD, body: lost }), error =>
    error instanceof DeliveryError && error.certainty === "uncertain" &&
    error.cause instanceof Error && "code" in error.cause && error.cause.code === "ECONNRESET",
  "the unfinished effect must lose its transport, not return an application error");
  assert.deepEqual(await process.announcement("outside effect recorded"), { remoteCommitted: "remote:lost" });
  assert.deepEqual(await process.call("/effect", { client: HEAD, body: lost }), uncertain);
  await process.crash();
  await request;
  const restarted = await fixture.start(2);
  const head = await restarted.attach(REPLACEMENT);
  assert.deepEqual(await restarted.call("/ready", { client: REPLACEMENT, body: {} }), success);
  assert.deepEqual(await restarted.call("/effect", { client: REPLACEMENT, body: lost }), uncertain);
  assert.deepEqual(await restarted.call("/effect", { client: REPLACEMENT, body: done }), completed);
  assert.deepEqual(await restarted.call("/effect", { client: REPLACEMENT, body: newEffect }), { ...success, value: "remote:third" });
  assert.deepEqual(await restarted.call("/detach", { client: REPLACEMENT, body: {} }), success);
  await head.end();
  await restarted.close();
  assert.deepEqual(await fixture.journal("remote"), [done, lost, newEffect].map(effect => {
    const [{ id, route, sourceId, text }] = effect.args;
    return { remoteId: `remote:${id}`, route, sourceId, text };
  }));
}), 30_000);
