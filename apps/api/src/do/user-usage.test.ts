import { Database } from "bun:sqlite";
import { describe, expect, mock, spyOn, test } from "bun:test";
import type { UpstreamRoute, UpstreamWeights } from "../upstreams";

mock.module("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(readonly ctx: unknown, readonly env: unknown) { }
  },
}));
const { UserUsage } = await import("./user-usage");

// Runs the Durable Object against in-memory SQLite. D1 is only a mirror of the
// journal, so writes to it are accepted and dropped unless `batch` says otherwise.
function makeInstance(batch: () => Promise<unknown[]> = async () => []) {
  const db = new Database(":memory:");
  const storage = {
    sql: {
      exec: (query: string, ...params: unknown[]) => ({
        toArray: () => db.query(query).all(...(params as never[])),
      }),
    },
    setAlarm: async () => { },
    getAlarm: async () => null,
    transactionSync: (fn: () => void) => db.transaction(fn)(),
  };
  const statement = { bind: () => statement, run: async () => ({ success: true, results: [] }) };
  const d1 = { prepare: () => statement, batch };
  return new UserUsage({ storage } as unknown as DurableObjectState, { DB: d1 } as never);
}

const LIMITS = { fiveHourMicro: 10_000_000, weeklyMicro: 50_000_000 };

function rows<T = { id: string; record: string }>(usage: InstanceType<typeof UserUsage>, query = `SELECT * FROM requests`): T[] {
  return (usage as unknown as { all: (query: string) => T[] }).all(query);
}

const d1Down = async () => { throw new Error("D1 is down"); };

function admit(usage: InstanceType<typeof UserUsage>, overrides: {
  routes?: UpstreamRoute[];
  upstreamWeights?: UpstreamWeights;
  reserveMicro?: number;
  sessionId?: string;
  requestId?: string;
} = {}) {
  return usage.admit({
    requestId: overrides.requestId ?? crypto.randomUUID(),
    sessionId: overrides.sessionId ?? `ses_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`,
    userId: "test-user",
    apiKeyId: "test-key",
    model: "test-model",
    createdAt: Date.now(),
    routes: overrides.routes ?? ["lumen"],
    upstreamWeights: overrides.upstreamWeights,
    reserveMicro: overrides.reserveMicro ?? 1_000,
    limits: LIMITS,
  });
}

function spend(usage: InstanceType<typeof UserUsage>, chargeMicro: number) {
  const requestId = crypto.randomUUID();
  return admit(usage, { requestId }).then(() => usage.settle({
    requestId,
    route: "lumen",
    usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 },
    chargeMicro,
    costMicro: chargeMicro,
    status: "ok",
    durationMs: 1,
    limits: LIMITS,
  }));
}

