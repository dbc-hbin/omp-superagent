import { resolve } from "node:path";

export function headCoreFilename(platform: string): string {
  return `omp-head-core-${platform}.${platform.startsWith("darwin-") ? "dylib" : "so"}`;
}

export async function verifyHeadCore(path: string): Promise<void> {
  // Only native smoke runs need bun:ffi; worker-only installs can use a Bun
  // without a usable dynamic loader. Do not test through the SDK fallback.
  const { dlopen, FFIType, ptr } = await import("bun:ffi");
  const library = dlopen(path, {
    omp_head_dm_metadata_v1: {
      args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr], returns: FFIType.u32,
    },
    omp_head_dm_boundary_v1: {
      args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr], returns: FFIType.u32,
    },
    omp_worker_mount_candidates_v1: {
      args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.ptr], returns: FFIType.u32,
    },
  });
  try {
    const points = Buffer.from("//ab/a"), ends = new Uint32Array([1, 4, 6]), selected = new Uint32Array(3), query = Buffer.from("/a/b");
    if (library.symbols.omp_worker_mount_candidates_v1(ptr(points), points.length, ptr(ends), 3, ptr(query), query.length, ptr(selected)) !== 3
      || selected[0] !== 0 || selected[1] !== 2) throw new Error("Worker mount candidate ABI failed for " + path);
    const timeline = Buffer.from('[{"eventId":"e","messageId":"17","receivedAt":1,"topicId":"prior"}]');
    const messageId = Buffer.from("18");
    const incoming = Buffer.from('{"eventId":"n","messageId":"18","receivedAt":2,"topicId":null}');
    const plan = new Uint32Array(7);
    if (library.symbols.omp_head_dm_metadata_v1(ptr(timeline), timeline.length, ptr(incoming), incoming.length, 0, ptr(plan)) !== 2
      || plan[0] !== timeline.length - 1 || timeline.toString("utf8", plan[3], plan[3]! + plan[4]!) !== "prior") {
      throw new Error(`DM timeline write-plan ABI failed for ${path}`);
    }
    const pick = new Uint32Array(4);
    if (library.symbols.omp_head_dm_boundary_v1(ptr(timeline), timeline.length, ptr(messageId), messageId.length, 0, ptr(pick)) !== 2
      || timeline.toString("utf8", pick[0], pick[0]! + pick[1]!) !== "prior") {
      throw new Error(`DM timeline selection ABI failed for ${path}`);
    }
    const topicId = Buffer.from("prior");
    if (library.symbols.omp_head_dm_boundary_v1(ptr(timeline), timeline.length, ptr(topicId), topicId.length, 3, ptr(pick)) !== 4
      || timeline.toString("utf8", pick[0], pick[0]! + pick[1]!) !== timeline.toString("utf8", 1, timeline.length - 1)) {
      throw new Error(`Explicit DM topic lookup ABI failed for ${path}`);
    }
  } finally {
    library.close();
  }
}

if (import.meta.main) {
  const filename = headCoreFilename(`${process.platform}-${process.arch}`);
  await verifyHeadCore(resolve(import.meta.dir, "../host-owner/bin", filename));
  console.log(`Loaded and called ${filename} with Bun ${Bun.version}`);
}
