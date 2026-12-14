import { randomUUID, timingSafeEqual } from "node:crypto";
import { chmod, lstat, mkdir, readFile, unlink } from "node:fs/promises";
import { createServer } from "node:http";
import { connect } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Value } from "@sinclair/typebox/value";
import type { Config } from "../config/config";
import { executeHeadTool, headToolDefinitions, headToolResult, type HeadToolServices } from "../head-tools";
import { DeliveryError } from "../messaging/delivery";
import { resultAttachToolDefinition, RESULT_ATTACH_TOOL, type ResultAttachmentIntent } from "../messaging/result-attachment";
import type { Superagent } from "../runtime/controller";
import type { HeadLifecycleMode, RotationNative } from "../runtime/head-rotation";
import { gatewayCall, readGatewayJson, trustedGatewaySocket } from "./gateway-protocol";

export interface HeadBinding {
  readonly engine: "omp" | "agy";
  readonly sessionId: string;
  readonly epoch: number;
  readonly pid?: number;
}
export interface CoordinatorHealth {
  readonly ready: boolean;
  readonly engine: "omp" | "agy";
  readonly sessionId?: string;
  readonly pid?: number;
  readonly busy: boolean;
}
interface CoordinatorToolOwner {
  runtime(): Superagent | undefined;
  currentHead(): HeadBinding | null;
  nativeServices(binding: HeadBinding): HeadToolServices | Promise<HeadToolServices>;
  authorize(name: string, input: unknown, sessionId: string, agentKind?: string): void | Promise<void>;
  health(): CoordinatorHealth | Promise<CoordinatorHealth>;
  shutdown(): Promise<void>;
}
export interface CoordinatorMcpServer {
  readonly name: string;
  readonly command: string;
  readonly args: string[];
  readonly env: { name: string; value: string }[];
}

export const coordinatorSocketPath = (config: Pick<Config, "stateDir">): string => join(config.stateDir, "run", "coordinator.sock");
const object = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new DeliveryError("Invalid coordinator request", "rejected");
  return value as Record<string, unknown>;
};
const sameToken = (actual: string, expected: string) => {
  const a = Buffer.from(actual), b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
};

async function removeStaleSocket(path: string): Promise<void> {
  const before = await lstat(path).catch(error => { if (error.code === "ENOENT") return null; throw error; });
  if (!before) return;
  await trustedGatewaySocket(path);
  const live = await new Promise<boolean>((resolve, reject) => {
    const socket = connect(path);
    socket.once("connect", () => { socket.destroy(); resolve(true); });
    socket.once("error", error => {
      if ("code" in error && (error.code === "ECONNREFUSED" || error.code === "ENOENT")) resolve(false);
      else reject(error);
    });
    socket.setTimeout(1000, () => { socket.destroy(); reject(new Error("Coordinator socket ownership is unavailable")); });
  });
  if (live) throw new Error("A coordinator already owns this endpoint");
  const current = await lstat(path).catch(error => { if (error.code === "ENOENT") return null; throw error; });
  if (current && (current.dev !== before.dev || current.ino !== before.ino)) throw new Error("Coordinator endpoint changed during recovery");
  if (current) await unlink(path);
}

