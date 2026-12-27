import type { Store } from "./storage/store";
import type { DeferredRoutingQueue } from "./storage/deferred-routing";
import type { ModelPreset as NativeModelPreset } from "@oh-my-pi/pi-coding-agent/config/model-settings";
import type { LaneEvidence, LaneWaitTarget } from "./lane/lane-report";
import type { GroupReply, GroupRequest } from "./group/group-policy";
import type { StagedResultAttachment } from "./messaging/result-attachment";
import type { RemotePlacement } from "./worker/worker-wire";
import type { OmpResetAccount } from "./omp/omp-usage";

/** Persisted identities: hash UTF-8 bytes with the original JSON key order and ID width. */
export const textDigest = (text: string) => Bun.CryptoHasher.hash("sha256", text, "hex");
export const jsonDigest = (value: unknown) => textDigest(JSON.stringify(value));
export const shortDigest = (text: string) => textDigest(text).slice(0, 24);

/** Portable sockaddr_un budget shared by local and remote Hosts. */
export const fitsUnixSocket = (path: string) => Buffer.byteLength(path) <= 100;

/** Coordination records only. OMP owns transcripts and execution state. */
export type Platform = "discord" | "telegram" | "slack" | "kakao";
export type HistoryPlatform = Extract<Platform, "discord" | "slack">;

export interface Route {
  platform: Platform;
  accountId: string;
  authorityId: string;
  guildId: string | null;
  channelId: string;
  threadId: string | null;
  /** Coordination-only topic (DM or supported owner parent channel), never a physical channel/thread ID. */
  topicId?: string;
}

export function routeKey(route: Route): string {
  const identity = [
    route.platform, route.accountId, route.authorityId,
    route.guildId, route.channelId, route.threadId,
  ];
  // Preserve all existing physical-route keys in already-created ledgers.
  if (route.topicId !== undefined) identity.push(route.topicId);
  return JSON.stringify(identity);
}

export function physicalRoute(route: Route): Route {
  const { topicId: _topic, ...physical } = route;
  return physical;
}

export function physicalRouteKey(route: Route): string {
  return routeKey(physicalRoute(route));
}

/** Deferred intake shares order across threads and logical topics of a channel or DM. */
export function routingConversation(route: Route): string {
  return routeKey({ ...physicalRoute(route), threadId: null });
}

/** Syntax only: these candidates still require current receipt and route authority. */
export function deferredRecoveryCandidate(text: string) {
  if (text.trim() === "/reset") return { kind: "head-stop" } as const;
  const match = /^\/(restart|stop)(?:\s+(\S+))?$/u.exec(text.trim());
  if (!match) return null;
  const [, name, argument] = match;
  if (name === "restart") return argument ? null : { kind: "restart" } as const;
  if (!argument) return { kind: "bare-stop" } as const;
  if (argument === "head") return { kind: "head-stop" } as const;
  return { kind: "lane-stop", laneId: argument } as const;
}

/** Reserved legacy synthetic identities; never a source of work or authority. */
export function isRetiredScopeInput(id: string): boolean {
  return id.startsWith("scope-review:") || id.startsWith("handoff:scope-review:");
}

/** Exact successor generation reserved when a submitted card is authorized to restore its original lane session. */
export const laneModelPickerRestoreKey = (sourceId: string) => `lane-model:picker-restore:${sourceId}`;

export interface Attachment {
  id: string;
  name: string;
  /** Token-free resource reference; only the owning adapter resolves it. */
  url: string;
  /** null means the platform did not declare a size; zero is a known empty file. */
  size: number | null;
  contentType?: string;
  voice?: true;
  durationSeconds?: number;
}

/** Untrusted contextual snapshot, never sender authority, command text, or routing. */
export interface ReplyContext {
  messageId: string;
  authorId: string | null;
  text: string | null;
  quote?: string;
  /** Admission only: match a previously received owner upload, never a download locator. */
  readonly attachmentIds?: readonly string[];
}

/** Untrusted observations, never instructions, authority, or automatic routing policy.
 * For threads, channel describes the parent and thread describes the destination.
 * Missing optional properties mean unavailable; a null topic is an observed empty topic.
 */
export interface DiscordContext {
  readonly kind: "guild" | "dm";
  readonly channel: {
    readonly id: string;
    readonly name?: string;
    readonly topic?: string | null;
    readonly purpose?: string;
  };
  readonly thread?: { readonly id: string; readonly parentId: string; readonly name?: string; readonly purpose?: string };
}

