import { Type } from "@sinclair/typebox";
import type { Inbound, StorePort } from "../contracts";
import { ownerRoutingProse, transportRoutingProse } from "../routing/topic-history";
import { Value } from "@sinclair/typebox/value";

const dimensions = {
  concept: {
    plain: "",
    editorial: "Use an editorial presentation: distill the relevant points and make distinctions precise within the requested format.",
    mentoring: "Use a mentoring presentation: make the reasoning easy to follow and use a concrete example when it fits the requested format.",
  },
  tone: {
    direct: "Be candid and matter-of-fact without being curt.",
    warm: "Sound warm and approachable without adding filler.",
    neutral: "Use a calm, neutral tone.",
  },
  register: {
    natural: "Match the operator's register.",
    formal: "Use a respectful, formal register (존댓말 in Korean).",
    casual: "Use a relaxed, conversational register.",
  },
  detail: {
    balanced: "Give the context needed to use the answer.",
    brief: "Keep the answer brief unless the operator asks for depth.",
    detailed: "Include relevant context and explanation.",
  },
  structure: {
    "answer-first": "Lead with the answer, result, or blocker.",
    "evidence-first": "Present the key evidence before the conclusion.",
    natural: "Organize the answer naturally for the question.",
  },
  emoji: {
    none: "Do not add decorative emoji.",
    light: "Use an occasional emoji only where it reads naturally.",
  },
} as const;

type Voice = { [D in keyof typeof dimensions]: keyof typeof dimensions[D] };
const defaultVoice = {
  concept: "plain", tone: "direct", register: "natural", detail: "balanced", structure: "answer-first", emoji: "none",
} satisfies Voice;
const setting = "soul:reply-voice";

const choices = (key: keyof Voice) => Type.Optional(Type.Union(Object.keys(dimensions[key]).map(item => Type.Literal(item))));
export const soulUpdateSchema = Type.Object({
  sourceId: Type.String({ minLength: 1, pattern: "\\S" }),
  update: Type.Union([Type.Literal("reset"), Type.Object({
    concept: choices("concept"), tone: choices("tone"), register: choices("register"),
    detail: choices("detail"), structure: choices("structure"), emoji: choices("emoji"),
  }, { additionalProperties: false, minProperties: 1 })]),
}, { additionalProperties: false });
type SoulUpdate = Partial<Voice> | "reset";
type Ledger = Pick<StorePort, "getMeta" | "setMeta">;

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function voicePatch(value: unknown): value is Partial<Voice> {
  return object(value) && Object.keys(value).length > 0 && Object.entries(value).every(([key, choice]) =>
    Object.hasOwn(dimensions, key) && typeof choice === "string" && Object.hasOwn(dimensions[key as keyof Voice], choice));
}

function completeVoice(value: unknown) {
  // Both persisted pre-concept profiles and the first native wire version
  // have all the original fields but no concept.
  if (!voicePatch(value) || Object.keys(defaultVoice).some(key => key !== "concept" && !Object.hasOwn(value, key)))
    throw new Error("Invalid reply voice profile");
  return { ...defaultVoice, ...value };
}

function savedVoice(store: Ledger) {
  const raw = store.getMeta(setting);
  if (raw === null) return { revision: 0, sourceId: null, style: defaultVoice };
  const saved: unknown = JSON.parse(raw);
  if (!object(saved) || Object.keys(saved).length !== 3 || typeof saved.revision !== "number"
      || !Number.isSafeInteger(saved.revision) || saved.revision < 1 || typeof saved.sourceId !== "string" || !saved.sourceId)
    throw new Error("Stored reply voice is invalid");
  return { revision: saved.revision, sourceId: saved.sourceId, style: completeVoice(saved.style) };
}

/** HEAD selects the presentation. Only the original, directly written body can support a change. */
export function directVoiceRequest(source: Inbound): boolean {
  const body = source.text.trim();
  return !!body && !/^(?: {4}|\t)/u.test(source.discordOriginalText ?? source.text)
    && body === transportRoutingProse(source).trim() && body === ownerRoutingProse(source.text);
}

export function readSoulUpdate(value: unknown): { sourceId: string; update: SoulUpdate } {
  if (!Value.Check(soulUpdateSchema, value) || value.update !== "reset" && !voicePatch(value.update))
    throw new Error("Expected a sourceId and a nonempty set of supported reply choices or reset");
  return { sourceId: value.sourceId, update: value.update };
}

export function applySoulUpdate(store: Ledger, sourceId: string, update: SoulUpdate) {
  const current = savedVoice(store);
  if (current.sourceId !== sourceId) {
    const style = update === "reset" ? defaultVoice : { ...current.style, ...update };
    const next = { revision: current.revision + 1, sourceId, style };
    if (!Number.isSafeInteger(next.revision)) throw new Error("Reply voice revision is unavailable");
    store.setMeta(setting, JSON.stringify(next));
  }
  const applied = savedVoice(store);
  return { revision: applied.revision, style: applied.style };
}

export function replyVoiceProfile(store: Ledger, version: 1 | 2 = 2) {
  const { concept, ...base } = savedVoice(store).style;
  return version === 2 ? { ...base, concept } : base;
}

export function renderReplyVoice(value: unknown): string {
  const style = completeVoice(value);
  return [
    "<superagent-reply-voice>",
    "Apply this voice only to prose addressed to the operator. Use their language. Separate verified facts from inference. Task formats, role instructions, permissions and workflows are unchanged.",
    dimensions.concept[style.concept], dimensions.tone[style.tone], dimensions.register[style.register], dimensions.detail[style.detail],
    dimensions.structure[style.structure], dimensions.emoji[style.emoji],
    "</superagent-reply-voice>",
  ].filter(Boolean).join("\n");
}
