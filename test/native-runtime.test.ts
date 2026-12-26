import { test } from "bun:test";
import { nativeRuntime } from "./fixtures/model-native-runtime";

const nativeTest = process.env.OMP_SUPERAGENT_NATIVE_TEST === "1" ? test : test.skip;

nativeTest("stock OMP scopes SOUL to owner replies, isolates topics, changes lane models and reconnects without replay",
  () => nativeRuntime(), 180_000);