describe("admission", () => {
  test("admits on the first route and reserves its cost", async () => {
    const usage = makeInstance();
    const decision = await admit(usage, { routes: ["sarvam", "lumen"], reserveMicro: 5_000 });
    expect(decision).toMatchObject({ decision: "admit", route: "sarvam" });
    expect((await usage.status(LIMITS)).pendingMicro).toBe(5_000);
  });

  test("admits a request whose reservation exceeds the remaining allowance", async () => {
    const usage = makeInstance();
    await spend(usage, 9_999_000);
    const decision = await admit(usage, { reserveMicro: 2_000_000 });
    expect(decision).toMatchObject({ decision: "admit", route: "lumen" });
  });

  test("denies once spend reaches the limit", async () => {
    const usage = makeInstance();
    await spend(usage, 10_000_000);
    expect(await admit(usage)).toMatchObject({ decision: "deny", reason: "five_hour_cap" });
  });

  test("in-flight reservations count toward the limit", async () => {
    const usage = makeInstance();
    await spend(usage, 9_000_000);
    expect(await admit(usage, { reserveMicro: 1_000_000 })).toMatchObject({ decision: "admit" });
    expect(await admit(usage)).toMatchObject({ decision: "deny", reason: "five_hour_cap" });
  });

  test("over the limit, the user's own key serves without a reservation", async () => {
    const usage = makeInstance();
    await spend(usage, 10_000_000);
    expect(await admit(usage, { routes: ["lumen", "byok"] })).toMatchObject({ decision: "admit", route: "byok" });
    expect((await usage.status(LIMITS)).pendingMicro).toBe(0);
  });

  test("a session stays on its route while that route is available", async () => {
    const usage = makeInstance();
    const sessionId = "ses_0123456789abcdef";
    await admit(usage, { sessionId, routes: ["sarvam"] });
    expect(await admit(usage, { sessionId, routes: ["lumen", "sarvam"] })).toMatchObject({ route: "sarvam" });
    expect(await admit(usage, { sessionId, routes: ["lumen"] })).toMatchObject({ route: "lumen" });
  });

  test("weights choose the initial route and subsequent requests keep that route", async () => {
    const usage = makeInstance();
    const routes: UpstreamRoute[] = ["lumen", "sarvam", "byok"];
    const options = { routes, upstreamWeights: { lumen: 70, sarvam: 30 } };
    const sessionId = "ses_0123456789abcdef";
    const random = spyOn(Math, "random").mockReturnValue(0.7);
    try {
      expect(await admit(usage, { ...options, sessionId })).toMatchObject({ route: "sarvam" });
      random.mockReturnValue(0.69);
      expect(await admit(usage, { ...options, sessionId })).toMatchObject({ route: "sarvam" });
      expect(await admit(usage, options)).toMatchObject({ route: "lumen" });
    } finally {
      random.mockRestore();
    }
  });

  test("a zero-weight route can serve when the weighted upstream is unavailable", async () => {
    const usage = makeInstance();
    const upstreamWeights = { lumen: 0, sarvam: 100 };
    expect(await admit(usage, { upstreamWeights, routes: ["lumen", "sarvam"] })).toMatchObject({ route: "sarvam" });
    expect(await admit(usage, { upstreamWeights, routes: ["lumen", "byok"] })).toMatchObject({ route: "lumen" });
  });
});

describe("settlement", () => {
  test("charges the user's price and releases the reservation", async () => {
    const usage = makeInstance();
    const snapshot = await spend(usage, 1_234);
    expect(snapshot.fiveHour.usedMicro).toBe(1_234);
    expect(snapshot.weekly.usedMicro).toBe(1_234);
    expect(snapshot.pendingMicro).toBe(0);
  });

  test("usage on the user's own key is not charged", async () => {
    const usage = makeInstance();
    const requestId = crypto.randomUUID();
    await admit(usage, { requestId, routes: ["byok"] });
    const snapshot = await usage.settle({
      requestId, route: "byok", usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 },
      chargeMicro: 5_000, costMicro: 0, status: "ok", durationMs: 1, limits: LIMITS,
    });
    expect(snapshot.fiveHour.usedMicro).toBe(0);
  });

  test("an estimated upstream cost is recorded without charging the user", async () => {
    // With D1 down, the settled record stays in the journal.
    const usage = makeInstance(d1Down);
    const requestId = crypto.randomUUID();
    await admit(usage, { requestId });
    const snapshot = await usage.settle({
      requestId, route: "lumen", usage: null, chargeMicro: 0, costMicro: 0, estimatedCostMicro: 7_000,
      status: "error", durationMs: 1, limits: LIMITS,
    });
    expect(snapshot.fiveHour.usedMicro).toBe(0);
    expect(snapshot.pendingMicro).toBe(0);
    const [row] = rows(usage);
    expect(JSON.parse(row!.record)).toMatchObject({ chargeMicro: 0, costMicro: 7_000, estimated: true, status: "error" });
  });
});

