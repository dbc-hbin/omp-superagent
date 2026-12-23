import type { SettingProvenance } from "@oh-my-pi/pi-coding-agent/config/settings";

type JudgeConfiguration =
  | { status: "configured" | "missing"; source: SettingProvenance }
  | { status: "unknown" };

/** Read configuration only, after a new setup has successfully published. */
export async function inspectNativeJudge(cwd: string): Promise<JudgeConfiguration> {
  try {
    // Keep even native dotenv/config imports behind setup's
    // credential acquisition and publication. Never resolve a model or open auth.
    const { Settings } = await import("@oh-my-pi/pi-coding-agent/config/settings");
    const settings = await Settings.loadReadOnly({ cwd });
    const source = settings.getModelRoleProvenance("judge");
    if (source === "default") {
      // Read-only settings intentionally skip legacy global migration. Only an
      // effective higher-layer assignment can settle the role without it; in
      // particular native project null falls through, unlike overlay null.
      const { hasUnresolvedNativeLegacy } = await import("../omp/native-settings");
      if (await hasUnresolvedNativeLegacy(settings.getAgentDir())) return { status: "unknown" };
    }
    const { normalizeModelPatternList } = await import("@oh-my-pi/pi-coding-agent/config/model-resolver");
    return {
      status: normalizeModelPatternList(settings.getModelRole("judge")).length ? "configured" : "missing",
      source,
    };
  } catch {
    // Native parse/read diagnostics can contain private settings or selectors.
    return { status: "unknown" };
  }
}
