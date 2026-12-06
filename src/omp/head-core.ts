import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import type { FFIFunction } from "bun:ffi";

/** Load each query separately: older artifacts may supply only a subset. */
export function optionalHeadQuery<const Fns extends Record<string, FFIFunction>>(symbols: Fns) {
  function open() {
    try {
      const { dlopen, suffix } = createRequire(import.meta.url)("bun:ffi") as typeof import("bun:ffi");
      const path = fileURLToPath(new URL(`../../host-owner/bin/omp-head-core-${process.platform}-${process.arch}.${suffix}`, import.meta.url));
      return dlopen(path, symbols);
    } catch {
      return null;
    }
  }
  let library: ReturnType<typeof open> | undefined;
  return () => {
    if (library === undefined) library = open();
    return library?.symbols;
  };
}
