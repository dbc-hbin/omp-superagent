import { untilAborted } from "@oh-my-pi/pi-utils";
import { authorizeRoute, type Config } from "../config/config";
import { physicalRoute, physicalRouteKey, routeKey, type HistoryPlatform, type Inbound, type Messenger, type Route, type StorePort } from "../contracts";
import { DeliveryError } from "../messaging/delivery";
import { compareMessageIds } from "../routing/message-order";

const discordCatchupMissing = "missing";
const orderedHistoryKey = "messenger:ordered-history";

interface HistoryCursor { readonly route: Route; readonly cursor: string }
interface OrderedHistoryPlan { readonly sequence: number; readonly remaining: readonly HistoryCursor[] }

function catchupBoundaryKey(route: Route): string | null {
  return route.platform === "discord" || route.platform === "slack"
    ? `${route.platform}:catchup-boundary:${physicalRouteKey(route)}` : null;
}

/** Persisted recovery for Gateway-ordered history gaps; the Gateway owns retries and event ordering. */
export class MessengerHistory {
  constructor(
    private readonly config: Config,
    private readonly store: Pick<StorePort, "getMeta" | "setMeta" | "completeHistoryBoundary">,
    private readonly fetchAfter: Messenger["fetchAfter"],
    private readonly accept: (input: Inbound) => Promise<void>,
    private readonly signal: AbortSignal,
    private readonly report: (error: unknown) => void,
  ) {}

  remember(input: Inbound): void {
    const identity = this.rememberRoute(input.route);
    if (input.messageId === null) return;
    const cursor = `cursor:${identity}`;
    const previous = this.store.getMeta(cursor);
    const order = compareMessageIds(input.route.platform, input.messageId, previous ?? input.messageId);
    if (order !== null && (!previous || order > 0)) this.store.setMeta(cursor, input.messageId);
  }

  rememberRoute(route: Route): string {
    const physical = physicalRoute(route);
    const identity = routeKey(physical);
    const routes = this.knownRoutes();
    if (!routes.some(known => physicalRouteKey(known) === identity)) {
      routes.push(physical);
      this.store.setMeta("messenger:routes", JSON.stringify(routes));
    }
    return identity;
  }

  private knownRoutes(): Route[] {
    const stored = this.store.getMeta("messenger:routes");
    if (stored !== null) return JSON.parse(stored) as Route[];
    // Existing Discord ledgers retain their exact physical keys and cursors.
    const routes = JSON.parse(this.store.getMeta("discord:routes") ?? "[]") as Route[];
    for (const route of routes) {
      if (route.platform !== "discord") throw new Error("Invalid legacy Discord route metadata");
    }
    this.store.setMeta("messenger:routes", JSON.stringify(routes));
    return routes;
  }

  reserve(platform?: HistoryPlatform): HistoryCursor[] {
    return this.knownRoutes().flatMap(route => {
      if (platform !== undefined && route.platform !== platform) return [];
      const boundaryKey = catchupBoundaryKey(route);
      const boundary = boundaryKey ? this.store.getMeta(boundaryKey) || null : null;
      if (boundary === discordCatchupMissing) return [];
      try { if (!authorizeRoute(this.config, route)) throw new Error("Unauthorized messenger route"); }
      catch { this.report(new Error("Skipping a stored messenger cursor whose authorization was revoked")); return []; }
      const latest = this.store.getMeta(`cursor:${physicalRouteKey(route)}`) || null;
      const cursor = boundary ?? latest;
      if (cursor === null) return [];
      const order = latest === null ? null : compareMessageIds(route.platform, cursor, latest);
      if (order === null || order > 0) {
        this.report(new Error("Skipping an unsupported or inconsistent stored messenger cursor"));
        return [];
      }
      // Pin the oldest boundary before I/O, independently of advances by
      // ordered Gateway replay, live intake, or an overlapping scan.
      if (boundaryKey && boundary === null) this.store.setMeta(boundaryKey, cursor);
      return [{ route: physicalRoute(route), cursor }];
    });
  }

  private async read({ route, cursor }: HistoryCursor, sequence: number): Promise<boolean> {
    const boundaryKey = catchupBoundaryKey(route);
    const latestKey = `cursor:${physicalRouteKey(route)}`;
    const latestBeforeScan = boundaryKey ? this.store.getMeta(latestKey) : null;
    const history = await untilAborted(this.signal, () => this.fetchAfter(route, cursor, sequence));
    this.signal.throwIfAborted();
    if (history === null) {
      // A missing Discord destination cannot be reused. Other platforms
      // returning null own recovery in their streaming adapter.
      if (route.platform === "discord" && boundaryKey && this.store.getMeta(boundaryKey) === cursor) {
        this.store.setMeta(boundaryKey, discordCatchupMissing);
      }
      return false;
    }
    const ordered = history.map(input => {
      if (physicalRouteKey(input.route) !== physicalRouteKey(route)) throw new Error("Catchup crossed conversation routes");
      if (input.messageId === null) throw new Error("Catchup returned an event without a real message ID");
      const order = compareMessageIds(route.platform, input.messageId, cursor);
      if (order === null) throw new Error("Catchup returned an unsupported platform message ID");
      return { input, messageId: input.messageId, order };
    }).filter(item => item.order > 0).sort((left, right) => {
      const order = compareMessageIds(route.platform, left.messageId, right.messageId);
      if (order === null) throw new Error("Catchup cannot order unsupported platform message IDs");
      return order;
    });
    for (const { input } of ordered) {
      this.signal.throwIfAborted();
      await this.accept(input);
    }
    const latest = boundaryKey ? this.store.getMeta(latestKey) : null;
    // Retain the oldest pin if intake advanced beyond the bounded read.
    return latest !== null && (latest === latestBeforeScan || latest === ordered.at(-1)?.messageId);
  }

  async recover(sequence: number, platform?: HistoryPlatform): Promise<void> {
    this.signal.throwIfAborted();
    const saved = this.store.getMeta(orderedHistoryKey);
    const previous = saved === null ? null : JSON.parse(saved) as OrderedHistoryPlan;
    const plan: OrderedHistoryPlan = previous?.sequence === sequence ? previous
      : { sequence, remaining: this.reserve(platform) };
    const remaining = [...plan.remaining];
    const persist = () => this.store.setMeta(orderedHistoryKey, JSON.stringify({ sequence, remaining }));
    persist();
    let failed = false;
    let retryAfterMs = 0;
    for (const entry of plan.remaining) {
      this.signal.throwIfAborted();
      try {
        if (authorizeRoute(this.config, entry.route)) {
          const complete = await this.read(entry, sequence);
          const boundaryKey = catchupBoundaryKey(entry.route);
          if (complete && boundaryKey) this.store.completeHistoryBoundary(boundaryKey, entry.cursor, String(sequence));
        }
      } catch (error) {
        this.signal.throwIfAborted();
        failed = true;
        if (error instanceof DeliveryError && error.retryAfterMs !== undefined && Number.isFinite(error.retryAfterMs)) {
          retryAfterMs = Math.max(retryAfterMs, error.retryAfterMs);
        }
        this.report(error instanceof Error ? error : new Error("Messenger history recovery failed", { cause: error }));
        continue;
      }
      remaining.splice(remaining.indexOf(entry), 1);
      persist();
    }
    // An unresolved receipt keeps this gap in its original inbox position.
    // A replacement HEAD can only resume this plan, not sweep healthy routes.
    if (failed) throw new DeliveryError("Ordered messenger history is unfinished", "uncertain", retryAfterMs);
  }
}
