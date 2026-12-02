import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import type { InboundAttachmentReceipt } from "../contracts";
import type { RuntimeHost } from "./native-frames";
import { successful } from "./native-frames";

type SpoolFile = InboundAttachmentReceipt["files"][number];
const chunkBytes = 1024 * 1024;
const command = "stage_worker_attachments";

/** The Gateway receipt describes a private snapshot, not a live pathname to trust. */
export async function readAttachmentBytes({ path, size, sha256 }: SpoolFile): Promise<Buffer> {
  if (await realpath(path) !== path) throw new Error("Attachment spool path changed");
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o600
      || stat.nlink !== 1 || stat.size !== size) throw new Error("Attachment spool file changed");
    const data = Buffer.alloc(size);
    for (let offset = 0; offset < size;) {
      const { bytesRead } = await file.read(data, offset, size - offset, offset);
      if (!bytesRead) throw new Error("Attachment spool file was truncated");
      offset += bytesRead;
    }
    if (createHash("sha256").update(data).digest("hex") !== sha256)
      throw new Error("Attachment changed after the Gateway published its receipt");
    return data;
  } finally { await file.close(); }
}

/** Upload only verified bytes to the same attested connection that will submit this prompt. */
export async function stageWorkerAttachments(host: RuntimeHost, requestId: string,
  files: readonly SpoolFile[], signal: AbortSignal): Promise<AsyncDisposable> {
  signal.throwIfAborted();
  const interrupted = Promise.withResolvers<never>();
  const abort = () => interrupted.reject(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  const send = async (params: Record<string, unknown>) => {
    signal.throwIfAborted();
    const response = host.request({ type: command, requestId, ...params });
    successful(await Promise.race([response, interrupted.promise]), command);
  };
  const transfer = {
    async [Symbol.asyncDispose]() {
      // Upload commands are ordered on this peer. Discard follows any write
      // already sent, even when we stop waiting for that write's receipt.
      // A consumed upload is gone; disconnect also clears the peer's batch.
      await host.request({ type: command, op: "discard", requestId }).catch(() => {});
    },
  };
  try {
    await send({ op: "begin", files: files.map(({ size, mimeType }) => ({ size, mimeType })) });
    let transferred = 0;
    for (const file of files) {
      signal.throwIfAborted();
      const bytes = await readAttachmentBytes(file);
      for (let offset = 0; offset < bytes.length; offset += chunkBytes) {
        await send({ op: "write", offset: transferred + offset,
          data: bytes.subarray(offset, offset + chunkBytes).toString("base64") });
      }
      transferred += bytes.length;
    }
    signal.throwIfAborted();
    return transfer;
  } catch (error) {
    await transfer[Symbol.asyncDispose]();
    throw error;
  } finally { signal.removeEventListener("abort", abort); }
}