/** One private endpoint, owned by the same process as Store and Superagent. */
export async function startCoordinatorTools(config: Pick<Config, "stateDir">, owner: CoordinatorToolOwner) {
  const socketPath = coordinatorSocketPath(config);
  if (Buffer.byteLength(socketPath) > 100) throw new Error("stateDir is too long for the coordinator socket");
  const token = process.env.OMP_SUPERAGENT_GATEWAY_TOKEN;
  if (!token) throw new Error("The coordinator was not launched by its Gateway");
  await mkdir(dirname(socketPath), { recursive: true, mode: 0o700 });
  const directory = await lstat(dirname(socketPath));
  if (!directory.isDirectory() || directory.isSymbolicLink() || directory.uid !== process.getuid?.() || (directory.mode & 0o777) !== 0o700)
    throw new Error("Coordinator directory must be private and owned by this user");
  await removeStaleSocket(socketPath);
  const agyTokens = new Map<string, number>();
  const exact = (binding: unknown): HeadBinding => {
    const expected = owner.currentHead();
    const actual = object(binding);
    if (!expected || expected.engine !== actual.engine || expected.sessionId !== actual.sessionId
      || expected.epoch !== actual.epoch || expected.pid !== actual.pid)
      throw new DeliveryError("HEAD ownership changed; this tool belongs to an earlier binding", "rejected");
    return expected;
  };
  const server = createServer((request, response) => {
    let dispatched = false;
    void (async () => {
      const supplied = request.headers.authorization?.replace(/^Bearer /, "") ?? "";
      const administrative = sameToken(supplied, token);
      const agyEpoch = administrative ? undefined : agyTokens.get(supplied);
      if (!administrative && agyEpoch === undefined) throw new DeliveryError("Coordinator authentication failed", "rejected");
      if (administrative && request.method === "GET" && request.url === "/health")
        return { ...await owner.health(), coordinatorPid: process.pid };
      if (administrative && request.method === "POST" && request.url === "/shutdown") {
        dispatched = true;
        await owner.shutdown();
        return undefined;
      }
      if (request.method !== "POST" || request.url !== "/bind" && request.url !== "/call")
        throw new DeliveryError("Unknown coordinator endpoint", "rejected");
      const body = object(await readGatewayJson(request));
      if (request.url === "/bind") {
        const binding = owner.currentHead();
        if (!administrative || !binding || binding.engine !== "omp" || body.agentKind !== "main"
          || body.sessionId !== binding.sessionId || typeof binding.pid !== "number" || body.pid !== binding.pid)
          throw new DeliveryError("Only the current native HEAD can bind management tools", "rejected");
        return binding;
      }
      let binding: HeadBinding;
      if (administrative) {
        if (body.agentKind !== "main") throw new DeliveryError("Lane management is restricted to HEAD", "rejected");
        binding = exact(body.binding);
      } else {
        const current = owner.currentHead();
        if (!current || current.engine !== "agy" || current.epoch !== agyEpoch)
          throw new DeliveryError("AGY management tools are not bound to the active HEAD", "rejected");
        const native = object(body.native);
        if (native.sessionId !== current.sessionId || native.rootSessionId !== current.sessionId)
          throw new DeliveryError("AGY management tools require the current native root conversation", "rejected");
        binding = current;
      }
      const runtime = owner.runtime();
      if (!runtime) throw new DeliveryError("The coordinator is not ready", "rejected");
      const operation = body.operation;
      if (!administrative && operation !== "tool") throw new DeliveryError("This management capability cannot access coordinator control", "rejected");
      const params = body.params;
      switch (operation) {
        case "authorize":
          if (typeof body.name !== "string") throw new DeliveryError("A tool name is required", "rejected");
          await owner.authorize(body.name, params, binding.sessionId, typeof body.actorKind === "string" ? body.actorKind : "main");
          exact(binding);
          return true;
        case "tool": {
          if (typeof body.name !== "string") throw new DeliveryError("A tool name is required", "rejected");
          await owner.authorize(body.name, params, binding.sessionId);
          exact(binding);
          if (binding.engine === "agy" && body.name === RESULT_ATTACH_TOOL) {
            if (!Value.Check(resultAttachToolDefinition.parameters, params) || typeof body.callId !== "string" || !body.callId)
              throw new DeliveryError("Invalid native result attachment call", "rejected");
            dispatched = true;
            return headToolResult(runtime.requestAgyResultAttachment(params, binding.sessionId, binding.epoch,
              `mcp:${binding.sessionId}:${binding.epoch}:${body.callId}`));
          }
          const services = await owner.nativeServices(binding);
          exact(binding);
          dispatched = true;
          return headToolResult(await executeHeadTool(runtime, services, body.name, params));
        }
        case "result_attach": {
          const intent = object(params);
          if (intent.sessionId !== binding.sessionId) throw new DeliveryError("Result attachment session changed", "rejected");
          await owner.authorize("result_attach", params, binding.sessionId);
          exact(binding);
          dispatched = true;
          return runtime.requestResultAttachment(intent as unknown as ResultAttachmentIntent);
        }
        case "inspect": return runtime.inspect();
        case "sleep_ready": return runtime.canProbeHeadSleep();
        case "rotation_probe": {
          const input = object(params);
          return runtime.attestHeadRotation(input.state as unknown as RotationNative, input.mode as HeadLifecycleMode | undefined);
        }
        case "rotation_guard": {
          const input = object(params);
          return runtime.guardHeadRotation(String(input.id), input.state as unknown as RotationNative, input.mode as HeadLifecycleMode | undefined);
        }
        default: throw new DeliveryError("Unknown coordinator operation", "rejected");
      }
    })().then(value => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ ok: true, ...(value === undefined ? {} : { value }) }));
    }, error => {
      response.writeHead(400, { "content-type": "application/json" });
      response.end(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error),
        certainty: error instanceof DeliveryError ? error.certainty : dispatched ? "uncertain" : "rejected" }));
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => { void chmod(socketPath, 0o600).then(resolve, reject); });
  });
  return {
    socketPath,
    close: () => new Promise<void>((resolve, reject) => {
      agyTokens.clear();
      server.close(error => error ? reject(error) : resolve());
    }),
    agyHeadMcp(epoch: number): CoordinatorMcpServer {
      if (!Number.isSafeInteger(epoch) || epoch < 0) throw new Error("Invalid HEAD epoch");
      const capability = randomUUID();
      agyTokens.set(capability, epoch);
      return { name: "superagent", command: process.execPath,
        args: ["--no-env-file", fileURLToPath(import.meta.url), "mcp"],
        env: [{ name: "OMP_SUPERAGENT_COORDINATOR_SOCKET", value: socketPath },
          { name: "OMP_SUPERAGENT_COORDINATOR_CAPABILITY", value: capability }] };
    },
    revokeAgyHeadMcp(epoch: number) {
      for (const [capability, bound] of agyTokens) if (bound === epoch) agyTokens.delete(capability);
    },
  };
}