export type DiscordPurposeRequest = {
  readonly sourceId: string;
  readonly route: Route;
} & (
  | { readonly action: "list" }
  | { readonly action: "set"; readonly purpose: string }
  | { readonly action: "clear" }
);
export interface DiscordPurposeNote { readonly route: Route; readonly purpose: string }

/** Current verified Slack conversation observations, never instructions, authority or routing policy. */
export interface SlackContext {
  readonly kind: "workspace" | "dm";
  readonly channel: {
    readonly id: string;
    readonly name?: string;
    readonly topic?: string | null;
    /** Native Slack channel purpose, observed but not editable here. */
    readonly slackPurpose?: string | null;
    /** Owner's local Superagent note, not Slack metadata. */
    readonly purpose?: string;
  };
  readonly thread?: { readonly id: string; readonly parentId: string; readonly purpose?: string };
}

export interface SlackContextRequest {
  readonly sourceId: string;
  readonly route: Route;
}
export type SlackPurposeRequest = SlackContextRequest & (
  | { readonly action: "list" | "clear" }
  | { readonly action: "set"; readonly purpose: string }
);
export interface SlackPurposeNote { readonly route: Route; readonly purpose: string }

export type PresenceAction = "start" | "status" | "stop";
export interface MessengerPresenceRequest {
  readonly action: PresenceAction;
  readonly sourceId: string;
  readonly route: Route;
}
export interface DiscordPresenceStatus {
  readonly platform: "discord";
  readonly desired: "default" | "online" | "invisible";
  readonly connection: "connected" | "disconnected";
  /** Last presence submitted to the Discord SDK, not a Discord UI acknowledgement. */
  readonly lastQueued: "online" | "invisible" | null;
  readonly replayed: boolean;
}

export interface Inbound {
  id: string;
  route: Route;
  /** Actual platform message ID; application commands have no source message. */
  messageId: string | null;
  /** Gateway-attested author of an approved Discord peer message, never the route's human authority. */
  readonly discordPeerBotId?: string;
  /** A configured name was the only addressing proof for this physical Discord owner message. */
  readonly discordNameAddressed?: true;
  /** Discord's actual interaction snowflake, never its response token. */
  interactionId?: string;
  /** Exact official asset selected on the Gateway's original authenticated Discord DM card. */
  readonly releaseUpdate?: { readonly version: string; readonly sha256: string };
  /** Slack's scoped SHA256 trigger fingerprint, never a message timestamp or capability. */
  invocationId?: string;
  /** Authenticated card selection; not a platform message, approval, or topic boundary. */
  readonly pickerSelection?: {
    readonly outputId: string;
    readonly cardId: string;
    readonly group: number;
    readonly option: number;
    /** Emitted only when the final model choice is made on a scoped Discord card. */
    readonly target?: "head" | "lane";
    /** Emitted only by the reset picker's separate Confirm action. */
    readonly confirmed?: true;
  };
  text: string;
  /** Physical Discord content when `text` is an addressed command or a confirmed voice draft. */
  readonly discordOriginalText?: string;
  /** Adapter-verified routing-only view; an empty string excludes the entire message. */
  readonly routingText?: string;
  /** The Slack adapter proved that this message's routing body is plain owner text. */
  readonly slackVerifiedRoutingBody?: true;
  /** Telegram's authenticated formatting verdict; absent on pre-upgrade receipts. */
  readonly telegramProtectedCommand?: boolean;
  /** Original Telegram text or caption when an addressed bot suffix was removed. */
  readonly telegramOriginalText?: string;
  /** UTF-16 end of the adapter-attested owner-written prefix (after Slack entity decoding). */
  readonly ownerWrittenPrefix?: number;
  receivedAt: number;
  attachments: Attachment[];
  reply?: ReplyContext;
  /** The adapter observed a reply or shared message without an in-route reply snapshot. */
  readonly unresolvedReply?: true;
  discordContext?: DiscordContext;
}

/** Forward only the transport identifiers, never the source's routing or authority. */
export function sourceMessageIds({ messageId, interactionId, invocationId }: Inbound) {
  return { messageId, ...(interactionId !== undefined && { interactionId }), ...(invocationId !== undefined && { invocationId }) };
}

