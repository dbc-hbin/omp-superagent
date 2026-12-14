import { test } from "bun:test";
import { nativeRuntime } from "./fixtures/model-native-runtime";

const nativeTest = process.env.OMP_SUPERAGENT_NATIVE_TEST === "1" ? test : test.skip;

nativeTest("stock OMP replies once, isolates topics, changes the selected lane model and reconnects without replay",
  () => nativeRuntime(), 180_000);
