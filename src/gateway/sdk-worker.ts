import { createInterface } from "node:readline";

export class OutcomeError extends Error {
  constructor(readonly outcome: Record<string, unknown>) { super("Messenger SDK operation failed"); }
}

interface CancelSignal {
  readonly aborted: boolean;
  addEventListener(type: "abort", listener: () => void, options?: { once?: boolean }): void;
  removeEventListener(type: "abort", listener: () => void): void;
}
export interface Peer {
  emit(event: Record<string, unknown>): void;
  request(method: string, body: unknown, signal?: CancelSignal): Promise<unknown>;
}
export interface Driver {
  call(method: string, body: any): Promise<unknown>;
  close(): Promise<void>;
}

/** Private child protocol. No requests are persisted or replayed here. */
export async function serve(factory: (config: any, peer: Peer) => Driver): Promise<void> {
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  let next = 0;
  let driver: Driver | undefined;
  const emit = (value: unknown) => process.stdout.write(JSON.stringify(value) + "\n");
  const peer: Peer = {
    emit,
    request(method, body, signal) {
      if (signal?.aborted) throw new Error("SDK request stopped");
      const id = ++next;
      return new Promise((resolve, reject) => {
        const abort = () => { pending.delete(id); reject(new Error("SDK request stopped")); };
        const finish = () => signal?.removeEventListener("abort", abort);
        pending.set(id, {
          resolve(value) { finish(); resolve(value); },
          reject(error) { finish(); reject(error); },
        });
        signal?.addEventListener("abort", abort, { once: true });
        emit({ event: "request", id, method, body });
      });
    },
  };
  try {
    for await (const line of input) {
      const frame = JSON.parse(line);
      if (!driver) { driver = factory(frame, peer); continue; }
      if ("reply" in frame) {
        const completion = pending.get(frame.reply);
        pending.delete(frame.reply);
        if (frame.ok) completion?.resolve(frame.value);
        else completion?.reject(new Error("Native admission did not complete"));
        continue;
      }
      const active = driver;
      void (async () => {
        try {
          const value = frame.method === "_close" ? await active.close() : await active.call(frame.method, frame.body);
          emit({ id: frame.id, ok: true, value: value ?? null });
        } catch (error) {
          emit({ id: frame.id, ok: false, error: error instanceof OutcomeError ? error.outcome : { kind: "transport" } });
        }
        if (frame.method === "_close") process.exit(0);
      })();
    }
  } finally {
    for (const item of pending.values()) item.reject(new Error("Native Gateway disconnected"));
    await driver?.close();
  }
}

/** Bound SDK responses without logging credentials, URLs or provider response bodies. */
export async function boundedFetch(url: string | URL, init: RequestInit = {}, lifetime?: AbortSignal): Promise<Response> {
  const controller = new AbortController();
  const signals = [init.signal, lifetime].filter(signal => signal != null);
  const abort = () => controller.abort();
  for (const signal of signals) {
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  }
  try {
  const response = await fetch(url, { ...init, signal: controller.signal, redirect: "manual" });
  const bytes: Uint8Array[] = [];
  let length = 0;
  const reader = response.body?.getReader();
  if (reader) for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > 16 * 1024 * 1024) {
      await reader.cancel();
      throw new Error("Messenger SDK response exceeded its size bound");
    }
    bytes.push(value);
  }
  return new Response(Buffer.concat(bytes), { status: response.status, statusText: response.statusText, headers: response.headers });
  } finally {
    for (const signal of signals) signal.removeEventListener("abort", abort);
  }
}

export function testRoot(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  const url = new URL(String(value));
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" ||
      url.pathname !== "/" || url.search || url.hash || url.username || url.password) {
    throw new Error("Invalid messenger SDK test endpoint");
  }
  return url.origin;
}
