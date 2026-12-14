import assert from "node:assert/strict";
import { existsSync } from "node:fs";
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
