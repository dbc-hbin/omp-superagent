import { pollFile } from "@oh-my-pi/pi-natives/file-poll";
import type { PresetSyncOutcome } from "../omp/native-presets";

const presetSyncIntervalMs = 120_000;
const presetPollIntervalMs = 500;
const presetSyncDebounceMs = 150;
const presetSyncRetryBaseMs = 100;
const presetSyncRetryMaxMs = 1_600;
const presetSyncMaxRetries = 5;

export interface PresetRoleSyncAdapters {
  readonly syncPresetRoles?: (canWrite: () => boolean) => Promise<void | PresetSyncOutcome>;
  readonly presetRolePaths?: () => Promise<readonly string[]> | readonly string[];
}

export class PresetRoleSync {
  private presetSync?: Promise<void>;
  private stopped = false;
  private nextPresetSync = 0;
  private nextDeferredPresetSync?: number;
  private presetSyncDirty = false;
  private presetWatchDebounce?: NodeJS.Timeout;
  private presetSyncRetryTimer?: NodeJS.Timeout;
  private presetSyncRetryCount = 0;
  private readonly presetWatchers: (() => void)[] = [];

  constructor(private readonly adapters: PresetRoleSyncAdapters, private readonly lifecycle: {
    readonly canWrite: () => boolean;
    readonly report: (error: unknown) => void;
  }) {}

  get pending(): Promise<void> | undefined { return this.presetSync; }
  get pendingWork(): boolean {
    return !!this.adapters.syncPresetRoles && (this.presetSyncDirty || this.presetSync !== undefined
      || this.presetWatchDebounce !== undefined || this.presetSyncRetryTimer !== undefined || this.nextDeferredPresetSync !== undefined);
  }

  initialize(preserveSelection: boolean, gate: {
    readonly canStart: () => boolean;
    readonly canWrite: () => boolean;
  }): Promise<void | PresetSyncOutcome> | undefined {
    if (this.stopped) return;
    this.nextPresetSync = Date.now() + presetSyncIntervalMs;
    if (preserveSelection || !this.adapters.syncPresetRoles || !gate.canStart()) return;
    return this.adapters.syncPresetRoles(() => !this.stopped && gate.canWrite()).catch(this.lifecycle.report);
  }

  async start(): Promise<void> {
    if (this.stopped || !this.adapters.syncPresetRoles) return;
    try {
      const paths = await this.adapters.presetRolePaths?.() ?? [];
      if (this.stopped) return;
      for (const path of new Set(paths)) {
        this.presetWatchers.push(pollFile(path, () => this.queuePresetWatchSync(), presetPollIntervalMs));
      }
    } catch (error) { this.lifecycle.report(error); }
    // Reconcile the gap between the initial read and the native poll baseline.
    this.presetSyncDirty = true;
    this.observe();
    await this.presetSync;
  }

  tick(): void { this.observe(); }

  stop(): void {
    this.stopped = true;
    this.clearPresetSyncRetry();
    if (this.presetWatchDebounce) clearTimeout(this.presetWatchDebounce);
    this.presetWatchDebounce = undefined;
    while (this.presetWatchers.length) {
      try { this.presetWatchers.pop()?.(); } catch {}
    }
  }

  private clearPresetSyncRetry(): void {
    if (this.presetSyncRetryTimer) {
      clearTimeout(this.presetSyncRetryTimer);
      this.presetSyncRetryTimer = undefined;
    }
  }

  private queuePresetWatchSync(): void {
    if (this.stopped) return;
    if (this.presetWatchDebounce) clearTimeout(this.presetWatchDebounce);
    this.presetWatchDebounce = setTimeout(() => {
      this.presetWatchDebounce = undefined;
      if (this.stopped) return;
      this.presetSyncRetryCount = 0;
      this.clearPresetSyncRetry();
      this.presetSyncDirty = true;
      this.observe();
    }, presetSyncDebounceMs);
    this.presetWatchDebounce.unref?.();
  }

  observe(): void {
    const sync = this.adapters.syncPresetRoles;
    const canWrite = () => !this.stopped && this.lifecycle.canWrite();
    if (!sync || this.presetSync || !canWrite()) return;
    const now = Date.now();
    // Native polling owns path changes; a slow reload also observes permission
    // changes and model availability, which need not change mtime/size/inode.
    const duePeriodic = now >= this.nextPresetSync;
    const dueDeferred = this.nextDeferredPresetSync !== undefined && now >= this.nextDeferredPresetSync;
    if (!this.presetSyncDirty && !duePeriodic && !dueDeferred) return;
    this.presetSyncDirty = false;
    this.clearPresetSyncRetry();
    this.nextPresetSync = now + presetSyncIntervalMs;
    if (this.nextDeferredPresetSync !== undefined) this.nextDeferredPresetSync = now + presetSyncIntervalMs;
    let retryable = false;
    this.presetSync = sync(canWrite)
      .then(outcome => {
        if (outcome === "deferred") {
          retryable = true;
          this.nextDeferredPresetSync = Date.now() + presetSyncIntervalMs;
        } else {
          this.presetSyncRetryCount = 0;
          this.nextDeferredPresetSync = undefined;
        }
      })
      .catch(error => {
        retryable = true;
        this.lifecycle.report(error);
      })
      .finally(() => {
        this.presetSync = undefined;
        if (this.stopped) return;
        if (this.presetSyncDirty) {
          this.observe();
        } else if (retryable && this.presetSyncRetryCount < presetSyncMaxRetries) {
          const delay = Math.min(presetSyncRetryBaseMs * 2 ** this.presetSyncRetryCount, presetSyncRetryMaxMs);
          this.presetSyncRetryCount++;
          this.presetSyncRetryTimer = setTimeout(() => {
            this.presetSyncRetryTimer = undefined;
            this.presetSyncDirty = true;
            this.observe();
          }, delay);
          this.presetSyncRetryTimer.unref?.();
        }
      });
  }
}
