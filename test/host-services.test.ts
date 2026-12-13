import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { daemonEndpoint, daemonLockPath, daemonTokenPath } from "@oh-my-pi/pi-coding-agent/daemon/paths";
import { DAEMON_PROTOCOL_VERSION } from "@oh-my-pi/pi-coding-agent/daemon/protocol";
import { FileLock } from "@oh-my-pi/pi-natives";
import { isolateDaemonForSmokeTest, probeDaemon } from "@oh-my-pi/pi-coding-agent/daemon/client";
import type { ServiceUnit } from "../src/omp/host-protocol";
import { listServiceUnits } from "../src/omp/host-services";

const previous = process.env.OMP_DAEMON_DIR;
const previousTcp = process.env.OMP_DAEMON_TCP;
const roots: string[] = [];
afterEach(() => {
  if (previous === undefined) delete process.env.OMP_DAEMON_DIR;
  else process.env.OMP_DAEMON_DIR = previous;
  if (previousTcp === undefined) delete process.env.OMP_DAEMON_TCP;
  else process.env.OMP_DAEMON_TCP = previousTcp;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function isolateDaemon(): void {
  const dir = realpathSync(mkdtempSync(join(realpathSync("/tmp"), "osd-")));
  roots.push(dir);
  process.env.OMP_DAEMON_DIR = dir;
  delete process.env.OMP_DAEMON_TCP;
}

test.each([true, false])("inventory waits for the native daemon and preserves its list result (success: %s)", async success => {
  isolateDaemon();
  const token = crypto.randomUUID();
  writeFileSync(daemonTokenPath(), token, { mode: 0o600 });
  const service = { id: "late-service", key: "late", owner: "session", generation: "first", state: "running",
    startedAt: 42, restartCount: 0, pids: [process.pid], supervised: true } satisfies ServiceUnit;
  const clients = new Set<Socket>();
  const server = createServer(socket => {
    clients.add(socket);
    socket.once("close", () => clients.delete(socket));
    const lines = createInterface({ input: socket });
    lines.once("line", line => {
      const hello: unknown = JSON.parse(line);
      if (!hello || typeof hello !== "object" || !("token" in hello) || hello.token !== token) {
        socket.end();
        return;
      }
      socket.write(JSON.stringify({ v: DAEMON_PROTOCOL_VERSION,
        daemon: { pid: process.pid, build: "cold-start-fixture", startedAt: 42 }, caps: {} }) + "\n");
      lines.once("line", message => {
        const request: unknown = JSON.parse(message);
        if (!request || typeof request !== "object" || !("op" in request) || request.op !== "list"
          || !("kind" in request) || request.kind !== "proc" || !("id" in request) || typeof request.id !== "string") {
          socket.end();
          return;
        }
        socket.end(JSON.stringify(success ? { id: request.id, ok: true,
          result: { units: [{ ...service, kind: "proc", scope: { kind: "global" } }] } }
          : { id: request.id, ok: false, error: "native ownership unavailable" }) + "\n");
      });
    });
  });
  const lock = FileLock.tryAcquire(daemonLockPath());
  const listening = Promise.withResolvers<void>();
  server.once("error", listening.reject);
  // Start beyond the old two-second cutoff; assert the authenticated reply, not
  // just elapsed time or a fallback to the offline store.
  const startup = setTimeout(() => server.listen(daemonEndpoint(), listening.resolve), 2_500);
  try {
    expect(lock.acquired).toBe(true);
    if (success) expect(await listServiceUnits()).toEqual([service]);
    else await expect(listServiceUnits()).rejects.toThrow("native ownership unavailable");
    await listening.promise;
  } finally {
    clearTimeout(startup);
    for (const socket of clients) socket.destroy();
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    lock.release();
  }
}, 15_000);

test("inventory lets the SDK start the native daemon and then reads its authoritative empty inventory", async () => {
  const cleanup = await isolateDaemonForSmokeTest();
  try {
    expect(await listServiceUnits()).toEqual([]);
    const daemon = await probeDaemon({ strict: true });
    expect(daemon).toBeDefined();
    daemon?.close();
  } finally { await cleanup(); }
}, 20_000);
