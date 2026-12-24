import { DurableObject } from "cloudflare:workers";
import type { ApiEnv } from "../env";
import { usageWriteStatements, type UsageRecord } from "../usage-aggregates";
import { pickClubUpstream, type UpstreamRoute, type UpstreamWeights } from "../upstreams";
import type { ParsedUsage, UsageLimits } from "../util/usage";

export type DenyReason = "five_hour_cap" | "weekly_cap";

export interface WindowSnapshot {
  usedMicro: number;
  limitMicro: number;
  startMs: number;
  resetsInMs: number;
}

export interface UsageSnapshot {
  fiveHour: WindowSnapshot;
  weekly: WindowSnapshot;
  pendingMicro: number;
}

export interface AdmitInput {
  requestId: string;
  sessionId: string;
  userId: string;
  apiKeyId: string;
  model: string;
  createdAt: number;
  // Available routes in priority order. Never empty.
  routes: UpstreamRoute[];
  upstreamWeights?: UpstreamWeights;
  // Worst-case cost of the request on a club route.
  reserveMicro: number;
  limits: UsageLimits;
}

export type AdmitResult =
  | { decision: "admit"; route: UpstreamRoute; snapshot: UsageSnapshot }
  | { decision: "deny"; reason: DenyReason; snapshot: UsageSnapshot };

export interface SettleInput {
  requestId: string;
  route: UpstreamRoute;
  usage: ParsedUsage | null;
  // What the user is charged for `usage`, and what it costs the club.
  // Ignored when usage is unknown.
  chargeMicro: number;
  costMicro: number;
  // The club's estimated cost when usage is unknown, for a request the
  // upstream may still bill. Recorded as upstream cost only: the user is not
  // charged for it.
  estimatedCostMicro?: number;
  status: "ok" | "error" | "aborted";
  durationMs: number;
  limits: UsageLimits;
}

const FIVE_HOUR_MS = 5 * 60 * 60 * 1000;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const RESERVATION_TTL_MS = 15 * 60 * 1000;
const SESSION_STICKINESS_MS = 60 * 60 * 1000;
// How long a request that timed out unsettled can still be settled.
const LATE_SETTLEMENT_MS = 24 * 60 * 60 * 1000;
const SYNC_RETRY_MS = 30_000;
// Journal records written to D1 per batch, and batches per sync. Each record
// is five statements, which keeps a sync within D1's per-invocation limit.
const SYNC_BATCH_SIZE = 20;
const SYNC_MAX_BATCHES = 5;

const WINDOW_NAMES = ["five_hour", "weekly"] as const;
export type WindowName = (typeof WINDOW_NAMES)[number];

const windowDurations: Record<WindowName, number> = { five_hour: FIVE_HOUR_MS, weekly: WEEK_MS };

interface WindowRow {
  name: string;
  start_ms: number;
  used_micro: number;
}

interface RequestRow {
  id: string;
  record: string;
  settled: number;
  version: number;
  synced_version: number;
  five_hour_start: number;
  weekly_start: number;
}

/**
 * Per-user usage state: two tumbling cost windows (five hours and a week),
 * reservations for in-flight requests, and per-session route stickiness for
 * prompt-cache affinity.
 *
 * Limits guarantee at least the allowance: a request is admitted while spend
 * plus in-flight reservations is under the limit, so the last request in a
 * window may run over.
 *
 * Windows advance only on traffic: the first admission after a window expires
 * re-anchors it, so an idle user keeps their window until they return. The
 * alarm only sweeps expired state and retries log syncs.
 *
 * Every public method mutates storage synchronously before its first await,
 * so the input gate makes each one atomic.
 *
 * The `requests` table is an outbox, not a history: a row is mirrored to D1,
 * retried until synced, and deleted once it is both settled and synced. Reads
 * are billed per row scanned, so it must stay small.
 */
export class UserUsage extends DurableObject<ApiEnv> {
  private syncing: Promise<void> | undefined;

  constructor(ctx: DurableObjectState, env: ApiEnv) {
    super(ctx, env);
    this.createSchema();
  }

  async admit(input: AdmitInput): Promise<AdmitResult> {
    const result = this.decideAdmission(input);
    await this.syncAlarm();
    // The alarm retries the sync, so admission does not wait on D1.
    void this.syncLogs();
    return result;
  }

  async settle(input: SettleInput): Promise<UsageSnapshot> {
    const result = this.recordSettlement(input);
    await this.syncAlarm();
    await this.syncLogs();
    return result;
  }

  async status(limits: UsageLimits): Promise<UsageSnapshot> {
    const now = Date.now();
    this.sweepReservations(now);
    // Read-only: viewing usage must not start a window.
    const result = this.snapshot(limits, now);
    await this.syncAlarm();
    return result;
  }

