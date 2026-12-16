import type { AgentEngine, DialogResponse, GatewayRestartNotice, GatewayRestartRecord, HistoryPlatform, Inbound, Route } from "../contracts";
import type { HeadRotation } from "../runtime/head-rotation";
import type { ManagedSuperkitStatus } from "../omp/managed-super";
import type { GroupRequest } from "../group/group-policy";

export type HeadInitialization = {
  readonly sessionId: string;
  readonly state: "checking" | "running" | "complete" | "blocked" | "failed" | "uncertain";
  readonly requestId?: string;
  /** Durable fence survives a crash during a later startup's checking phase. */
  readonly replayBlocked?: boolean;
  readonly detail: string;
};

export type GatewayStatus = {
  readonly gateway: {
    readonly pid: number;
    readonly ready: boolean;
    readonly admissionReady: boolean;
    readonly pendingEvents: number;
    readonly unresolvedEvents?: number;
    readonly stopping: boolean;
  };
  readonly head: {
    readonly engine?: AgentEngine;
    readonly sessionId?: string;
    readonly pid: number | null;
    readonly ready: boolean;
    readonly connected: boolean;
    /** Verified by this Host's root session at startup, not the next-launch package. */
    readonly loadedSuperkitPath?: string | null;
    readonly socketPath?: string;
    readonly error: string | null;
    readonly initialization?: HeadInitialization;
    readonly rotation?: Pick<HeadRotation, "id" | "replacementSessionId"> & {
      readonly stage: Exclude<HeadRotation["stage"], "sleeping">;
      readonly previousSessionId: string;
    };
    readonly hibernation?: Pick<HeadRotation, "id" | "stage"> & {
      readonly sessionId: string;
    };
  };
  readonly coordinator?: {
    readonly coordinatorPid?: number;
    /** Managed selection for the next local AGY launch, not a session receipt. */
    readonly agySuperkit?: ManagedSuperkitStatus | { error: string };
    readonly ready: boolean;
    readonly engine?: AgentEngine;
    readonly sessionId?: string;
    readonly pid?: number | null;
    readonly busy?: boolean;
  };
  readonly superkit?: ManagedSuperkitStatus;
  readonly restart?: Omit<GatewayRestartRecord, "sessionFile">;
};

export type GatewayEvent =
  | { readonly kind: "dashboard-refresh"; readonly interactionId: string }
  | { readonly kind: "message"; readonly input: Inbound; readonly historyDeferred?: true; readonly resetCommand?: true }
  | { readonly kind: "discord-name-message"; readonly input: Inbound & { readonly discordNameAddressed: true }; readonly historyDeferred?: true }
  | { readonly kind: "discord-peer-message"; readonly input: Inbound & { readonly discordPeerBotId: string }; readonly historyDeferred?: true }
  | { readonly kind: "group"; readonly request: GroupRequest }
  | { readonly kind: "answer"; readonly approvalId: string; readonly response: DialogResponse; readonly route: Route }
  | ({ readonly kind: "restart" } & GatewayRestartNotice)
  | { readonly kind: "reconnect"; readonly barrier?: string; readonly historyRecovery?: true;
      readonly historyPlatform?: HistoryPlatform; readonly historyBeforeUs?: number };
export type GatewayReceipt = "accepted" | "rejected" | "unresolved";
export type QueuedEvent = {
  readonly sequence: number;
  readonly event: GatewayEvent;
  readonly reconciliation?: true;
};
