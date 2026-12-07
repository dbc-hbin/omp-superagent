import { expect, test } from "bun:test";
import { nativeTestSuperkitBehaviorPackage } from "./fixtures/native-command";
import { runNativeGatewayProof } from "./fixtures/native-gateway-subprocess";

const superkitPackage = nativeTestSuperkitBehaviorPackage();
const nativeSoulTest = process.env.OMP_SUPERAGENT_NATIVE_TEST === "1" && superkitPackage ? test : test.skip;

nativeSoulTest("stock OMP SOUL: owner updates change only the shared HEAD and direct topic reply voice",
  () => runNativeGatewayProof({
    name: "ULW",
    script: "native-gateway.ts",
    scenarioEnv: () => ({ OMP_NATIVE_GATEWAY_PRESETS: "soul", OMP_TEST_ULW_PACKAGE: superkitPackage }),
    assertStdout: stdout => expect(stdout).toContain("NATIVE_SOUL_GATEWAY_PROOF "),
    assertHostCount: (count, root) => {
      if (count !== 3) throw new Error(`Expected two sequential HEAD Hosts and one resident lane Host; retained ${root}`);
    },
  }), 270_000);
