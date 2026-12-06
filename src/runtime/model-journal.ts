import type { Api, Model } from "@oh-my-pi/pi-ai";
import { resolveRoutedModelSelector } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { EPHEMERAL_MODEL_CHANGE_ROLE } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import type { LaneModel } from "../contracts";
import { LANE_MODEL_PROMOTION_RECEIPT } from "../omp/host-protocol";
import { codingModels, isLaneModel, laneModelArgument, sameLaneModel } from "../lane/lane-models";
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

type ModelJournalQuery = { readonly kind: "default" } | { readonly kind: "fallback"; readonly after?: string };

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

/** Compatibility with already-running owners; the current owner validates the branch in Rust. */
function legacyModelJournal({ entries, leafId }: Record<string, unknown>, query: ModelJournalQuery): ModelJournal | null {
  if (!Array.isArray(entries)) return null;
  if (leafId === null && entries.length === 0) return { leaf: null, changes: [] };
  if (typeof leafId !== "string" || !leafId) return null;
  const after = query.kind === "fallback" ? query.after : undefined;
  const byId = new Map<string, Record<string, unknown>>();
  for (const value of entries) {
    const entry = record(value);
    if (typeof entry.id !== "string" || !entry.id || byId.has(entry.id)) return null;
    byId.set(entry.id, entry);
  }
  const changes: JournaledModelChange[] = [];
  const branch: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  let crossed = after === undefined;
  let cursor: string | null = leafId;
  while (cursor !== null) {
    const entry = byId.get(cursor);
    if (!entry || seen.has(cursor) || (entry.parentId !== null && (typeof entry.parentId !== "string" || !entry.parentId))) return null;
    seen.add(cursor);
    branch.push(entry);
    if (cursor === after) {
      if (!changes.length) return null; // The newest model entry must be strictly after the boundary.
      crossed = true;
    }
    if (entry.type === "model_change") {
      const change = modelChange(cursor, entry);
      if (!change) return null;
      changes.push(change);
    }
    cursor = entry.parentId;
  }
  if (!crossed) return null;
  let promotionReceipt: unknown;
  if (query.kind === "default") {
    const saved = changes.find(change => (change.role ?? "default") === "default");
    if (saved) {
      const index = branch.findIndex(entry => entry.id === saved.id);
      promotionReceipt = branch.slice(0, index).find(entry => entry.type === "custom"
        && entry.customType === LANE_MODEL_PROMOTION_RECEIPT && record(entry.data).entryId === saved.id)?.data;
    }
  }
  return { leaf: leafId, changes, promotionReceipt };
}

export async function readModelJournal(connection: Pick<RuntimeHost, "request">, projected: boolean, query: ModelJournalQuery,
  operation: string): Promise<ModelJournal | null> {
  const data = successful(await connection.request({ type: "get_entries", ...(projected && { modelJournal: query }) }), operation);
  if (!projected) return legacyModelJournal(data, query);
  const { leaf, changes, promotionReceipt } = record(data.modelJournal);
  if (!Array.isArray(changes) || (leaf !== null && (typeof leaf !== "string" || !leaf))
    || (leaf === null && (changes.length !== 0 || promotionReceipt !== undefined))) return null;
  const decoded: JournaledModelChange[] = [];
  for (const value of changes) {
    const entry = record(value);
    const change = typeof entry.id === "string" && entry.id ? modelChange(entry.id, entry) : null;
    if (!change) return null;
    decoded.push(change);
  }
  return { leaf, changes: decoded, promotionReceipt };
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

/** Check the fallback chain on the exact active branch, not unrelated journal rows. */
export async function recordedFallbackEvidence(journal: ModelJournal | null, models: {
  readonly configured: LaneModel;
  readonly actual: LaneModel;
  readonly readCatalog: () => Promise<unknown[]>;
}): Promise<{ readonly leaf: string; readonly entryId: string } | null> {
  if (!journal || journal.leaf === null) return null;
  const { leaf, changes } = journal;
  // Consecutive flagged retry hops belong to the same configured selection.
  // An unflagged ephemeral change can also be context promotion, not retry.
  const firstNonRetry = changes.findIndex(change =>
    change.role !== EPHEMERAL_MODEL_CHANGE_ROLE || change.resolvedModelIsFallback !== true);
  if (firstNonRetry < 1) return null;
  const configured = changes[firstNonRetry];
  // A fresh flagged retry may follow an unflagged row on the configured
  // model after cooldown. That row is only the source, never the evidence
  // that another model is permitted now.
  if ((configured.role !== undefined && configured.role !== "default" && configured.role !== EPHEMERAL_MODEL_CHANGE_ROLE)
    || configured.resolvedModelIsFallback === true) return null;
  const catalog = await models.readCatalog();
  const available = codingModels(catalog);
  if (!available.some(candidate => sameLaneModel(candidate, models.configured))
    || !available.some(candidate => sameLaneModel(candidate, models.actual))
    || !sameLaneModel(recordedModel(configured.model, catalog), models.configured)) return null;
  const latest = changes[0];
  if (!sameLaneModel(recordedModel(latest.model, catalog), models.actual)) return null;
  return { leaf, entryId: latest.id };
}
