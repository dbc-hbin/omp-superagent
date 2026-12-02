import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { FileLock } from "@oh-my-pi/pi-natives";
import { listServiceUnits } from "../src/omp/host-services";

const previous = process.env.OMP_DAEMON_DIR;
const roots: string[] = [];
afterEach(() => {
  if (previous === undefined) delete process.env.OMP_DAEMON_DIR;
  else process.env.OMP_DAEMON_DIR = previous;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function daemonDir(): string {
  const dir = realpathSync(mkdtempSync(join(realpathSync("/tmp"), "osd-")));
  roots.push(dir);
  process.env.OMP_DAEMON_DIR = dir;
  return dir;
}

// The deadline is the behavior: a cold daemon that holds its lock for longer than the old
// 2s window must not fail the Host's first identity snapshot. Real time is required here:
// the wait reads performance.now() and polls a native OFD lock, which fake timers cannot drive.
test("inventory waits for a daemon that holds its lifetime lock but is still starting", async () => {
  const lock = FileLock.tryAcquire(join(daemonDir(), "daemon.lock"));
  expect(lock.acquired).toBe(true);
  const startupMs = 2_500;
  // The starting daemon gives up without ever listening: the store is then confirmed offline.
  const released = setTimeout(() => lock.release(), startupMs);
  const started = performance.now();
  try {
    expect(await listServiceUnits()).toEqual([]);
    expect(performance.now() - started).toBeGreaterThanOrEqual(startupMs - 50);
  } finally {
    clearTimeout(released);
    lock.release();
  }
}, 15_000);

test("inventory with no daemon lock and no endpoint reads the offline store at once", async () => {
  daemonDir();
  const started = performance.now();
  expect(await listServiceUnits()).toEqual([]);
  expect(performance.now() - started).toBeLessThan(1_000);
});
