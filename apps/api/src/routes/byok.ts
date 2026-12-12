import { and, asc, eq, sql } from "drizzle-orm";
import { Effect, Layer, Schema } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import { byokKey } from "../db/schema";
import { decodeBody, failWith } from "../http";
import { UserSession, userAuth } from "../middleware/user-auth";
import { query, WorkerEnv } from "../services";
import { encryptSecret } from "../util/secret-box";

export type ByokKeyRow = Pick<typeof byokKey.$inferSelect, "id" | "label" | "lastFive" | "status" | "createdAt">;

const publicFields = {
  id: byokKey.id,
  label: byokKey.label,
  lastFive: byokKey.lastFive,
  status: byokKey.status,
  createdAt: byokKey.createdAt,
};

const AddKey = Schema.Struct({
  label: Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(80)),
  key: Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(4096), Schema.isPattern(/^\S+$/)),
});

const KeyOrder = Schema.Struct({
  ids: Schema.Array(Schema.String).check(Schema.isMinLength(1), Schema.isUnique()),
});

// Verifies a key against Lumen's usage endpoint, which authenticates the key
// and confirms it belongs to a real account.
const verifyWithLumen = Effect.fn("verifyWithLumen")(function* (key: string) {
  const response = yield* Effect.tryPromise(() => fetch("https://lumen.ncsa.illinois.edu/v1/usage", {
    headers: { authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(10_000),
    redirect: "manual",
  })).pipe(Effect.orElseSucceed(() => null));
  if (response?.status === 401 || response?.status === 403) {
    return yield* failWith(400, "Lumen rejected this key. Check that it is valid and active.");
  }
  if (!response?.ok) return yield* failWith(502, "Unable to reach Lumen to verify this key. Try again.");
});

export const byokRoutes = Layer.mergeAll(
  HttpRouter.add("GET", "/api/byok/keys", Effect.fn("listByokKeys")(function* () {
    const session = yield* UserSession;
    const keys = yield* query((db) => db
      .select(publicFields)
      .from(byokKey)
      .where(eq(byokKey.userId, session.user.id))
      .orderBy(asc(byokKey.position), asc(byokKey.createdAt)));
    return HttpServerResponse.jsonUnsafe(keys satisfies ByokKeyRow[]);
  })),

  HttpRouter.add("POST", "/api/byok/keys", Effect.fn("addByokKey")(function* () {
    const env = yield* WorkerEnv;
    const session = yield* UserSession;
    const encryptionKey = env.BYOK_ENCRYPTION_KEY;
    if (!encryptionKey) return yield* failWith(503, "Personal Lumen keys are not configured on this router.");

    const { label, key } = yield* decodeBody(AddKey, "Enter a label between 1 and 80 characters and the Lumen API key to add.");
    yield* verifyWithLumen(key);
    const ciphertext = yield* Effect.promise(() => encryptSecret(key, encryptionKey));
    // A new key goes after the user's existing keys.
    const position = sql<number>`(SELECT coalesce(max(${byokKey.position}) + 1, 0) FROM ${byokKey} WHERE ${byokKey.userId} = ${session.user.id})`;
    const [created] = yield* query((db) => db
      .insert(byokKey)
      .values({ id: crypto.randomUUID(), userId: session.user.id, label, ciphertext, lastFive: key.slice(-5), status: "active", position })
      .returning(publicFields));
    return HttpServerResponse.jsonUnsafe(created satisfies ByokKeyRow, { status: 201 });
  })),

  // Sets the order keys are used in. The ids must name each of the user's keys
  // once, so a stale page cannot leave two keys sharing a position.
  HttpRouter.add("PUT", "/api/byok/keys/order", Effect.fn("reorderByokKeys")(function* () {
    const session = yield* UserSession;
    const { ids } = yield* decodeBody(KeyOrder, "List each of your Lumen key ids once, in the order to use them.");
    const owned = yield* query((db) => db
      .select({ id: byokKey.id })
      .from(byokKey)
      .where(eq(byokKey.userId, session.user.id)));
    const ownedIds = new Set(owned.map(({ id }) => id));
    if (ids.length !== ownedIds.size || !ids.every((id) => ownedIds.has(id))) {
      return yield* failWith(409, "Your Lumen keys changed. Try again.");
    }
    // One statement per key keeps clear of D1's bound parameter limit, and the
    // batch applies them together.
    yield* query((db) => {
      const [first, ...rest] = ids.map((id, position) => db
        .update(byokKey)
        .set({ position })
        .where(and(eq(byokKey.id, id), eq(byokKey.userId, session.user.id))));
      return db.batch([first!, ...rest]);
    });
    return HttpServerResponse.jsonUnsafe({ success: true });
  })),

  HttpRouter.add("DELETE", "/api/byok/keys/:id", Effect.fn("deleteByokKey")(function* () {
    const session = yield* UserSession;
    const { id } = yield* HttpRouter.params;
    const deleted = yield* query((db) => db
      .delete(byokKey)
      .where(and(eq(byokKey.id, id!), eq(byokKey.userId, session.user.id)))
      .returning({ id: byokKey.id }));
    if (deleted.length === 0) return yield* failWith(404, "Key not found.");
    return HttpServerResponse.jsonUnsafe({ success: true });
  })),
).pipe(Layer.provide(userAuth));
