import type { AgentEngine, LaneModel } from "../contracts";

/** Presentation from a native answer snapshot; never infer it from the delivery-time HEAD. */
export function answerModelLabel(engine: AgentEngine, model: LaneModel | null | undefined, effort?: string | null): string | undefined {
  if (!model || !/^[a-z0-9][a-z0-9._:/@+-]*$/iu.test(model.id)
    || !/^[a-z0-9][a-z0-9._-]*$/iu.test(model.provider)) return;
  const level = effort && /^[a-z0-9][a-z0-9_-]*$/iu.test(effort) && !/^(?:off|none|auto)$/iu.test(effort) ? effort : undefined;
  const suffix = level && !model.id.toLowerCase().endsWith(`-${level.toLowerCase()}`) ? `-${level}` : "";
  const label = `${engine}:${engine === "omp" ? `${model.provider}/` : ""}${model.id}${suffix}`;
  return label.length <= 256 ? label : undefined;
}
