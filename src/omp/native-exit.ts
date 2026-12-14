import { SESSION_ACTIVATION_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import { visitNativeJournal } from "./native-journal";

export type NativeExit = {
  readonly pid: number;
  readonly sessionId: string;
  readonly sessionFile: string;
  readonly nativeActivationId: string;
  readonly journalCheckpoint: { readonly activationId: string; readonly leafId: string | null } | null;
  readonly nativeDrainComplete: boolean;
};

/** Verify the reaped writer's SDK journal separately from a flushed shutdown checkpoint. */
export async function verifyNativeExit(exit: NativeExit) {
  const checkpoint = exit.journalCheckpoint;
  let activationId: string | undefined;
  let leafFound = checkpoint?.leafId === null;
  const valid = await visitNativeJournal(exit.sessionFile, exit.sessionId, entry => {
    if (entry.type === "custom" && entry.customType === SESSION_ACTIVATION_CUSTOM_TYPE) activationId = entry.id;
    if (checkpoint && entry.id === checkpoint.leafId) leafFound = true;
  });
  const persisted = valid && !!exit.nativeActivationId && activationId === exit.nativeActivationId;
  return { persisted, observationsFlushed: persisted
    && exit.nativeDrainComplete && !!checkpoint && activationId === checkpoint.activationId && leafFound };
}
