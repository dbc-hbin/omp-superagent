// Base64 characters, not raw bytes. The complete response fits one stock
// JSONL frame and takes about 2.1 s at 1 Mbit/s. Other native events can flow
// between reads without waiting for the entire result.
export const WORKER_RESULT_CHUNK = 256 * 1024;
export const WORKER_RESULT_MAX_ENCODED = Math.ceil(8 * 1024 * 1024 / 3) * 4;
export const WORKER_RESULT_TRANSFER_MS = 150_000;
export const WORKER_RESULT_GRACE_MS = 15_000;
export const WORKER_RESULT_LIMIT = 32;
export const WORKER_RESULT_MARKER = "omp-superagent-worker-result-v1:";

export type WorkerResultSource = { readonly sourceId: string; readonly path: string };
export type WorkerResultChunk = { readonly name: string; readonly total: number; readonly data: string };