  // Clears a window's spend. The next admission starts a fresh window, and
  // late settlements for requests from the cleared window are dropped because
  // they no longer match its start. In-flight reservations still count.
  async reset(window: WindowName, limits: UsageLimits): Promise<UsageSnapshot> {
    this.exec(`DELETE FROM windows WHERE name = ?`, window);
    return this.snapshot(limits, Date.now());
  }

  async alarm(): Promise<void> {
    await this.sweep();
  }

  // Drops expired state and retries log syncs. Safe to call at any time.
  // Returns how many journal rows remain.
  async sweep(): Promise<number> {
    const now = Date.now();
    this.sweepReservations(now);
    this.exec(`DELETE FROM session_routes WHERE updated_at_ms < ?`, now - SESSION_STICKINESS_MS);
    // Syncing deletes settled rows. This drops timed-out requests that never
    // settled, and settled rows kept by versions that retained them.
    this.exec(
      `DELETE FROM requests WHERE synced_version = version
       AND (settled = 1 OR (json_extract(record, '$.status') != 'pending' AND json_extract(record, '$.createdAt') < ?))`,
      now - LATE_SETTLEMENT_MS,
    );
    await this.syncLogs();
    await this.syncAlarm();
    return this.one<{ total: number }>(`SELECT COUNT(*) AS total FROM requests`)!.total;
  }

  private decideAdmission(input: AdmitInput): AdmitResult {
    const now = Date.now();
    this.refreshWindows(now);
    this.sweepReservations(now);
    const snapshot = this.snapshot(input.limits, now);

    const reason: DenyReason | null =
      snapshot.fiveHour.usedMicro + snapshot.pendingMicro >= snapshot.fiveHour.limitMicro ? "five_hour_cap"
        : snapshot.weekly.usedMicro + snapshot.pendingMicro >= snapshot.weekly.limitMicro ? "weekly_cap"
          : null;

    const clubRoutes = input.routes.filter((route) => route !== "byok");
    const hasByok = input.routes.includes("byok");
    let route: UpstreamRoute | null;
    if (reason) {
      // Over the club allowance, the user's own key still serves.
      route = hasByok ? "byok" : null;
    } else {
      // Stay on the session's current route so prompt caches stay warm.
      const sticky = this.stickyRoute(input.sessionId, now);
      route = sticky && sticky !== "byok" && clubRoutes.includes(sticky)
        ? sticky
        : pickClubUpstream(clubRoutes, input.upstreamWeights) ?? "byok";
    }

    if (!route) {
      this.recordAdmission(input, input.routes[0]!, "denied");
      return { decision: "deny", reason: reason!, snapshot };
    }

    const reservedMicro = route === "byok" ? 0 : input.reserveMicro;
    this.ctx.storage.transactionSync(() => {
      this.recordAdmission(input, route, "pending");
      this.exec(
        `INSERT INTO reservations (id, route, cost_micro, expires_at_ms) VALUES (?, ?, ?, ?)`,
        input.requestId, route, reservedMicro, now + RESERVATION_TTL_MS,
      );
      // The user's own key is never sticky: club routes win traffic back as
      // soon as they can serve it.
      if (route !== "byok") {
        this.exec(
          `INSERT INTO session_routes (session_id, route, updated_at_ms) VALUES (?, ?, ?)
           ON CONFLICT (session_id) DO UPDATE SET route = excluded.route, updated_at_ms = excluded.updated_at_ms`,
          input.sessionId, route, now,
        );
      }
    });
    return { decision: "admit", route, snapshot };
  }

  private recordAdmission(input: AdmitInput, route: UpstreamRoute, status: "pending" | "denied"): void {
    const record: UsageRecord = {
      id: input.requestId, userId: input.userId, apiKeyId: input.apiKeyId,
      sessionId: input.sessionId, model: input.model, upstream: route,
      billed: route === "byok" ? "personal" : "club", inputTokens: null,
      outputTokens: null, cachedTokens: null, chargeMicro: 0, costMicro: 0, estimated: false,
      status, durationMs: status === "denied" ? 0 : null, createdAt: input.createdAt,
    };
    const fiveHour = this.one<WindowRow>(`SELECT * FROM windows WHERE name = 'five_hour'`)!;
    const weekly = this.one<WindowRow>(`SELECT * FROM windows WHERE name = 'weekly'`)!;
    this.exec(
      `INSERT INTO requests (id, record, settled, version, synced_version, five_hour_start, weekly_start)
       VALUES (?, ?, ?, 1, 0, ?, ?)`,
      input.requestId, JSON.stringify(record), status === "denied" ? 1 : 0, fiveHour.start_ms, weekly.start_ms,
    );
  }