describe("journal", () => {
  const settle = (usage: InstanceType<typeof UserUsage>, requestId: string) => usage.settle({
    requestId, route: "lumen", usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 },
    chargeMicro: 100, costMicro: 100, status: "ok", durationMs: 1, limits: LIMITS,
  });

  test("a settled request is deleted once synced, and settling it again charges nothing", async () => {
    const usage = makeInstance();
    const requestId = crypto.randomUUID();
    await admit(usage, { requestId });
    expect(rows(usage)).toHaveLength(1);
    await settle(usage, requestId);
    expect(rows(usage)).toHaveLength(0);
    expect((await settle(usage, requestId)).fiveHour.usedMicro).toBe(100);
  });

  test("a settled request is kept while D1 is down and deleted after a retry", async () => {
    let down = true;
    const usage = makeInstance(async () => down ? d1Down() : []);
    await spend(usage, 100);
    expect(rows(usage)).toHaveLength(1);
    await usage.alarm();
    expect(rows(usage)).toHaveLength(1);
    down = false;
    await usage.alarm();
    expect(rows(usage)).toHaveLength(0);
  });

  test("a request that settles while its admission is syncing is synced again", async () => {
    const writes: (() => void)[] = [];
    const usage = makeInstance(() => new Promise((resolve) => writes.push(() => resolve([]))));
    const requestId = crypto.randomUUID();
    await admit(usage, { requestId });
    const settled = settle(usage, requestId);
    await Bun.sleep(0);
    expect(writes).toHaveLength(1);
    writes[0]!();
    await Bun.sleep(0);
    expect(writes).toHaveLength(2);
    expect(rows(usage)).toHaveLength(1);
    writes[1]!();
    await settled;
    expect(rows(usage)).toHaveLength(0);
  });

  test("a timed-out request can settle late for a day, then is deleted", async () => {
    const usage = makeInstance();
    const start = Date.now();
    const clock = spyOn(Date, "now").mockReturnValue(start);
    try {
      const late = crypto.randomUUID();
      await admit(usage, { requestId: late });
      await admit(usage);
      clock.mockReturnValue(start + 60 * 60 * 1000);
      await usage.alarm();
      await usage.alarm();
      expect(rows(usage)).toHaveLength(2);
      expect((await settle(usage, late)).fiveHour.usedMicro).toBe(100);
      expect(rows(usage)).toHaveLength(1);
      clock.mockReturnValue(start + 25 * 60 * 60 * 1000);
      await usage.alarm();
      expect(rows(usage)).toHaveLength(0);
    } finally {
      clock.mockRestore();
    }
  });

  test("a sweep deletes settled rows retained by earlier versions", async () => {
    const usage = makeInstance(d1Down);
    await spend(usage, 100);
    rows(usage, `UPDATE requests SET synced_version = version`);
    expect(await usage.sweep()).toBe(0);
    expect(rows(usage)).toHaveLength(0);
  });

  test("unsynced rows are found through the index", () => {
    const plan = rows<{ detail: string }>(makeInstance(), `EXPLAIN QUERY PLAN SELECT * FROM requests WHERE version > synced_version LIMIT 20`);
    expect(plan[0]!.detail).toContain("requests_unsynced");
  });
});

describe("reset", () => {
  test("clears one window and lets a capped user back in", async () => {
    const usage = makeInstance();
    await spend(usage, 10_000_000);
    expect(await admit(usage)).toMatchObject({ decision: "deny", reason: "five_hour_cap" });

    const snapshot = await usage.reset("five_hour", LIMITS);
    expect(snapshot.fiveHour).toMatchObject({ usedMicro: 0, resetsInMs: 0 });
    expect(snapshot.weekly.usedMicro).toBe(10_000_000);
    expect(await admit(usage)).toMatchObject({ decision: "admit" });
  });

  test("a late settlement from before the reset is not charged to the new window", async () => {
    const usage = makeInstance();
    const requestId = crypto.randomUUID();
    const start = Date.now();
    const clock = spyOn(Date, "now").mockReturnValue(start);
    await admit(usage, { requestId });
    await usage.reset("weekly", LIMITS);
    clock.mockReturnValue(start + 1_000);
    await spend(usage, 100);
    clock.mockRestore();
    const snapshot = await usage.settle({
      requestId, route: "lumen", usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 },
      chargeMicro: 5_000, costMicro: 5_000, status: "ok", durationMs: 1, limits: LIMITS,
    });
    expect(snapshot.weekly.usedMicro).toBe(100);
    expect(snapshot.fiveHour.usedMicro).toBe(5_100);
  });
});