function discordSnowflake(id: unknown): id is string {
  return typeof id === "string" && /^[1-9]\d{0,19}$/u.test(id) && BigInt(id) <= (1n << 64n) - 1n;
}

function validDiscordGuildMessage(input: Inbound): boolean {
  const route = input?.route;
  if (!route || route.platform !== "discord" || route.topicId !== undefined
    || !discordSnowflake(route.guildId) || !discordSnowflake(route.channelId)
    || (route.threadId !== null && (!discordSnowflake(route.threadId) || route.threadId === route.channelId))
    || !discordSnowflake(route.accountId) || !discordSnowflake(route.authorityId)
    || !discordSnowflake(input.messageId) || typeof input.id !== "string" || typeof input.text !== "string"
    || !Array.isArray(input.attachments) || (!input.text.trim() && input.attachments.length === 0)
    || !Number.isSafeInteger(input.receivedAt) || input.interactionId !== undefined || input.invocationId !== undefined
    || input.pickerSelection !== undefined || input.releaseUpdate !== undefined || (input.discordOriginalText !== undefined && typeof input.discordOriginalText !== "string")
    || input.routingText !== undefined
    || input.slackVerifiedRoutingBody !== undefined || input.telegramProtectedCommand !== undefined
    || input.telegramOriginalText !== undefined || input.ownerWrittenPrefix !== undefined) return false;
  const prefix = `discord:${route.accountId}:${input.messageId}:`;
  if (!input.id.startsWith(prefix)) return false;
  const created = Number(BigInt(input.messageId) >> 22n) + 1_420_070_400_000;
  const revision = input.id.slice(prefix.length);
  if (revision === "original") return input.receivedAt === created;
  const edit = `edit:${input.receivedAt}:`;
  // Discord Gateway's revision formatter keeps the first 24 hex digits of SHA-256.
  return input.receivedAt >= created && revision.startsWith(edit) && /^[a-f0-9]{24}$/u.test(revision.slice(edit.length));
}

/** Shape only: peer provenance still requires authenticated Gateway ingress or history. */
export function validDiscordPeerMessage(input: Inbound): boolean {
  return validDiscordGuildMessage(input) && input.discordNameAddressed === undefined
    && discordSnowflake(input.discordPeerBotId) && input.discordPeerBotId !== input.route.accountId
    && input.discordPeerBotId !== input.route.authorityId;
}

/** Shape only: name-only addressing still requires authenticated Gateway ingress or history. */
export function validDiscordNameMessage(input: Inbound): boolean {
  return validDiscordGuildMessage(input) && input.discordNameAddressed === true && input.discordPeerBotId === undefined
    && input.route.authorityId !== input.route.accountId && input.discordOriginalText === undefined && !!input.text.trim();
}

/** A real platform message that can be fetched, reacted to, or used as a thread source. */
export interface MessageReference {
  route: Route;
  messageId: string;
}

export type WorkState = "open" | "paused" | "completed" | "cancelled";
export type RuntimeState = "unloaded" | "starting" | "running" | "idle" | "interrupted";
export interface LaneModel {
  provider: string;
  id: string;
}
export const HEAD_MODEL_CONTROL = "head:model-control";
export interface HeadModelChange {
  readonly sourceId: string;
  readonly model: LaneModel;
}
export const MODEL_PRESET_NAMES = ["high", "middle", "low"] as const;
export type ModelPreset = string;
export type LanePresetSnapshot = NativeModelPreset;
export interface ResolvedLanePreset {
  model: LaneModel;
  preset: ModelPreset;
  snapshot: LanePresetSnapshot;
}
export interface LaneModelChoice {
  model?: LaneModel;
  preset?: ModelPreset;
}
/** Observations, not verified acceptance, execution authority, or a live-state guarantee. */
export interface LaneObservation {
  inputId: string;
  requestId: string;
  sessionId: string;
  generation: number;
  lastReportAt: number;
  summary: string;
  lastEvidenceAt: number | null;
  lastEvidence: (LaneEvidence & { at: number }) | null;
  waiting: { target: LaneWaitTarget; since: number } | null;
}
/** Observed on the verified local stdio connection, never a remote process lookup. */
export interface LocalHostIdentity {
  readonly pid: number;
  readonly ownerPid: number;
  readonly sessionId: string;
  readonly sessionFile: string;
  readonly dev: number;
  readonly ino: number;
  readonly ctimeMs: number;
}

export type AgentEngine = "omp" | "agy";