  private recordSettlement(input: SettleInput): UsageSnapshot {
    // No refreshWindows: a late settlement is not new traffic and must not
    // re-anchor a window. The charge lands in the request's own windows if
    // they are still current.
    const row = this.one<RequestRow>(`SELECT * FROM requests WHERE id = ?`, input.requestId);
    if (row && !row.settled) {
      const record = parseRecord(row.record);
      const previousCharge = record.billed === "club" ? record.chargeMicro : 0;
      record.upstream = input.route;
      record.billed = input.route === "byok" ? "personal" : "club";
      record.chargeMicro = input.usage === null ? 0 : input.chargeMicro;
      record.costMicro = input.usage === null ? input.estimatedCostMicro ?? 0 : input.costMicro;
      record.inputTokens = input.usage?.inputTokens ?? null;
      record.outputTokens = input.usage?.outputTokens ?? null;
      record.cachedTokens = input.usage?.cachedTokens ?? null;
      record.status = input.status;
      // Unknown usage is never charged to the user. Its upstream cost is an
      // estimate, zero when the upstream likely did no billable work.
      record.estimated = input.usage === null && (input.status !== "error" || record.costMicro > 0);
      record.durationMs = input.durationMs;
      const charge = record.billed === "club" ? record.chargeMicro : 0;
      this.ctx.storage.transactionSync(() => {
        this.adjustCharge(row, charge - previousCharge);
        this.exec(`DELETE FROM reservations WHERE id = ?`, input.requestId);
        this.exec(`UPDATE requests SET record = ?, settled = 1, version = version + 1 WHERE id = ?`, JSON.stringify(record), input.requestId);
      });
    }
    return this.snapshot(input.limits, Date.now());
  }

  private adjustCharge(row: RequestRow, delta: number): void {
    this.exec(`UPDATE windows SET used_micro = MAX(0, used_micro + ?) WHERE name = 'five_hour' AND start_ms = ?`, delta, row.five_hour_start);
    this.exec(`UPDATE windows SET used_micro = MAX(0, used_micro + ?) WHERE name = 'weekly' AND start_ms = ?`, delta, row.weekly_start);
  }

  // Starts a fresh window anchored at `now` for any missing or expired one.
  private refreshWindows(now: number): void {
    for (const name of WINDOW_NAMES) {
      const row = this.one<WindowRow>(`SELECT * FROM windows WHERE name = ?`, name);
      if (!row || now - row.start_ms >= windowDurations[name]) {
        this.exec(
          `INSERT INTO windows (name, start_ms, used_micro) VALUES (?, ?, 0)
           ON CONFLICT (name) DO UPDATE SET start_ms = excluded.start_ms, used_micro = 0`,
          name, now,
        );
      }
    }
  }

  // Releases reservations whose request never settled, at zero cost. The
  // request stays unsettled so a late settlement can still record usage.
  private sweepReservations(now: number): void {
    const expired = this.all<{ id: string }>(`SELECT id FROM reservations WHERE expires_at_ms <= ?`, now);
    for (const { id } of expired) {
      const row = this.one<RequestRow>(`SELECT * FROM requests WHERE id = ?`, id);
      this.ctx.storage.transactionSync(() => {
        if (row) {
          const record = parseRecord(row.record);
          record.status = "aborted";
          record.estimated = true;
          record.chargeMicro = 0;
          record.costMicro = 0;
          record.durationMs = now - record.createdAt;
          this.exec(`UPDATE requests SET record = ?, version = version + 1 WHERE id = ?`, JSON.stringify(record), id);
        }
        this.exec(`DELETE FROM reservations WHERE id = ?`, id);
      });
    }
  }

  private syncLogs(): Promise<void> {
    this.syncing ??= (async () => {
      try {
        const d1 = this.env.DB;
        for (let batch = 0; batch < SYNC_MAX_BATCHES; batch++) {
          const rows = this.unsyncedRequests();
          if (rows.length === 0) return;
          await d1.batch(rows.flatMap((row) => usageWriteStatements(d1, parseRecord(row.record))));
          for (const row of rows) {
            // A settled row never changes again, so D1 now has its final
            // version. An unsettled one may have settled during the write; its
            // newer version is synced by the next batch.
            if (row.settled) this.exec(`DELETE FROM requests WHERE id = ?`, row.id);
            else this.exec(`UPDATE requests SET synced_version = ? WHERE id = ?`, row.version, row.id);
          }
        }
        // A backlog continues in the next invocation.
        await this.scheduleAlarm(Date.now());
      } catch (error) {
        console.error("usage journal sync failed", error);
        await this.scheduleAlarm(Date.now() + SYNC_RETRY_MS);
      }
    })().finally(() => { this.syncing = undefined; });
    return this.syncing;
  }