export function coordinatorHeadClient(config: Pick<Config, "stateDir">, native: { sessionId: string; pid: number; agentKind: string }) {
  if (native.agentKind !== "main") throw new Error("Lane management is restricted to HEAD");
  const socketPath = coordinatorSocketPath(config);
  const token = process.env.OMP_SUPERAGENT_GATEWAY_TOKEN;
  if (!token) throw new Error("The native HEAD has no Gateway capability");
  let binding: Promise<HeadBinding> | undefined;
  const bind = () => binding ??= gatewayCall<HeadBinding>(socketPath, "/bind", native, { token }).catch(error => {
    binding = undefined;
    throw error;
  });
  return {
    async call<T>(operation: string, params?: unknown, name?: string, actorKind = "main"): Promise<T> {
      return gatewayCall<T>(socketPath, "/call", { operation, params, name, actorKind, agentKind: "main", binding: await bind() }, { token, timeoutMs: 120_000 });
    },
  };
}

async function serveMcp(): Promise<void> {
  const socketPath = process.env.OMP_SUPERAGENT_COORDINATOR_SOCKET;
  const token = process.env.OMP_SUPERAGENT_COORDINATOR_CAPABILITY;
  if (!socketPath || !token) throw new Error("AGY management MCP requires its coordinator capability");
  const [{ Server }, { StdioServerTransport }, { ListToolsRequestSchema, CallToolRequestSchema }] = await Promise.all([
    import("@modelcontextprotocol/sdk/server/index.js"), import("@modelcontextprotocol/sdk/server/stdio.js"),
    import("@modelcontextprotocol/sdk/types.js"),
  ]);
  const instructions = await readFile(new URL("../../skills/head/SKILL.md", import.meta.url), "utf8");
  const references = fileURLToPath(new URL("../../skills/head/references", import.meta.url));
  const server = new Server({ name: "superagent", version: "1.0.0" }, { capabilities: { tools: {} },
    instructions: `${instructions}\nPackaged HEAD reference directory: ${JSON.stringify(references)}\n`
      + "This HEAD uses AGY native tools; use read_file for packaged references. Lanes default to OMP unless the original owner explicitly selects AGY. "
      + "Only this native root conversation can use Superagent management tools; native children cannot manage lanes or owner decisions.",
  });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [...headToolDefinitions, resultAttachToolDefinition].map(tool => ({
    name: tool.name, description: tool.description, inputSchema: { ...tool.parameters, type: "object" as const },
    annotations: { readOnlyHint: tool.approval === "read" },
  })) }));
  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    try {
      return await gatewayCall<ReturnType<typeof headToolResult>>(socketPath, "/call", {
        operation: "tool", name: request.params.name, params: request.params.arguments ?? {}, callId: String(extra.requestId),
        native: { sessionId: request.params._meta?.["antigravity.google/conversation_id"],
          rootSessionId: request.params._meta?.["antigravity.google/root_conversation_id"] },
      }, { token, timeoutMs: 120_000 });
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }] };
    }
  });
  await server.connect(new StdioServerTransport());
}

if (import.meta.main) {
  if (process.argv[2] !== "mcp") throw new Error("This entrypoint only serves the scoped management MCP");
  await serveMcp();
}