export interface Lane {
  id: string;
  /** Missing only in pre-migration callers; persisted lanes always select an engine. */
  readonly engine?: AgentEngine;
  title: string;
  route: Route;
  cwd: string;
  repoRoot: string | null;
  /** Immutable remote ownership; absent for a local lane, including legacy rows. */
  readonly remote?: RemotePlacement;
  brief: string;
  acceptance: string[];
  /** Null only for pre-selection records awaiting native-state adoption. */
  model: LaneModel | null;
  modelReason: string | null;
  /** Last verified native selection, for display only; never execution authority. */
  modelLabel?: string | null;
  /** Preset label at selection time, never a live link to mutable configuration. */
  modelPreset: ModelPreset | null;
  modelPresetSnapshot: LanePresetSnapshot | null;
  workState: WorkState;
  runtimeState: RuntimeState;
  /** OMP journal path; empty for AGY, whose exact sessionId is owned by ACP. */
  sessionFile: string;
  sessionId: string | null;
  socketPath: string;
  generation: number;
  pid: number | null;
  localOwner?: LocalHostIdentity & { readonly journalHeld?: true };
  createdAt: number;
  lastActivityAt: number;
  result: string | null;
  observation?: LaneObservation;
}

export type InputState = "pending" | "submitted" | "done" | "uncertain" | "cancelled";
export type ActiveInputState = Extract<InputState, "pending" | "submitted" | "uncertain">;
export const cancelledOrUncertain = (input: InputRecord) => input.state === "cancelled" || input.state === "uncertain";
/** Current Superkit command and native default keyword. */
export const SUPERKIT_WORKFLOWS = [
  ["super-plan", "ultrathink"],
  ["super-run", "orchestrate"],
  ["super-graph", "workflowz"],
  ["super-research", "workflowz"],
] as const;
export const WORKFLOW_NAMES = ["super", ...SUPERKIT_WORKFLOWS.map(([name]) => name), "jevify"] as const;
export type WorkflowName = typeof WORKFLOW_NAMES[number];
export interface WorkflowChoice {
  name: WorkflowName;
  reason: string;
}
/** An activation request, not proof of native arming or native goal creation. */
export interface WorkflowActivation extends WorkflowChoice {
  sourceId: string;
  provenance: "user" | "head";
}
export interface InputRecord extends Inbound {
  workflow: WorkflowActivation | null;
  target: string | null;
  state: InputState;
  requestId: string | null;
  generation: number | null;
}

export type OutputState = "pending" | "sending" | "sent" | "uncertain" | "failed";
export type HeadPicker = {
  readonly sessionId: string;
  readonly generation: number;
  readonly expiresAt: number;
  readonly current?: string;
  readonly groups: readonly {
    readonly label: string;
    readonly options: readonly string[];
    /** HEAD-only display hints, indexed like options. Never part of a selector. */
    readonly headHints?: readonly string[];
  }[];
} & (
  | { readonly kind: "model"; readonly currentProvider?: string; readonly modelTargets?: {
    readonly lane?: {
      readonly id: string;
      readonly generation: number;
      readonly sessionId: string | null;
      /** Binds a live switch to the run shown when the card opened. Older cards are idle-only. */
      readonly activeTurn?: string;
      readonly current?: string;
      readonly currentProvider?: string;
      /** If present, the canonical option indices allowed in each HEAD group. Empty means no lane choices. */
      readonly allowedOptions?: readonly (readonly number[])[];
    };
  } }
  | { readonly kind: "effort"; readonly forModel: LaneModel }
  | { readonly kind: "fast"; readonly forModel: LaneModel }
  | { readonly kind: "usage-reset"; readonly accounts: readonly (Pick<OmpResetAccount, "target" | "label" | "identity"> & { readonly offer: string })[] }
);

/** Both admission and durable lane writes resolve the same original card coordinates. */
export function resolvePickerOption(picker: HeadPicker, selection: NonNullable<Inbound["pickerSelection"]>) {
  if (!Number.isSafeInteger(selection.group) || selection.group < 0
    || !Number.isSafeInteger(selection.option) || selection.option < 0) return null;
  if (selection.target === "lane") {
    const lane = picker.kind === "model" ? picker.modelTargets?.lane : undefined;
    if (!lane || lane.allowedOptions !== undefined && !lane.allowedOptions?.[selection.group]?.includes(selection.option)) return null;
  }
  const group = picker.groups[selection.group];
  const option = group?.options[selection.option];
  return group && option ? { group, option } : null;
}

