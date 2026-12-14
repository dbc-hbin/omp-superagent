import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import type { Config } from "../src/config/config";
import { createGatewayMessenger } from "../src/gateway/gateway-client";

test("engine selection and readiness reuse the coordinator stream without replaying uncertain switches", async () => {
  const root = await mkdtemp("/tmp/sa-gateway-client-");
  await mkdir(join(root, "run"), { mode: 0o700 });
  const socket = join(root, "run", "gateway.sock");
  const token = crypto.randomUUID();
  const priorToken = process.env.OMP_SUPERAGENT_GATEWAY_TOKEN;
  process.env.OMP_SUPERAGENT_GATEWAY_TOKEN = token;
  const config: Config = { path: join(root, "config.json"), stateDir: root, headCwd: root,
    command: [process.execPath], maxHosts: 2, maxSubagents: 2, idleMs: 60_000,
    discord: { tokenEnv: "TEST_DISCORD_TOKEN", ownerId: "1", allowedGuildIds: ["3"], allowedChannelIds: ["4"] } };
  const calls: { path: string; client: string | string[] | undefined; auth: string | undefined; body: unknown }[] = [];
  const firstReady = Promise.withResolvers<void>();
  const server = createServer((request, response) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const bytes = Buffer.concat(chunks).toString();
      const body = bytes ? JSON.parse(bytes) : undefined;
      calls.push({ path: request.url!, client: request.headers["x-gateway-client"], auth: request.headers.authorization, body });
      if (request.url === "/events") {
        response.writeHead(200, { "content-type": "application/x-ndjson" });
        response.flushHeaders();
        return;
      }
      if (request.url === "/head/engine" && body.engine === "omp") {
        response.destroy();
        return;
      }
      const value = request.url === "/head/engine" ? { engine: "agy" } : { admissionReady: true };
      response.end(JSON.stringify({ ok: true, value }));
      if (request.url === "/ready") firstReady.resolve();
    })().catch(error => response.destroy(error));
  });
  const messenger = createGatewayMessenger(config);
  try {
    await new Promise<void>(resolve => server.listen(socket, resolve));
    await chmod(socket, 0o600);
    await expect(messenger.reannounceReady()).rejects.toThrow("stream is not ready");
    await messenger.start({ message: async () => {}, answer: async () => {} });
    await firstReady.promise;
    expect(await messenger.switchHeadEngine("agy")).toEqual({ engine: "agy" });
    await messenger.reannounceReady();
    expect(calls.filter(call => call.path === "/attach")).toHaveLength(1);
    expect(calls.filter(call => call.path === "/events")).toHaveLength(1);
    expect(calls.filter(call => call.path === "/ready")).toHaveLength(2);
    expect(new Set(calls.map(call => call.client)).size).toBe(1);
    expect(calls.every(call => call.auth === `Bearer ${token}`)).toBe(true);
    expect(calls.find(call => call.path === "/head/engine")?.body).toEqual({ engine: "agy" });
    await expect(messenger.switchHeadEngine("omp")).rejects.toMatchObject({ certainty: "uncertain" });
    expect(calls.filter(call => call.path === "/head/engine")).toHaveLength(2);
  } finally {
    await messenger.stop();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    if (priorToken === undefined) delete process.env.OMP_SUPERAGENT_GATEWAY_TOKEN;
    else process.env.OMP_SUPERAGENT_GATEWAY_TOKEN = priorToken;
    await rm(root, { recursive: true, force: true });
  }
});
