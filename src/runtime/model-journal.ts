import type { Api, Model } from "@oh-my-pi/pi-ai";
import { resolveRoutedModelSelector } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import type { LaneModel } from "../contracts";
import { LANE_MODEL_PROMOTION_RECEIPT } from "../omp/host-protocol";
import { isLaneModel, laneModelArgument, sameLaneModel } from "../lane/lane-models";
import { record, successful, type RuntimeHost } from "./native-frames";

type JournaledModelChange = {
  readonly id: string;
  readonly model: string;
  readonly role?: string;
  readonly resolvedModelIsFallback?: boolean;
};

type ModelJournal = {
  readonly leaf: string | null;
  readonly changes: JournaledModelChange[];
  readonly promotionReceipt?: unknown;
};

/** Prefer exact catalog IDs over optional native selector suffixes, never a prefix match. */
function recordedModel(selector: string, catalog: unknown[]): LaneModel | undefined {
  const models = catalog.filter(isLaneModel);
  const literal = models.find(model => laneModelArgument(model) === selector);
  if (literal) return literal;
  return resolveRoutedModelSelector({
    find: (provider, id) => models.find(model => model.provider === provider && model.id === id) as Model<Api> | undefined,
  }, selector)?.model;
}

function modelChange(id: string, { model, role, resolvedModelIsFallback }: Record<string, unknown>): JournaledModelChange | null {
  if (typeof model !== "string" || !model || (role !== undefined && typeof role !== "string")
    || (resolvedModelIsFallback !== undefined && typeof resolvedModelIsFallback !== "boolean")) return null;
  return { id, model, role, resolvedModelIsFallback };
}

/** Interpret the exact stock response on its active branch. */
function modelJournal({ entries, leafId }: Record<string, unknown>): ModelJournal | null {
  if (!Array.isArray(entries)) return null;
  if (leafId === null && entries.length === 0) return { leaf: null, changes: [] };
  if (typeof leafId !== "string" || !leafId) return null;
  const byId = new Map<string, Record<string, unknown>>();
  for (const value of entries) {
    const entry = record(value);
    if (typeof entry.id !== "string" || !entry.id || byId.has(entry.id)) return null;
    byId.set(entry.id, entry);
  }
  const changes: JournaledModelChange[] = [];
  const branch: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  let cursor: string | null = leafId;
  while (cursor !== null) {
    const entry = byId.get(cursor);
    if (!entry || seen.has(cursor) || (entry.parentId !== null && (typeof entry.parentId !== "string" || !entry.parentId))) return null;
    seen.add(cursor);
    branch.push(entry);
    if (entry.type === "model_change") {
      const change = modelChange(cursor, entry);
      if (!change) return null;
      changes.push(change);
    }
    cursor = entry.parentId;
  }
  let promotionReceipt: unknown;
  const saved = changes.find(change => (change.role ?? "default") === "default");
  if (saved) {
    const index = branch.findIndex(entry => entry.id === saved.id);
    promotionReceipt = branch.slice(0, index).find(entry => entry.type === "custom"
      && entry.customType === LANE_MODEL_PROMOTION_RECEIPT && record(entry.data).entryId === saved.id)?.data;
  }
  return { leaf: leafId, changes, promotionReceipt };
}

export async function readModelJournal(connection: Pick<RuntimeHost, "request">, operation: string): Promise<ModelJournal | null> {
  return modelJournal(successful(await connection.request({ type: "get_entries" }), operation));
}

/** Read the configured default; the caller still fences against a moving native leaf. */
export async function nativeDefaultModelEvidence(journal: ModelJournal | null, readCatalog: () => Promise<unknown[]>, laneId: string):
  Promise<{ readonly leaf: string | null; readonly selected?: LaneModel }> {
  if (!journal) throw new Error(`Lane ${laneId} native default model journal is unavailable`);
  const { leaf, changes, promotionReceipt } = journal;
  if (leaf === null) return { leaf };
  const saved = changes.find(change => (change.role ?? "default") === "default");
  if (saved?.resolvedModelIsFallback === true) throw new Error(`Lane ${laneId} native default journal contains an ambiguous fallback entry`);
  let selected: LaneModel | undefined;
  if (saved) {
    if (promotionReceipt !== undefined) {
      const data = record(promotionReceipt);
      const exact = data.model;
      if (!isLaneModel(exact) || data.selector !== saved.model
        || saved.model !== laneModelArgument(exact) && !saved.model.startsWith(`${laneModelArgument(exact)}@`))
        throw new Error(`Lane ${laneId} native model promotion receipt does not match its default journal entry`);
      selected = exact;
    } else {
      const catalog = await readCatalog();
      const legacy = recordedModel(saved.model, catalog);
      if (!legacy || catalog.some(candidate => isLaneModel(candidate) && !sameLaneModel(candidate, legacy)
        && laneModelArgument(candidate) === laneModelArgument(legacy))) {
        throw new Error(`Lane ${laneId} cannot resolve its journaled native default model unambiguously`);
      }
      selected = legacy;
    }
  }
  return { leaf, selected };
}
