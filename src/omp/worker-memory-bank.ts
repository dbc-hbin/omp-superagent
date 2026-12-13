import type { Mnemopi } from "@oh-my-pi/pi-mnemopi";

/** Older stock hosts expose this transaction-capable bank; current hosts use a worker proxy. */
export function isInProcessMemory(value: unknown): value is Mnemopi {
  return value !== null && typeof value === "object"
    && "beam" in value && value.beam !== null && typeof value.beam === "object"
    && "db" in value && "runtimeOptions" in value
    && "get" in value && typeof value.get === "function";
}
