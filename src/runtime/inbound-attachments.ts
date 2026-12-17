import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { imageDecodeFailureReason } from "@oh-my-pi/pi-coding-agent/utils/image-input";
import { resizeImage } from "@oh-my-pi/pi-coding-agent/utils/image-resize";
import type { InboundAttachmentReceipt } from "../contracts";
import type { RuntimeHost } from "./native-frames";
import { successful } from "./native-frames";

type SpoolFile = InboundAttachmentReceipt["files"][number];
type Preview = { readonly buffer: Buffer; readonly mimeType: string };
export type PreparedAttachment = SpoolFile & { readonly preview?: Preview };
const maxImageBytes = 8 * 1024 * 1024;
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

/** Re-encode only as many large images as needed. Never replace the file the agent can open. */
export async function prepareImages(files: readonly SpoolFile[], signal?: AbortSignal): Promise<readonly PreparedAttachment[]> {
  const images = files.filter(file => file.mimeType.startsWith("image/"));
  const total = images.reduce((sum, file) => sum + file.size, 0);
  let excess = total - maxImageBytes;
  if (excess <= 0) return files;

  const previews = new Map<SpoolFile, Preview>();
  for (const file of images.sort((a, b) => b.size - a.size)) {
    signal?.throwIfAborted();
    const bytes = await readAttachmentBytes(file);
    // Bound decoded input as well as transport bytes, before the SDK allocates pixel buffers.
    await new Bun.Image(bytes, { maxPixels: 8192 * 4096 }).metadata();
    const reason = await imageDecodeFailureReason({ type: "image", data: bytes.toString("base64"), mimeType: file.mimeType });
    if (reason) throw new Error(`Cannot decode attachment image: ${reason}`);
    // Even after the batch fits, every remaining original will reach the model.
    if (excess <= 0) continue;

    // The proportional share is an encoder target, not an individual file limit.
    const maxBytes = Math.max(file.size - excess, Math.floor(maxImageBytes * file.size / total));
    const image = await resizeImage({ bytes, mimeType: file.mimeType }, {
      maxBytes, maxWidth: 3072, maxHeight: 3072, jpegQuality: 90,
    });
    // Keep the original if this attempt isn't useful. Other images may save enough space.
    if (image.decodeFailed || image.buffer.length >= file.size ||
      Math.max(image.width, image.height) < Math.min(1568, Math.max(image.originalWidth, image.originalHeight)))
      continue;
    previews.set(file, { buffer: Buffer.from(image.buffer), mimeType: image.mimeType });
    excess -= file.size - image.buffer.length;
  }
  if (excess > 0) throw new Error("Cannot fit readable attachment previews in the image budget");
  return files.map(file => previews.has(file) ? { ...file, preview: previews.get(file) } : file);
}

/** Upload only verified bytes to the same attested connection that will submit this prompt. */
export async function stageWorkerAttachments(host: RuntimeHost, requestId: string,
  files: readonly PreparedAttachment[], signal: AbortSignal): Promise<AsyncDisposable> {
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
    await send({ op: "begin", files: files.map(({ size, mimeType, preview }) => ({
      size, mimeType, ...(preview && { preview: { size: preview.buffer.length, mimeType: preview.mimeType } }),
    })) });
    let transferred = 0;
    const write = async (bytes: Buffer) => {
      for (let offset = 0; offset < bytes.length; offset += chunkBytes) {
        await send({ op: "write", offset: transferred + offset,
          data: bytes.subarray(offset, offset + chunkBytes).toString("base64") });
      }
      transferred += bytes.length;
    };
    for (const file of files) {
      signal.throwIfAborted();
      await write(await readAttachmentBytes(file));
      if (file.preview) await write(file.preview.buffer);
    }
    signal.throwIfAborted();
    return transfer;
  } catch (error) {
    await transfer[Symbol.asyncDispose]();
    throw error;
  } finally { signal.removeEventListener("abort", abort); }
}