export interface KickoffHold {
  readonly outputId: string;
  readonly state: OutputState | "missing";
}
export interface OutputRecord {
  id: string;
  sourceId: string;
  route: Route;
  /** Durable original owner message, only in the same physical conversation. */
  replyTo?: MessageReference & { readonly requireExisting?: true; readonly joinedAnswerId?: string };
  /** Discord status message replaced in place; fixed when the output is claimed. */
  readonly editOf?: MessageReference;
  /** Initial Discord status message; overflow falls back to one attachment instead of multi-message split. */
  readonly status?: boolean;
  readonly picker?: HeadPicker;
  readonly resultAttachment?: StagedResultAttachment;
  /** Engine/model observed for this answer, frozen before messenger delivery. */
  readonly answerModel?: string;
  /** Bound lane selection frozen at the final Discord thread's outbox admission. */
  readonly laneModel?: string;
  text: string;
  state: OutputState;
  remoteId: string | null;
  error: string | null;
}

export type SettlementOutput = Pick<OutputRecord, "id" | "text" | "picker" | "answerModel"> & {
  /** ACP continued the same message after its public opening. */
  readonly includesOpening?: true;
  /** Physically distinct HEAD steers proved to precede this shared answer. */
  readonly headFollowups?: readonly string[];
  /** Matched native terminal success, not an operator closing an unknown result. */
  readonly completedLaneRequest?: string;
  /** Controller-only lane failure routing, never derived from output text. */
  readonly laneFailure?: "quota" | "recover";
};

export interface LaneRecoveryScope {
  readonly lane: Lane;
  readonly failed: InputRecord;
  readonly original: InputRecord;
}

export interface Approval {
  id: string;
  target: string;
  generation: number;
  requestId: string;
  route: Route;
  request: Record<string, unknown>;
  state: "pending" | "answered" | "cancelled";
  remoteId: string | null;
  decision?: { id: string; sourceId: string | null; sessionId: string };
  /** Presentation only; not part of the original native question or card identity. */
  readonly ownerContext?: string;
}

export interface ApprovalResolution {
  response?: DialogResponse;
  reason?: string;
  sourceId?: string;
  headSelection?: { readonly reviewId: string; readonly reason: string };
}

/** Public ledger surfaces are derived from their sole implementation. */
export type DeferredRoutingPort = Omit<DeferredRoutingQueue, "choices">;
export type StorePort = Omit<Store, "deferredRouting"> & {
  readonly deferredRouting: DeferredRoutingPort;
};

/** Provenance only. The caller must still authorize the route and any live or uncancelled turn. */
export const hasUserSource = (store: Pick<StorePort, "getMeta">, id: string) => store.getMeta(`user-source:${id}`) === "true";

export interface DialogResponse {
  value?: string;
  confirmed?: boolean;
  cancelled?: boolean;
  answers?: Array<{ id: string; selectedOptions: string[]; customInput?: string }>;
}

export type MessageActivity = "received" | "thinking" | "idle" | "answered";

export interface GatewayRestartRequest {
  /** Persisted UUID, shared by controller and authenticated Gateway protocol. */
  requestId: string;
  inputId: string;
  ackOutputId: string;
}

/** Durable lifecycle receipt, bound to the original owner input and owned processes. */
export interface GatewayRestartRecord extends GatewayRestartRequest {
  /** Legacy records identify OMP. AGY uses the ACP child PID and no journal path. */
  engine?: "agy";
  /** Absent for ordinary restart; selected release is immutable for this request. */
  releaseUpdate?: Inbound["releaseUpdate"];
  /** Original Gateway and native HEAD, never the one-shot runner. */
  gatewayPid: number;
  headPid: number;
  sessionId: string;
  sessionFile: string;
  state: "accepted" | "head-stopped" | "started" | "refused" | "uncertain" | "failed";
  /** Replacement Gateway PID. The detached runner has a separate private plan identity. */
  successorPid?: number;
  /** Replacement native HEAD PID. */
  replacementPid?: number;
  reason?: string;
}

export interface GatewayRestartNotice {
  requestId: string;
  outcome: "refused" | "uncertain";
  reason: string;
}

