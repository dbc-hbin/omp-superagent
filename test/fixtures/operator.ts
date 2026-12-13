import { invokeOperator, type OperatorRun } from "../../src/operator/operator";
import { buildNativeExample, nativeExample } from "./native-example";

export async function operatorExample(): Promise<string> {
  return nativeExample("operator-loopback");
}

export function loopbackOperator(fetch: (request: Request) => Response | Promise<Response>): OperatorRun {
  return async (operation, request, credentials, signal) => {
    let failure: Error | undefined;
    const server = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      async fetch(request) {
        try { return await fetch(request); }
        catch (error) {
          failure = error instanceof Error ? error : new Error("Operator fixture assertion failed");
          return new Response(null, { status: 500 });
        }
      },
    });
    try {
      return await invokeOperator([await operatorExample(), String(server.port), operation],
        request, credentials, signal);
    } finally {
      await server.stop(true);
      if (failure) throw failure;
    }
  };
}

if (import.meta.main) console.log(await buildNativeExample("operator-loopback"));
