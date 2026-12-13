import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { chmodSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { DiscordPurposeRequest, GatewayRestartRecord, GatewayRestartRequest, Inbound, Route } from "../../../src/contracts";
import { physicalRouteKey, routeKey } from "../../../src/contracts";
import { authorizeDiscordPurpose } from "../../../src/messaging/discord-context";
import { DeliveryError } from "../../../src/messaging/delivery";
import { telegramCommandBlocked } from "../../../src/messaging/messenger-commands";
import type { GatewayEvent, GatewayReceipt, QueuedEvent } from "../../../src/gateway/gateway-wire";

interface TelegramRedelivery {
  readonly addressedElsewhere: boolean;
  readonly legacy: { readonly text: string; readonly routingText: string } | null;
}

interface EventRow {
  readonly sequence: number;
  readonly data: string;
  readonly attempted_at: number | null;
}

// Both writers use the same schema, migration and recovery SQL.
const sql = (file: string) => readFileSync(new URL(`../../../gateway/src/store/${file}.sql`, import.meta.url), "utf8");
const recoveryRank = sql("ingress/recovery_rank").replaceAll("{whitespace}", sql("ingress/recovery_whitespace").trim());
const schema = sql("schema");
const addAttemptedAt = sql("ingress/add_attempted_at");
const upgradeRecovery = sql("ingress/recovery_upgrade").replaceAll("{rank}", recoveryRank);
const nextEvent = sql("ingress/recovery_next").replaceAll("{rank}", recoveryRank);

function decodeEvent(row: EventRow): QueuedEvent {
  const event: GatewayEvent = JSON.parse(row.data);
  return { sequence: row.sequence, event, ...(event.kind === "answer" && row.attempted_at !== null ? { reconciliation: true as const } : {}) };
}

function isMessageEvent(event: GatewayEvent): event is Extract<GatewayEvent, { input: Inbound }> {
  return event.kind === "message" || event.kind === "discord-peer-message" || event.kind === "discord-name-message";
}

function identity(event: GatewayEvent): unknown {
  if (!isMessageEvent(event)) return event;
  const { receivedAt: _, reply: _reply, unresolvedReply: _unresolved, discordContext: _context, routingText: _routingText, ...input } = event.input;
  return { kind: event.kind, input: { ...input, attachments: input.attachments.map(file => {
    let location = file.url;
    try {
      const url = new URL(location);
      if (input.route.platform === "discord" && url.protocol === "https:" &&
          ["cdn.discordapp.com", "media.discordapp.net"].includes(url.hostname)) {
        for (const key of ["ex", "is", "hm"]) url.searchParams.delete(key);
        url.searchParams.sort();
        location = url.href;
      }
    } catch { /* Adapter-owned non-URL references remain exact. */ }
    const { voice: _voice, durationSeconds: _duration, ...download } = file;
    return { ...download, url: location };
  }).sort((a, b) => a.id.localeCompare(b.id)) } };
}

/** A separate lifetime lock; never impersonates the head Store writer. */
export class GatewayStore {
  private readonly lock: Database;
  private readonly db: Database;
  private closed = false;

  constructor(stateDir: string) {
    const path = join(stateDir, "coordination.sqlite");
    this.lock = new Database(`${path}.gateway-lock`, { create: true, strict: true });
    let database: Database | undefined;
    try {
      this.lock.run("PRAGMA busy_timeout = 100");
      this.lock.run("BEGIN EXCLUSIVE");
      this.db = database = new Database(path, { create: true, strict: true });
      this.db.run("PRAGMA busy_timeout = 5000");
      this.db.run("PRAGMA journal_mode = WAL");
      this.db.run("PRAGMA synchronous = FULL");
      this.db.run(schema);
      const columns = this.db.query("PRAGMA table_info(gateway_events)").all() as Array<{ name: string }>;
      this.db.transaction(() => {
        if (!columns.some(column => column.name === "attempted_at")) {
          this.db.run(addAttemptedAt);
        }
        this.db.run(upgradeRecovery);
      }).immediate();
      chmodSync(path, 0o600);
      chmodSync(`${path}.gateway-lock`, 0o600);
    } catch (error) {
      database?.close(true);
      this.lock.close(true);
      throw error;
    }
  }

  getMeta(key: string): string | null {
    return (this.db.query("SELECT value FROM metadata WHERE key = ?").get(key) as { value: string } | null)?.value ?? null;
  }
  setMeta(key: string, value: string): void {
    this.db.query("INSERT INTO metadata VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(key, value);
  }

  validateDiscordPurpose(request: DiscordPurposeRequest): void {
    if (this.getMeta(`user-source:${request.sourceId}`) !== "true")
      throw new DeliveryError("Discord purpose requires an original received owner source", "rejected");
    const row = this.db.query("SELECT data,state FROM inputs WHERE id=?").get(request.sourceId) as {
      data: string; state: string;
    } | null;
    if (!row || row.state === "cancelled")
      throw new DeliveryError("Discord purpose requires an original received owner source", "rejected");
    const source: Inbound = JSON.parse(row.data);
    if (source.id !== request.sourceId) throw new DeliveryError("Discord purpose source identity mismatch", "rejected");
    authorizeDiscordPurpose(source.route, request.route);
  }

  getRestart(requestId?: string): GatewayRestartRecord | null {
    const value = this.getMeta(requestId === undefined ? "gateway:restart" : `gateway:restart:${requestId}`);
    return value === null ? null : JSON.parse(value) as GatewayRestartRecord;
  }

  /** Read only the head's durable authorized source and its delivered ACK. */
  validateRestart(request: GatewayRestartRequest): Inbound {
    const reject = () => new DeliveryError("Gateway restart requires its original completed owner command and sent acknowledgement", "rejected");
    if (this.getMeta(`user-source:${request.inputId}`) !== "true") throw reject();
    const row = this.db.query("SELECT data,target,state FROM inputs WHERE id=?").get(request.inputId) as {
      data: string; target: string | null; state: string;
    } | null;
    if (!row || row.target !== "main" || row.state !== "done") throw reject();
    const input = JSON.parse(row.data) as Inbound;
    if (input.id !== request.inputId || input.text.trim() !== "/restart" || telegramCommandBlocked(input)) throw reject();
    const ack = this.db.query("SELECT source_id,route,state,remote_id FROM outputs WHERE id=?").get(request.ackOutputId) as {
      source_id: string; route: string; state: string; remote_id: string | null;
    } | null;
    if (!ack || ack.source_id !== input.id || ack.state !== "sent" || !ack.remote_id?.trim()
      || !isDeepStrictEqual(JSON.parse(ack.route), input.route)) throw reject();
    return input;
  }

  setRestart(record: GatewayRestartRecord): void {
    this.db.transaction(() => {
      const previous = this.getRestart(record.requestId);
      const latest = this.getRestart();
      const source = this.getMeta(`gateway:restart-source:${record.inputId}`);
      if (source !== null && source !== record.requestId || previous && (
        previous.inputId !== record.inputId || previous.ackOutputId !== record.ackOutputId
        || previous.gatewayPid !== record.gatewayPid || previous.headPid !== record.headPid
        || previous.sessionId !== record.sessionId || previous.sessionFile !== record.sessionFile)) {
        throw new DeliveryError("Gateway restart identity conflict", "rejected");
      }
      if (!previous) this.validateRestart(record);
      const serialized = JSON.stringify(record);
      this.setMeta(`gateway:restart:${record.requestId}`, serialized);
      // New receipts advance latest; late updates belong only to their own request.
      if (!previous || !latest || latest.requestId === record.requestId) this.setMeta("gateway:restart", serialized);
      this.setMeta(`gateway:restart-source:${record.inputId}`, record.requestId);
    }).immediate();
  }

  admit(event: GatewayEvent): boolean {
    const key = isMessageEvent(event) ? `message:${event.input.id}`
      : event.kind === "answer" ? `answer:${event.approvalId}`
      : event.kind === "restart" ? `restart:${event.requestId}:${event.outcome}`
      : `reconnect:${crypto.randomUUID()}`;
    return this.db.transaction(() => {
      // Repeated unresolved admissions must not grow a reconnect poison queue.
      if (event.kind === "reconnect" && !event.historyRecovery
        && this.db.query("SELECT 1 FROM gateway_events WHERE delivered_at IS NULL AND data = ?")
        .get(JSON.stringify(event))) return false;
      const existing = this.db.query("SELECT data FROM gateway_events WHERE identity = ?").get(key) as { data: string } | null;
      if (existing) {
        if (!isDeepStrictEqual(identity(JSON.parse(existing.data)), identity(event)))
          throw new Error("Gateway ingress identity conflict");
        return false;
      }
      const inserted = this.db.query("INSERT INTO gateway_events(identity,data,received_at) VALUES (?,?,?)")
        .run(key, JSON.stringify(event), Date.now());
      if (event.kind === "reconnect" && event.historyRecovery) this.setMeta("gateway:history-sequence", String(inserted.lastInsertRowid));
      return true;
    }).immediate();
  }

  historyFence(sequence: number, platform: string): number | null {
    const row = this.db.query<{ before: number }, [number, string]>(`
      SELECT COALESCE(json_extract(data,'$.historyBeforeUs'), received_at*1000) AS before
      FROM gateway_events
      WHERE sequence=?1 AND delivered_at IS NULL AND identity LIKE 'reconnect:%'
        AND json_extract(data,'$.historyRecovery')=1
        AND (json_extract(data,'$.historyPlatform') IS NULL OR json_extract(data,'$.historyPlatform')=?2)
    `).get(sequence, platform);
    return row?.before ?? null;
  }

  orderedHistory(route: Route, sequence: number | undefined, history: Inbound[]): Inbound[] {
    return this.db.transaction(() => {
      if (sequence !== undefined && this.historyFence(sequence, route.platform) === null)
        throw new Error("History gap is no longer pending");
      const queued = this.db.query<{ delivered_at: number | null; delivery_error: string | null }, [string]>(
        "SELECT delivered_at,delivery_error FROM gateway_events WHERE identity=?",
      );
      const pending = this.db.query<{ data: string }, []>("SELECT data FROM gateway_events WHERE delivered_at IS NULL AND identity LIKE 'message:%'")
        .all().map(({ data }) => {
          const event: GatewayEvent = JSON.parse(data);
          return isMessageEvent(event) ? event.input : null;
        });
      const physical = physicalRouteKey(route);
      return history.filter(input => {
        if (physicalRouteKey(input.route) !== physical || input.messageId === null)
          throw new Error("History crossed physical routes or lacks a message ID");
        const identity = `message:${input.id}`;
        const exact = queued.get(identity);
        if (exact?.delivered_at === null || exact?.delivery_error === "rejected") return false;
        if (!pending.some(live => live !== null && live.messageId === input.messageId && physicalRouteKey(live.route) === physical)) return true;
        if (sequence !== undefined) {
          const event: GatewayEvent = input.discordPeerBotId !== undefined
            ? { kind: "discord-peer-message", input: { ...input, discordPeerBotId: input.discordPeerBotId }, historyDeferred: true }
            : input.discordNameAddressed
              ? { kind: "discord-name-message", input: { ...input, discordNameAddressed: true }, historyDeferred: true }
              : { kind: "message", input, historyDeferred: true };
          this.db.query("INSERT OR IGNORE INTO gateway_events(identity,data,received_at) VALUES (?,?,?)")
            .run(identity, JSON.stringify(event), Date.now());
        }
        return false;
      });
    }).immediate();
  }

  telegramAdmittedInput(input: Inbound, { addressedElsewhere, legacy }: TelegramRedelivery): boolean {
    if (input.route.platform !== "telegram") throw new Error("Telegram source crossed platform boundary");
    const row = this.db.query<{ data: string }, [string]>("SELECT data FROM gateway_events WHERE identity=?").get(`message:${input.id}`);
    if (!row) return false;
    const old: GatewayEvent = JSON.parse(row.data);
    if (old.kind !== "message" || old.input.receivedAt !== input.receivedAt) throw new Error("Gateway ingress identity conflict");
    const recorded = identity(old);
    const matches = (candidate: Inbound) => isDeepStrictEqual(recorded, identity({ kind: "message", input: candidate }));
    if (!addressedElsewhere && matches(input)) return true;
    if (old.input.telegramProtectedCommand === undefined && old.input.telegramOriginalText === undefined) {
      const { telegramProtectedCommand: _verdict, telegramOriginalText: _raw, ...unmarked } = input;
      if (!addressedElsewhere && old.input.routingText === input.routingText && matches(unmarked)) return true;
      if (legacy && (old.input.routingText === undefined || old.input.routingText === legacy.routingText) &&
          matches({ ...unmarked, ...legacy })) return true;
    }
    throw new Error("Gateway ingress identity conflict");
  }

  next(sequence?: number): QueuedEvent | null {
    const row = sequence === undefined
      ? this.db.query<EventRow, []>(nextEvent).get()
      : this.db.query<EventRow, [number]>(
        "SELECT sequence,data,attempted_at FROM gateway_events WHERE sequence=? AND delivered_at IS NULL",
      ).get(sequence);
    return row ? decodeEvent(row) : null;
  }
  reconciliationEvent(barrier: string): QueuedEvent {
    const row = this.db.query<EventRow, [string]>(`SELECT sequence,data,attempted_at FROM gateway_events
      WHERE delivered_at IS NULL AND identity LIKE 'reconnect:%' AND json_extract(data,'$.barrier')=?`).get(barrier);
    if (!row) throw new Error("Gateway reconciliation event is missing");
    return decodeEvent(row);
  }
  attempt(sequence: number): void {
    this.db.query("UPDATE gateway_events SET attempted_at=COALESCE(attempted_at,?) WHERE sequence=? AND delivered_at IS NULL")
      .run(Date.now(), sequence);
  }
  receipt(sequence: number, outcome: GatewayReceipt): void {
    this.db.query("UPDATE gateway_events SET delivered_at=?,delivery_error=? WHERE sequence=? AND delivered_at IS NULL")
      .run(outcome === "unresolved" ? null : Date.now(), outcome === "accepted" ? null : outcome, sequence);
  }
  hasPendingAnswer(approvalId: string, route: Route): boolean {
    const row = this.db.query("SELECT data FROM gateway_events WHERE identity=? AND delivered_at IS NULL")
      .get(`answer:${approvalId}`) as { data: string } | null;
    if (!row) return false;
    const event: GatewayEvent = JSON.parse(row.data);
    return event.kind === "answer" && routeKey(event.route) === routeKey(route);
  }
  pending(): number {
    return (this.db.query("SELECT COUNT(*) AS count FROM gateway_events WHERE delivered_at IS NULL").get() as { count: number }).count;
  }
  unresolved(): number {
    // This local COUNT query always produces one numeric aggregate row.
    const row = this.db.query("SELECT COUNT(*) AS count FROM gateway_events WHERE delivered_at IS NULL AND delivery_error='unresolved'")
      .get() as { count: number };
    return row.count;
  }

  beginEffect(id: string, operation: string, args: unknown): { fresh: boolean; result: unknown } {
    const serialized = JSON.stringify(args);
    return this.db.transaction(() => {
      const row = this.db.query("SELECT operation,arguments,state,result FROM gateway_effects WHERE id=?").get(id) as {
        operation: string; arguments: string; state: string; result: string | null;
      } | null;
      if (row) {
        if (row.operation !== operation || row.arguments !== serialized) throw new Error("Gateway effect identity conflict");
        return { fresh: false, result: row.result === null
          ? { ok: false, error: "Gateway effect outcome uncertain", certainty: "uncertain" }
          : JSON.parse(row.result) };
      }
      this.db.query("INSERT INTO gateway_effects(id,operation,arguments,state) VALUES (?,?,?,'attempted')").run(id, operation, serialized);
      return { fresh: true, result: null };
    }).immediate();
  }
  finishEffect(id: string, result: unknown): void {
    this.db.query("UPDATE gateway_effects SET state='complete',result=? WHERE id=?").run(JSON.stringify(result), id);
  }
  token(): string {
    const existing = this.getMeta("gateway:token");
    if (existing) return existing;
    const token = createHash("sha256").update(crypto.randomUUID()).update(crypto.randomUUID()).digest("hex");
    this.setMeta("gateway:token", token);
    return token;
  }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close(true);
    this.lock.close(true);
  }
}
