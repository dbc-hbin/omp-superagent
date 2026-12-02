import { ResultAttachmentError } from "../messaging/result-attachment";
import { WORKER_RESULT_CHUNK, WORKER_RESULT_MAX_ENCODED, WORKER_RESULT_TRANSFER_MS } from "../worker/worker-result-wire";
import { successful } from "./native-frames";

/** A reserved snapshot is drained once, under a single end-to-end deadline. */
export async function downloadWorkerResult(
  request: (op: "begin" | "read", offset?: number) => Promise<unknown>,
  assertCurrent: () => void,
): Promise<{ readonly name: string; readonly data: string }> {
  const deadline = performance.now() + WORKER_RESULT_TRANSFER_MS;
  const expired = Promise.withResolvers<never>();
  const timer = setTimeout(() => expired.reject(new ResultAttachmentError("Worker result transfer expired")), WORKER_RESULT_TRANSFER_MS);
  timer.unref();
  try {
    const chunks: string[] = [];
    let total = 0, name = "", offset = 0;
    do {
      if (performance.now() >= deadline) throw new ResultAttachmentError("Worker result transfer expired");
      assertCurrent();
      const received = await Promise.race([expired.promise, offset === 0 ? request("begin") : request("read", offset)]);
      const chunk = successful(received, "Worker result attachment copy");
      if (offset === 0 && typeof chunk.total === "number" && typeof chunk.name === "string") {
        total = chunk.total;
        name = chunk.name;
      }
      if (!Number.isSafeInteger(total) || total <= offset || total > WORKER_RESULT_MAX_ENCODED || total % 4 !== 0 ||
          chunk.total !== total || !name || chunk.name !== name || typeof chunk.data !== "string" ||
          chunk.data.length !== Math.min(WORKER_RESULT_CHUNK, total - offset))
        throw new ResultAttachmentError("Invalid worker result attachment chunk");
      chunks.push(chunk.data);
      offset += chunk.data.length;
    } while (offset < total);
    if (performance.now() >= deadline) throw new ResultAttachmentError("Worker result transfer expired");
    return { name, data: chunks.join("") };
  } finally { clearTimeout(timer); }
}