  private unsyncedRequests(): RequestRow[] {
    return this.all<RequestRow>(`SELECT * FROM requests WHERE version > synced_version LIMIT ${SYNC_BATCH_SIZE}`);
  }

  private snapshot(limits: UsageLimits, now: number): UsageSnapshot {
    const rows = new Map(this.all<WindowRow>(`SELECT * FROM windows`).map((row) => [row.name, row]));
    const pendingMicro = this.one<{ total: number }>(`SELECT COALESCE(SUM(cost_micro), 0) AS total FROM reservations`)!.total;

    // Missing and expired windows are reported as empty and resetting now.
    // The next admission starts them.
    const window = (name: WindowName, limitMicro: number): WindowSnapshot => {
      const row = rows.get(name);
      const live = row && now - row.start_ms < windowDurations[name];
      return {
        usedMicro: live ? row.used_micro : 0,
        limitMicro,
        startMs: row?.start_ms ?? now,
        resetsInMs: live ? row.start_ms + windowDurations[name] - now : 0,
      };
    };

    return {
      fiveHour: window("five_hour", limits.fiveHourMicro),
      weekly: window("weekly", limits.weeklyMicro),
      pendingMicro,
    };
  }

  private stickyRoute(sessionId: string, now: number): UpstreamRoute | null {
    const row = this.one<{ route: UpstreamRoute; updated_at_ms: number }>(
      `SELECT route, updated_at_ms FROM session_routes WHERE session_id = ?`,
      sessionId,
    );
    return row && now - row.updated_at_ms <= SESSION_STICKINESS_MS ? row.route : null;
  }

  // Wakes for the next reservation expiry, or soon if logs are unsynced.
  private async syncAlarm(): Promise<void> {
    const times: number[] = [];
    const nextReservation = this.one<{ next: number | null }>(`SELECT MIN(expires_at_ms) AS next FROM reservations`)!.next;
    if (nextReservation !== null) times.push(nextReservation);
    if (this.one(`SELECT id FROM requests WHERE version > synced_version LIMIT 1`)) times.push(Date.now() + SYNC_RETRY_MS);
    if (times.length > 0) await this.scheduleAlarm(Math.min(...times));
  }

  // Sets the alarm unless an earlier one is already pending.
  private async scheduleAlarm(at: number): Promise<void> {
    const desired = Math.max(at, Date.now() + 1000);
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > desired) await this.ctx.storage.setAlarm(desired);
  }

  private createSchema(): void {
    this.exec(`CREATE TABLE IF NOT EXISTS windows (
      name TEXT PRIMARY KEY,
      start_ms INTEGER NOT NULL,
      used_micro INTEGER NOT NULL
    )`);
    this.exec(`CREATE TABLE IF NOT EXISTS reservations (
      id TEXT PRIMARY KEY,
      route TEXT NOT NULL,
      cost_micro INTEGER NOT NULL,
      expires_at_ms INTEGER NOT NULL
    )`);
    this.exec(`CREATE TABLE IF NOT EXISTS session_routes (
      session_id TEXT PRIMARY KEY,
      route TEXT NOT NULL,
      updated_at_ms INTEGER NOT NULL
    )`);
    this.exec(`CREATE TABLE IF NOT EXISTS requests (
      id TEXT PRIMARY KEY,
      record TEXT NOT NULL,
      settled INTEGER NOT NULL,
      version INTEGER NOT NULL,
      synced_version INTEGER NOT NULL,
      five_hour_start INTEGER NOT NULL,
      weekly_start INTEGER NOT NULL
    )`);
    // Finds unsynced rows without scanning the synced ones.
    this.exec(`CREATE INDEX IF NOT EXISTS requests_unsynced ON requests (id) WHERE version > synced_version`);
  }

  private exec(query: string, ...params: (string | number)[]): void {
    this.ctx.storage.sql.exec(query, ...params).toArray();
  }

  private all<T>(query: string, ...params: (string | number)[]): T[] {
    return this.ctx.storage.sql.exec(query, ...params).toArray() as T[];
  }

  private one<T>(query: string, ...params: (string | number)[]): T | null {
    return this.all<T>(query, ...params)[0] ?? null;
  }
}

// Records journaled before charge and cost were split carry one price as
// `costMicro`, which was the user's charge.
function parseRecord(json: string): UsageRecord {
  const record = JSON.parse(json) as UsageRecord;
  if (record.chargeMicro === undefined) {
    record.chargeMicro = record.costMicro;
    if (record.billed === "personal") record.costMicro = 0;
  }
  return record;
}
