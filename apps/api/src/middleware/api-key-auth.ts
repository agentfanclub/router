import { createHash } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { Context, Effect } from "effect";
import { HttpRouter, HttpServerRequest } from "effect/http";
import { apiKey, usageLimit } from "../db/schema";
import { OpenAiError } from "../http";
import { Auth, Db, getSession, query } from "../services";
import { DEFAULT_FIVE_HOUR_LIMIT_MICRO, DEFAULT_WEEKLY_LIMIT_MICRO, type UsageLimits } from "../util/usage";

export interface ApiKeyIdentityValue {
  keyId: string;
  userId: string;
  limits: UsageLimits;
  // The user's active personal Lumen keys in the order they set. A request
  // routed to them tries each in turn. A key's ciphertext is decrypted only
  // when a request actually reaches it.
  byok: ByokKeyRef[];
}

export interface ByokKeyRef { id: string; ciphertext: string }

export class ApiKeyIdentity extends Context.Service<ApiKeyIdentity, ApiKeyIdentityValue>()("router/ApiKeyIdentity") { }

const unauthorized = (message: string) =>
  new OpenAiError({ status: 401, message, code: "invalid_api_key", type: "authentication_error" });

// The SHA-256 hash of the request's bearer token, which is how keys are stored.
const bearerKeyHash = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const token = /^Bearer\s+(\S+)$/i.exec(request.headers.authorization ?? "")?.[1];
  if (!token) return yield* unauthorized("A bearer API key is required.");
  return createHash("sha256").update(token).digest("hex");
});

const invalidKey = () => unauthorized("Invalid or disabled API key.");

const makeApiKeyAuth = (allowUserSession: boolean) => HttpRouter.middleware()(
  Effect.gen(function* () {
    const services = yield* Effect.context<Auth | Db>();
    return (handler) => Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      if (allowUserSession && !request.headers.authorization && (yield* getSession(request.headers))) {
        return yield* handler;
      }
      const hash = yield* bearerKeyHash;
      const [key] = yield* query((db) => db
        .select({ id: apiKey.id })
        .from(apiKey)
        .where(and(eq(apiKey.hash, hash), eq(apiKey.enabled, true)))
        .limit(1));
      if (!key) return yield* invalidKey();
      return yield* handler;
    }).pipe(Effect.provideContext(services));
  }),
).layer;

export const apiKeyAuth = makeApiKeyAuth(false);
export const userOrApiKeyAuth = makeApiKeyAuth(true);

// The user's active personal Lumen keys in the order they set, as a JSON array.
const activeByokKeys = sql<string | null>`(
  SELECT json_group_array(json_object('id', id, 'ciphertext', ciphertext)) FROM (
    SELECT id, ciphertext FROM byok_key
    WHERE user_id = ${apiKey.userId} AND status = 'active'
    ORDER BY position ASC, created_at ASC
  )
)`;

const parseByokKeys = (raw: string | null | undefined): ByokKeyRef[] => {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((key): key is ByokKeyRef =>
      typeof key?.id === "string" && typeof key?.ciphertext === "string");
  } catch {
    return [];
  }
};

// Gates on a valid API key and resolves whose allowance the request draws on.
export const inferenceKeyAuth = HttpRouter.middleware<{ provides: ApiKeyIdentity }>()(
  Effect.gen(function* () {
    const services = yield* Effect.context<Db>();
    return (handler) => Effect.gen(function* () {
      const hash = yield* bearerKeyHash;
      const [row] = yield* query((db) => db
        .select({
          keyId: apiKey.id,
          userId: apiKey.userId,
          fiveHourMicro: usageLimit.fiveHourMicro,
          weeklyMicro: usageLimit.weeklyMicro,
          byokKeys: activeByokKeys,
        })
        .from(apiKey)
        .leftJoin(usageLimit, eq(usageLimit.userId, apiKey.userId))
        .where(and(eq(apiKey.hash, hash), eq(apiKey.enabled, true)))
        .limit(1));
      if (!row) return yield* invalidKey();

      return yield* Effect.provideService(handler, ApiKeyIdentity, {
        keyId: row.keyId,
        userId: row.userId,
        limits: {
          fiveHourMicro: row.fiveHourMicro ?? DEFAULT_FIVE_HOUR_LIMIT_MICRO,
          weeklyMicro: row.weeklyMicro ?? DEFAULT_WEEKLY_LIMIT_MICRO,
        },
        byok: parseByokKeys(row.byokKeys),
      });
    }).pipe(Effect.provideContext(services));
  }),
).layer;
