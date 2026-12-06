import { resolve } from "node:path";

export function headCoreFilename(platform: string): string {
  return `omp-head-core-${platform}.${platform.startsWith("darwin-") ? "dylib" : "so"}`;
}

export async function verifyHeadCore(path: string, requireZig = false): Promise<void> {
  // Only native smoke runs need bun:ffi; worker-only installs can use a Bun
  // without a usable dynamic loader. Do not test through the SDK fallback.
  const { dlopen, FFIType, ptr } = await import("bun:ffi");
  const library = dlopen(path, {
    omp_head_dm_metadata_v1: {
      args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr], returns: FFIType.u32,
    },
    omp_head_pr_complete_patch_v1: {
      args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.f64, FFIType.f64, FFIType.f64], returns: FFIType.u32,
    },
    omp_head_pr_ci_inplace_v1: {
      args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.u32], returns: FFIType.u32,
    },
    omp_head_topic_fast_ascii_v1: { args: [], returns: FFIType.u32 },
    omp_head_dm_boundary_v1: {
      args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr], returns: FFIType.u32,
    },
    omp_head_topic_journal_spans_v1: {
      args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.u32], returns: FFIType.u32,
    },
    omp_group_compact_deltas_v1: { args: [FFIType.ptr, FFIType.u32], returns: FFIType.u32 },
    omp_worker_mount_candidates_v1: {
      args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.ptr], returns: FFIType.u32,
    },
    omp_head_git_index_prefix_v1: { args: [FFIType.ptr, FFIType.u32], returns: FFIType.u32 },
    omp_head_object_end_v1: { args: [FFIType.ptr, FFIType.u32], returns: FFIType.u32 },
    omp_head_completion_index_v1: {
      args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.u32], returns: FFIType.i32,
    },
  });
  try {
    const history = Buffer.from('[[{"id":7,"state":"success","context":"build","target_url":null,"created_at":""}]]');
    const length = library.symbols.omp_head_pr_ci_inplace_v1(ptr(history), history.length, null, 0);
    if (history.toString("utf8", 0, length) !== '[[7,"success",null]]') {
      throw new Error(`PR status projection ABI failed for ${path}`);
    }
    const patch = Buffer.from("@@ -1 +1 @@\n-old\n+new");
    const before = Buffer.from("old\n"), after = Buffer.from("new\n");
    const matches = (end: Buffer) => library.symbols.omp_head_pr_complete_patch_v1(
      ptr(patch), patch.length, ptr(before), before.length, ptr(end), end.length, 1, 1, 2);
    if (matches(after) !== 1 || matches(before) !== 0) throw new Error(`PR patch ABI failed for ${path}`);
    const delta = Buffer.from('{"type":"message_update","assistantMessageEvent":{"type":"text_delta","contentIndex":0,"delta":"abc"}}\n{}\n');
    const kept = library.symbols.omp_group_compact_deltas_v1(ptr(delta), delta.length);
    if (delta.toString("utf8", 0, kept) !== "\n{}\n") throw new Error("Group delta projection ABI failed for " + path);
    const points = Buffer.from("//ab/a"), ends = new Uint32Array([1, 4, 6]), selected = new Uint32Array(3), query = Buffer.from("/a/b");
    if (library.symbols.omp_worker_mount_candidates_v1(ptr(points), points.length, ptr(ends), 3, ptr(query), query.length, ptr(selected)) !== 3
      || selected[0] !== 0 || selected[1] !== 2) throw new Error("Worker mount candidate ABI failed for " + path);
    const ordinary = "100755 a0 2\tordinary\0";
    const index = Buffer.from(ordinary + "160000 ff 0\tlink\0");
    if (library.symbols.omp_head_git_index_prefix_v1(ptr(index), index.length) !== ordinary.length) {
      throw new Error(`Git index prefix ABI failed for ${path}`);
    }
    const fastAscii = library.symbols.omp_head_topic_fast_ascii_v1();
    if (fastAscii !== 1 && (requireZig || fastAscii !== 0)) {
      throw new Error(`Unexpected journal scanner capability ${fastAscii} for ${path}`);
    }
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
    const prefix = '{}\n{}\n{"text":"';
    const sample = Buffer.from(prefix + "a".repeat(2048) + '"}\n');
    const spans = new Uint32Array(6);
    if (library.symbols.omp_head_topic_journal_spans_v1(ptr(sample), sample.length, ptr(spans), spans.length) !== spans.length
      || spans.join(",") !== [3, prefix.length, sample.length - 3, 6, sample.length - 1, 2].join(",")) {
      throw new Error(`Topic journal byte-span ABI failed for ${path}`);
    }
    const header = Buffer.from('{"nested":{"text":"}"}}');
    const journal = Buffer.concat([header, Buffer.from("\n{}")]);
    if (library.symbols.omp_head_object_end_v1(ptr(journal), journal.length) !== header.length) {
      throw new Error(`Journal object boundary ABI failed for ${path}`);
    }
    const input = Buffer.from(JSON.stringify({ type: "custom_message", customType: "launch-completion", details: {
      daemons: [{ id: "s", owner: "o", state: "exited", startedAt: 1, restartCount: 0, exitedAt: 2 }],
    } }) + "\n");
    const generation = JSON.stringify(["o", "s", null, 1, 0]);
    const exited = JSON.stringify(["o", "s", null, "1", "0", "2"]);
    const expected = JSON.stringify([[generation], [exited], []]);
    const output = Buffer.alloc(256);
    const written = library.symbols.omp_head_completion_index_v1(ptr(input), input.length, ptr(output), output.length);
    if (written !== expected.length || output.toString("utf8", 0, written) !== expected) {
      throw new Error(`HEAD completion index ABI failed for ${path}`);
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