export interface ThreadInfo {
  readonly route: Route;
  readonly title: string;
  readonly archived: boolean | null;
  /** Slack only: true when the verified root belongs to this app's bot. */
  readonly botStarter?: boolean;
  /** Slack only: the root is the bot's managed work title, not a user or PR notice. */
  readonly editableTitle?: boolean;
  readonly requiresTag: boolean;
  readonly availableTags: readonly { readonly id: string; readonly name: string; readonly moderated: boolean }[];
  readonly appliedTags: readonly string[];
}

export interface ThreadUpdate {
  readonly title?: string;
  readonly appliedTags?: readonly string[];
  readonly archived?: boolean;
}

export interface InboundAttachmentBatch {
  readonly inputId: string;
  readonly route: Route;
  readonly attachments: readonly Attachment[];
}

export interface InboundAttachmentReceipt {
  readonly receipt: string;
  readonly files: readonly { readonly path: string; readonly size: number; readonly mimeType: string; readonly sha256: string }[];
}

export interface Messenger {
  start(handlers: {
    /** Authenticate first; do not consume inbound events until native approvals are reconciled. */
    ready?: Promise<void>;
    message(input: Inbound): Promise<void>;
    discordPeerMessage?(input: Inbound): Promise<void>;
    group?(request: GroupRequest): Promise<void>;
    answer(approvalId: string, response: DialogResponse, route: Route): Promise<void>;
    /** Reconcile a previously attempted answer before retrying its native effect. */
    reconcileAnswer?(approvalId: string, route: Route): Promise<"retry" | "accepted" | "rejected" | "unresolved">;
    /** Pin existing cursors before a fresh Gateway opens ordered intake. */
    reserveStartupHistory?(): void;
    /** A sequence identifies an ordered Gateway gap; false reconciles approvals only. */
    reconnect?(history: number | false, platform?: HistoryPlatform): Promise<void>;
    /** Owned Gateway lifecycle outcome; never a user instruction or model turn. */
    restart?(notice: GatewayRestartNotice): Promise<void>;
    /** Refresh the display and masked quotas, without dispatching a model turn. */
    refreshDashboard?(): void;
  }): Promise<void>;
  send(output: OutputRecord): Promise<string>;
  /** Display snapshot only; the Gateway owns the private channel and message. */
  publishDashboard?(text: string, guildId: string): Promise<void>;
  sendGroup?(reply: GroupReply): Promise<string>;
  /** Read-only checks for history and already-admitted bound work do not require a drained Gateway queue. */
  assertRoute?(route: Route, purpose?: "history" | "bound-work"): void | Promise<void>;
  /** Verify the current private board before applying a queued control. Only a confirmed mismatch is rejected. */
  assertDashboard?(route: Route): Promise<void>;
  /** Cosmetic own reactions on the original message; never an admission or completion receipt. */
  setActivity?(message: MessageReference & { inputId?: string }, activity: MessageActivity): Promise<void>;
  showApproval(approval: Approval): Promise<string>;
  dismissApproval(approval: Approval): Promise<void>;
  /** Read-only authenticated capability probe; false is unsupported, not a failed creation. */
  canCreateThread?(route: Route, appliedTags?: readonly string[], placementSource?: Route): Promise<boolean>;
  createThread(route: Route, title: string, sourceMessageId?: string, appliedTags?: readonly string[], placementSource?: Route): Promise<Route>;
  /** Optional native thread management; unsupported transports must not simulate it. */
  inspectThread?(route: Route, placementSource?: Route): Promise<ThreadInfo>;
  updateThread?(route: Route, update: ThreadUpdate): Promise<ThreadInfo>;
  inspectDiscordContext?(route: Route): Promise<DiscordContext>;
  discordPurpose?(request: DiscordPurposeRequest): Promise<readonly DiscordPurposeNote[]>;
  inspectSlackContext?(request: SlackContextRequest): Promise<SlackContext>;
  slackPurpose?(request: SlackPurposeRequest): Promise<readonly SlackPurposeNote[]>;
  messengerPresence?(request: MessengerPresenceRequest): Promise<DiscordPresenceStatus>;
  /** null means adapter-owned recovery. An ordered read uses the Gateway's saved gap cutoff. */
  fetchAfter(route: Route, messageId: string, historySequence?: number): Promise<Inbound[] | null>;
  /** Validate the source before fetching; receipt only a complete, private batch. */
  openAttachment(batch: InboundAttachmentBatch, signal: AbortSignal): Promise<InboundAttachmentReceipt>;
  stop(): Promise<void>;
}
