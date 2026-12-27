import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "bun:test";
import type { GatewayRestartRecord } from "../src/contracts";
import { waitForFixtureProcessExit } from "./fixtures/host-fixture-processes";
import { until } from "./fixtures/native-rust-gateway";
import { headInput, input, ledger, meta, sendReceipts, verifyDelivery, verifyTranscript, withNativeRustGateway } from "./fixtures/native-rust-gateway-assertions";

const nativeTest = process.env.OMP_SUPERAGENT_NATIVE_TEST === "1" ? test : test.skip;

nativeTest("native Gateway refuses a busy stop and restarts the original session without replay", () =>
  withNativeRustGateway(async fixture => {
    const first = await fixture.start();
    await fixture.deliver(headInput("201"));
    assert.equal(await verifyDelivery(fixture, "201"), "HEAD:201");
    await fixture.deliver(headInput("207"));
    await until(() => existsSync(join(fixture.root, "entered-207")) || undefined, "the held native turn");
    assert.deepEqual(await fixture.snapshot("streaming"), first.head);
    assert.match((await fixture.cli("stop", 1)).stderr, /busy\b/i);
    assert.equal((await fixture.cliStatus())?.gateway.pid, first.gatewayPid);
    await fixture.releaseBusy();
    assert.equal(await verifyDelivery(fixture, "207"), "HEAD:207");

    const restart = input("211", "/restart");
    await fixture.deliver(restart);
    assert.match(await verifyDelivery(fixture, restart.id, "211:restart-ack"), /ACK, not restart completion/);
    await fixture.initialExit();
    await fixture.headExit(first.head);
    await waitForFixtureProcessExit([first.coordinatorPid]);
    const handoff = await until(() => ledger(fixture, db => {
      const saved = meta(db, "gateway:restart");
      if (!saved) return;
      const record: GatewayRestartRecord = JSON.parse(saved);
      assert(!["refused", "failed", "uncertain"].includes(record.state), saved);
      if (record.state === "started") return record;
    }), "restart readiness");
    assert.equal(handoff.inputId, restart.id);
    assert.equal(handoff.sessionId, first.head.sessionId);
    assert.equal(handoff.sessionFile, first.head.sessionFile);
    assert(handoff.successorPid && handoff.replacementPid);
    const successor = await fixture.ready(handoff.successorPid);
    assert.equal(successor.head.pid, handoff.replacementPid);
    assert.notEqual(successor.head.pid, first.head.pid);
    assert.notEqual(successor.coordinatorPid, first.coordinatorPid);
    assert.equal(successor.head.sessionId, first.head.sessionId);
    assert.match(await verifyDelivery(fixture, restart.id, "211:restart-result"), /replacement HEAD is initialized and ready/);
    const detached = await fixture.detached();
    assert.deepEqual(detached.map(child => child.role), ["runner", "successor"]);
    await waitForFixtureProcessExit(detached.filter(child => child.role === "runner").map(child => child.pid));

    await fixture.deliver(restart);
    await fixture.deliver(headInput("212"));
    assert.equal(await verifyDelivery(fixture, "212"), "HEAD:212");
    assert.deepEqual(await fixture.snapshot("settled"), successor.head);
    await fixture.stop(successor);
    assert.deepEqual((await sendReceipts(fixture)).map(receipt => receipt.output.sourceId), ["201", "207", "211", "211", "212"]);
    assert.deepEqual(await fixture.detached(), detached);
    await verifyTranscript(fixture, [first.head, successor.head], ["201", "207", "212"]);
  }), 180_000);

// Stock OMP keeps its PID and stdin. Only its stdout passes through awk, which
// forwards every frame and inserts one line whenever the test publishes it.
const injectingOmp = (native: string, line: string) => `#!/bin/bash
omp=${JSON.stringify(native)}
[[ " $* " == *" rpc-ui "* ]] || exec "$omp" "$@"
exec "$omp" "$@" > >(exec awk -v line=${JSON.stringify(line)} '
  { print; fflush() }
  (getline extra < line) > 0 {
    finish = (getline action < line) > 0 && action == "close"
    close(line); system("rm -f " line); print extra; fflush()
    if (finish) exit
    next
  }
  { close(line) }')
`;

nativeTest("a lone surrogate keeps HEAD alive and an operator stop recovers a HEAD with a broken channel", () =>
  withNativeRustGateway(async fixture => {
    const line = join(fixture.root, "inject-line");
    const inject = async (text: string, closeOutput = false) => {
      await writeFile(`${line}.staged`, `${text}\n${closeOutput ? "close\n" : ""}`, { mode: 0o600 });
      await rename(`${line}.staged`, line);
    };
    const config = JSON.parse(await readFile(fixture.config, "utf8"));
    const wrapper = join(fixture.root, "injecting-omp");
    await writeFile(wrapper, injectingOmp(config.command[0], line), { mode: 0o700 });
    config.command[0] = wrapper;
    await writeFile(fixture.config, JSON.stringify(config), { mode: 0o600 });

    const first = await fixture.start();
    await inject(String.raw`{"type":"notice","message":"half an emoji \ud83d"}`);
    await fixture.deliver(headInput("201"));
    assert.equal(await verifyDelivery(fixture, "201"), "HEAD:201");
    assert(!existsSync(line), "The surrogate frame was not sent");
    assert.deepEqual(await fixture.snapshot("settled"), first.head);

    await fixture.deliver(headInput("207"));
    await until(() => existsSync(join(fixture.root, "entered-207")) || undefined, "the held native turn");
    // The relay can inherit another open writer. End its output explicitly after the broken frame.
    await inject("not an RPC frame", true);
    await fixture.releaseBusy();
    const log = join(fixture.root, "logs", "main.log");
    await until(async () => (await readFile(log, "utf8")).includes("adapter remains fenced") || undefined, "the held adapter");
    assert.match(await readFile(log, "utf8"), /channel drain unconfirmed: Invalid RPC JSON line/);
    await waitForFixtureProcessExit([first.head.pid]);
    process.kill(first.head.ownerPid, 0);

    process.kill(first.gatewayPid, "SIGTERM");
    await waitForFixtureProcessExit([first.head.ownerPid]);
    const receipt = JSON.parse(await readFile(join(fixture.root, "run", "main.sock.exit.json"), "utf8"));
    assert.equal(receipt.pid, first.head.pid);
    assert.equal(receipt.persisted, true);
    assert.equal(receipt.observationsFlushed, false);

    // The interrupted request refuses the stop itself, so HEAD returns on the
    // same journal. Whether or not its turn finished first, it never runs twice.
    const recovered = await fixture.ready(first.gatewayPid);
    assert.notEqual(recovered.head.pid, first.head.pid);
    assert.equal(recovered.head.sessionId, first.head.sessionId);
    assert.deepEqual(JSON.parse((await fixture.sdk("transcript")).stdout).requests, ["201", "207"]);
    assert((await sendReceipts(fixture)).filter(receipt => receipt.output.text === "HEAD:207").length <= 1);
  }), 180_000);
