import { expect, test } from "bun:test";
import { mkdtempDisposableSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "../src/config/config";
import type { Route } from "../src/contracts";
import { CronJobs } from "../src/cron/cron-jobs";
import { Store } from "../src/storage/store";

test("an overdue weekday job admits one durable run, skips overlap, and holds an uncertain run", () => {
  using directory = mkdtempDisposableSync(join(realpathSync("/tmp"), "sa-cron-"));
  const file = join(directory.path, "coordination.sqlite");
  const config: Config = {
    path: join(directory.path, "config.json"), stateDir: directory.path, headCwd: directory.path,
    command: [process.execPath], maxHosts: 1, maxSubagents: 1, idleMs: 1000,
    discord: { tokenEnv: "TEST_TOKEN", ownerId: "1", allowedGuildIds: [], allowedChannelIds: [] },
  };
  const route: Route = { platform: "discord", accountId: "2", authorityId: "1", guildId: null, channelId: "1", threadId: null };
  const friday = Date.parse("2027-01-08T00:00:00Z"); // Friday 09:00 in Seoul
  const tuesday = Date.parse("2027-01-12T00:00:01Z");
  let store = new Store(file);
  try {
    const cron = new CronJobs(store, config);
    store.receive({ id: "100", route, messageId: "100", receivedAt: friday - 1000, text: "/cron add", attachments: [] },
      "main", { "user-source:100": "true" });
    const source = store.input("100");
    if (!source) throw new Error("Missing authorized registration input");
    const update = cron.control(source, 'add "TZ=Asia/Seoul 0 9 * * 1-5" Check CI', friday - 1000);
    store.settleCronControl(source.id, update);
    expect(store.output("100:head-control")?.text).toContain("2027-01-08T00:00:00.000Z");
    const saved = store.getMeta("cron:jobs");
    expect(cron.snapshot(route)).toEqual([{
      id: expect.any(String), label: "Check CI", schedule: { kind: "calendar", expression: "0 9 * * 1-5", timezone: "Asia/Seoul" },
      nextAt: friday, state: "scheduled", lastRun: "none",
    }]);
    for (const other of [{ ...route, accountId: "other" }, { ...route, threadId: "other" }, { ...route, topicId: "other" }])
      expect(cron.snapshot(other)).toEqual([]);
    expect(cron.snapshot()).toEqual(cron.snapshot(route));
    store.setMeta("user-source:100", "false");
    expect(cron.snapshot(route)).toEqual([]);
    expect(cron.snapshot()).toEqual([]);
    store.setMeta("user-source:100", "true");
    expect(store.getMeta("cron:jobs")).toBe(saved);
    cron.poll(friday - 1);
    expect(store.inputs("main")).toEqual([]);
    store.close();

    store = new Store(file);
    const recovered = new CronJobs(store, config);
    recovered.poll(tuesday); // Friday, Monday and Tuesday passed while stopped.
    const [first, ...duplicates] = store.inputs("main");
    if (!first) throw new Error("No overdue run was admitted");
    expect(duplicates).toEqual([]);
    expect(first).toMatchObject({ route, text: expect.stringContaining("Check CI"), state: "pending", workflow: null });
    expect(recovered.snapshot(route)[0]?.lastRun).toBe("pending");
    recovered.poll(Date.parse("2027-01-13T00:00:01Z")); // Still pending at the next due time.
    expect(store.inputs("main").map(input => input.id)).toEqual([first.id]);
    store.submit(first.id, "native-first", 0);
    expect(recovered.snapshot(route)[0]?.lastRun).toBe("submitted");
    store.settle(first.id, "uncertain");
    expect(recovered.snapshot(route)[0]).toMatchObject({ state: "unresolved", lastRun: "uncertain" });
    recovered.poll(Date.parse("2027-01-14T00:00:01Z"));
    expect(store.inputs("main").map(input => [input.id, input.state])).toEqual([[first.id, "uncertain"]]);
    store.settle(first.id, "cancelled"); // Operator resolves the original uncertainty.
    recovered.poll(Date.parse("2027-01-15T00:00:01Z"));
    const [later, ...extra] = store.inputs("main");
    expect(extra).toEqual([]);
    expect(later?.id).not.toBe(first.id);
    expect(later?.route).toEqual(route);
    store.setMeta("head:restart-fence", "held");
    expect(recovered.snapshot(route)[0]).toMatchObject({ state: "restart-held", lastRun: "pending" });
    expect(recovered.control(source, "list", tuesday).text).toContain("held by HEAD restart");
    store.setMeta("head:stop-boundary", "stopped");
    expect(recovered.snapshot(route)[0]).toMatchObject({ state: "head-stopped", lastRun: "pending" });
    const existing = JSON.parse(store.getMeta("cron:jobs")!);
    const job = existing.jobs[0];
    store.setMeta("cron:jobs", JSON.stringify({ ...existing, jobs: [
      { ...job, id: "once", schedule: { kind: "once", at: friday }, nextAt: null, lastRunId: null, stopBoundary: "stopped" },
      { ...job, id: "paused", paused: true },
      { ...job, id: "legacy", shell: true },
      { ...job, id: "missing", lastRunId: "absent" },
    ] }));
    expect(recovered.snapshot(route).map(({ id, state, lastRun, nextAt }) => [id, state, lastRun, nextAt === null])).toEqual([
      ["once", "finished", "none", true], ["paused", "paused", "pending", false],
      ["legacy", "disabled", "pending", true], ["missing", "unresolved", "missing", false],
    ]);
    const held = store.getMeta("cron:jobs");
    recovered.snapshot(route);
    expect(store.getMeta("cron:jobs")).toBe(held);
    expect(store.inputs("main").map(input => input.id)).toEqual([later!.id]);
  } finally { store.close(); }
});
