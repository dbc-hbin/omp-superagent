import type { Api, Model } from "@oh-my-pi/pi-ai";
import { resolveExactModelIdentity } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { SessionEntryIndex } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ModelChangeEntry, SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import type { LaneModel } from "../contracts";
import { LANE_MODEL_PROMOTION_RECEIPT } from "../omp/host-protocol";
import { isLaneModel, laneModelArgument, sameLaneModel } from "../lane/lane-models";
import { record, successful, type RuntimeHost } from "./native-frames";

type ModelJournal = {
  readonly leaf: string | null;
  readonly saved?: ModelChangeEntry;
  readonly promotionReceipt?: unknown;
};

/** Prefer exact catalog IDs over optional native selector suffixes, never a prefix match. */
function recordedModel(selector: string, catalog: unknown[]): LaneModel | undefined {
  return resolveExactModelIdentity(selector, { getAvailable: () => catalog.filter(isLaneModel) as Model<Api>[] });
}

/** Interpret the exact stock response on its active branch. */
function modelJournal({ entries, leafId }: Record<string, unknown>): ModelJournal | null {
  if (!Array.isArray(entries)) return null;
  if (leafId === null && entries.length === 0) return { leaf: null };
  if (typeof leafId !== "string" || !leafId) return null;
  const index = new SessionEntryIndex();
  index.rebuild(entries as SessionEntry[]);
  if (!index.has(leafId)) return null;
  const branch = index.pathTo(leafId);
  let promotionReceipt: unknown;
  const saved = branch.findLast((entry): entry is ModelChangeEntry => entry.type === "model_change" && (entry.role ?? "default") === "default");
  if (saved) {
    const index = branch.findIndex(entry => entry.id === saved.id);
    promotionReceipt = branch.slice(index + 1).findLast((entry): entry is Extract<SessionEntry, { type: "custom" }> => entry.type === "custom"
      && entry.customType === LANE_MODEL_PROMOTION_RECEIPT && record(entry.data).entryId === saved.id)?.data;
  }
  return { leaf: leafId, saved, promotionReceipt };
}

export async function readModelJournal(connection: Pick<RuntimeHost, "request">, operation: string): Promise<ModelJournal | null> {
  return modelJournal(successful(await connection.request({ type: "get_entries" }), operation));
}

/** Read the configured default; the caller still fences against a moving native leaf. */
export async function nativeDefaultModelEvidence(journal: ModelJournal | null, readCatalog: () => Promise<unknown[]>, laneId: string):
  Promise<{ readonly leaf: string | null; readonly selected?: LaneModel }> {
  if (!journal) throw new Error(`Lane ${laneId} native default model journal is unavailable`);
  const { leaf, saved, promotionReceipt } = journal;
  if (leaf === null) return { leaf };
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
