import { eq } from "drizzle-orm";
import { Effect, Layer, Schema } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { byokKey } from "../db/schema";
import type { DenyReason, UsageSnapshot } from "../do/user-usage";
import { OpenAiError } from "../http";
import { ApiKeyIdentity, inferenceKeyAuth } from "../middleware/api-key-auth";
import { query, UsageCoordinator, WorkerEnv, WorkerExecution } from "../services";
import { catalog, modelUpstream, upstreamKeys, upstreams, type CatalogModel, type ModelCost, type UpstreamRoute } from "../upstreams";
import { decryptSecret } from "../util/secret-box";
import { aggregateEventStream, ChatCompletionAggregator } from "../util/sse-aggregate";
import { usageCaptureTransform } from "../util/sse-usage";
import { diagnosticIdentifier, upstreamErrorFields } from "../util/upstream-diagnostics";
import { publicWindow } from "../util/usage-public";
import {
  computeCostMicro,
  deriveSessionId,
  estimateCostMicro,
  estimateTokens,
  parseOpenAiUsage,
  type ParsedUsage,
  type RoutePrice,
} from "../util/usage";

type Status = "ok" | "error" | "aborted";

// Upstream statuses meaning "this account cannot serve right now". The next
// route is tried before the client sees anything.
const FAILOVER_STATUSES = [401, 402, 429];

// Club keys tried per route before failing over to the next one.
const KEYS_PER_ROUTE = 3;

// How often a non-streaming reply that is still being generated sends a
// whitespace byte, so proxies with idle timeouts (Cloudflare's is ~100s) keep
// the connection open. JSON parsers skip leading whitespace.
const KEEPALIVE_MS = 20_000;

// The fields the router reads. Everything else is forwarded untouched.
const ChatFields = Schema.Struct({
  model: Schema.String,
  messages: Schema.Array(Schema.Unknown),
});

const chatError = (status: number, code: string, message: string, requestId?: string) => new OpenAiError({
  status,
  code,
  message,
  type: status === 400 || status === 404 ? "invalid_request_error" : undefined,
  headers: requestId ? { "x-router-request-id": requestId } : undefined,
});

const parseChatRequest = (text: string) => Effect.try(() => JSON.parse(text) as unknown).pipe(
  Effect.flatMap((raw) => Schema.decodeUnknownEffect(ChatFields)(raw).pipe(
    Effect.map((fields) => ({ fields, raw: raw as Record<string, unknown> })),
  )),
  Effect.map(({ fields, raw }) => {
    const maxTokens = raw.max_tokens ?? raw.max_completion_tokens;
    const streamOptions = raw.stream_options as { include_usage?: unknown } | null | undefined;
    return {
      raw,
      model: fields.model,
      messages: fields.messages,
      stream: raw.stream === true,
      maxTokens: typeof maxTokens === "number" && maxTokens > 0 ? maxTokens : undefined,
      clientWantsUsage: streamOptions?.include_usage === true,
    };
  }),
  Effect.mapError(() => chatError(400, "invalid_request", "The request body must be a JSON chat completion with model and messages.")),
);

const toPrice = (cost: ModelCost): RoutePrice => ({ input: cost.input, output: cost.output, cacheRead: cost.cache_read });

// What the club pays for a request on `route`. The user's own key costs the club nothing.
function upstreamPrice(model: CatalogModel, route: UpstreamRoute): RoutePrice {
  if (route === "byok") return { input: 0, output: 0, cacheRead: 0 };
  return toPrice(modelUpstream(model, route)?.cost ?? model.cost);
}

function upstreamCostMicro(model: CatalogModel, route: UpstreamRoute, usage: ParsedUsage): number {
  if (route === "opencode-go" && usage.reportedCostMicro !== undefined) return usage.reportedCostMicro;
  return computeCostMicro(usage, upstreamPrice(model, route));
}

// What the club likely paid for a request the upstream never reported usage
// for: the estimated prompt plus whatever was streamed before it ended. The
// user's own key costs the club nothing, and OpenCode Go reports its own cost,
// so neither is estimated.
function estimateUnreportedCostMicro(
  model: CatalogModel,
  route: UpstreamRoute,
  chat: { messages: readonly unknown[]; raw: Record<string, unknown> },
  outputChars: number,
): number {
  if (route === "byok" || route === "opencode-go") return 0;
  return computeCostMicro({
    inputTokens: estimateTokens([chat.messages, chat.raw.tools]),
    outputTokens: Math.ceil(outputChars / 4),
    cachedTokens: 0,
  }, upstreamPrice(model, route));
}

const handleChat = Effect.fn("chatCompletion")(function* (request: HttpServerRequest.HttpServerRequest) {
  const env = yield* WorkerEnv;
  const execution = yield* WorkerExecution;
  const identity = yield* ApiKeyIdentity;
  const usage = yield* UsageCoordinator;
  const { signal } = yield* HttpServerRequest.toWeb(request);

  const text = yield* request.text.pipe(
    Effect.mapError(() => chatError(400, "invalid_request", "Unable to read the request body.")),
  );
  const chat = yield* parseChatRequest(text);
  const model = catalog[chat.model];
  if (!model) {
    return yield* chatError(404, "model_not_found", `Unknown model '${chat.model}'. Available models: ${Object.keys(catalog).join(", ")}.`);
  }

  // Derived on the server so grouping and cache affinity do not depend on
  // client-supplied session headers.
  const sessionId = deriveSessionId(chat.messages);
  const requestId = crypto.randomUUID();
  const startedAt = Date.now();
  const logContext = { requestId, model: chat.model, stream: chat.stream };
  // What the user pays. Reservations and usage caps use it.
  const price = toPrice(model.cost);

  // Club upstreams serving the model with a configured key, in priority
  // order, then the user's own key when it can serve the model.
  const clubUpstreams = model.upstreams.filter(({ provider }) => upstreamKeys(env, provider).length > 0);
  const routes: UpstreamRoute[] = clubUpstreams.map(({ provider }) => provider);
  if (identity.byok && env.BYOK_ENCRYPTION_KEY && modelUpstream(model, "byok")) routes.push("byok");
  if (routes.length === 0) {
    console.error({ event: "inference_no_upstream", ...logContext });
    return yield* chatError(503, "no_upstream", "No upstream is currently available to serve this request.", requestId);
  }

  const decision = yield* usage.admit({
    requestId,
    sessionId,
    userId: identity.userId,
    apiKeyId: identity.keyId,
    model: chat.model,
    createdAt: startedAt,
    routes,
    upstreamWeights: clubUpstreams[0]?.weight === undefined
      ? undefined
      : Object.fromEntries(clubUpstreams.map(({ provider, weight }) => [provider, weight])),
    reserveMicro: estimateCostMicro({
      inputEstimateTokens: Math.ceil(text.length / 4),
      maxOutputTokens: Math.min(chat.maxTokens ?? model.limit.output, model.limit.output),
    }, price),
    limits: identity.limits,
  }).pipe(Effect.mapError((error) => {
    console.error({ event: "inference_admission_error", ...logContext, errorName: errorName(error.cause) });
    // Fail closed: serving without the coordinator would bypass every limit.
    return chatError(503, "usage_unavailable", "Unable to check usage limits right now. Try again.", requestId);
  }));
  if (decision.decision === "deny") {
    console.info({ event: "inference_denied", ...logContext, reason: decision.reason });
    return limitReached(decision.reason, decision.snapshot, requestId);
  }

  // The route that served the request. Failover can change it, so settlement
  // reads it at completion time.
  let route = decision.route;

  // Set once an upstream answered with a response it may bill for: a success,
  // or a server error after it may have done the work.
  let upstreamAccepted = false;

  // Only reported usage is charged to the user. A response without usage
  // (interrupted stream, upstream error, timeout) costs the user nothing,
  // but its likely upstream cost is still estimated and recorded so club
  // accounting tracks what the upstream bills. Settlement runs detached so
  // it outlives the client connection, which can close as soon as it sees
  // the terminal stream event.
  const finish = (status: Status, parsed: ParsedUsage | null, outputChars = 0): Promise<void> => {
    const durationMs = Date.now() - startedAt;
    const estimatedCostMicro = parsed === null && upstreamAccepted
      ? estimateUnreportedCostMicro(model, route, chat, outputChars)
      : 0;
    console.info({ event: "inference_finished", ...logContext, route, status, durationMs, ...(estimatedCostMicro ? { estimatedCostMicro } : {}) });
    const settle = usage.settle(identity.userId, {
      requestId, route, status, durationMs,
      usage: parsed,
      chargeMicro: parsed ? computeCostMicro(parsed, price) : 0,
      costMicro: parsed ? upstreamCostMicro(model, route, parsed) : 0,
      estimatedCostMicro,
      limits: identity.limits,
    });
    const pending = Effect.runPromise(settle.pipe(
      Effect.retry({ times: 1 }),
      Effect.tapError((error) => Effect.sync(() => {
        console.error({ event: "inference_settlement_error", ...logContext, route, errorName: errorName(error.cause) });
      })),
      Effect.ignore,
    ));
    execution.waitUntil(pending);
    return pending;
  };
  const settleNow = (status: Status, parsed: ParsedUsage | null = null) => Effect.promise(() => finish(status, parsed));

  let byokUnreadable = false;

  // The next key to try on a route, or null when the route has none left.
  const nextKey = Effect.fn(function* (candidate: UpstreamRoute, tried: ReadonlySet<string>) {
    if (candidate === "byok") {
      if (tried.size > 0) return null;
      const key = yield* Effect.tryPromise(() => decryptSecret(identity.byok!.ciphertext, env.BYOK_ENCRYPTION_KEY!)).pipe(
        Effect.orElseSucceed(() => null),
      );
      byokUnreadable ||= key === null;
      return key;
    }
    // A random untried key. Random choice evens out across per-key rate
    // limits without tracking usage.
    const keys = upstreamKeys(env, candidate).filter((key) => !tried.has(key));
    return keys.length > 0 ? keys[Math.floor(Math.random() * keys.length)]! : null;
  });

  let attempt = 0;
  const send = (candidate: UpstreamRoute, key: string) => {
    const upstream = upstreams[candidate === "byok" ? "lumen" : candidate];
    const body: Record<string, unknown> = { ...chat.raw, model: modelUpstream(model, candidate)?.slug ?? chat.model };
    // Upstreams are always asked to stream, so long replies to non-streaming
    // clients can be kept alive while they are folded back into one
    // completion. Streams always ask for usage so real token counts back the
    // accounting. The extra usage chunk is hidden from clients that did not
    // ask for it.
    body.stream = true;
    body.stream_options = { ...(body.stream_options as object | undefined), include_usage: true };
    upstream.prepareBody?.(body);

    const attemptContext = { ...logContext, route: candidate, attempt: ++attempt };
    const attemptStartedAt = Date.now();
    console.info({ event: "upstream_started", ...attemptContext });
    return Effect.tryPromise(() => fetch(upstream.url, {
      method: "POST",
      headers: {
        ...upstream.authHeaders(key),
        "content-type": "application/json",
        accept: request.headers.accept ?? "application/json",
        "x-opencode-session": sessionId,
        ...(upstream.userAgent ? { "user-agent": upstream.userAgent } : {}),
      },
      body: JSON.stringify(body),
      signal,
      redirect: "manual",
    })).pipe(
      Effect.tap((response) => Effect.sync(() => console.info({
        event: "upstream_response", ...attemptContext,
        upstreamStatus: response.status,
        headersMs: Date.now() - attemptStartedAt,
        upstreamRay: diagnosticIdentifier(response.headers.get("cf-ray")),
        upstreamRequestId: diagnosticIdentifier(response.headers.get("x-request-id")),
      }))),
      Effect.tapError((error) => Effect.sync(() => console.error({
        event: "upstream_fetch_error", ...attemptContext,
        elapsedMs: Date.now() - attemptStartedAt,
        clientAborted: signal.aborted,
        errorName: errorName(error.cause),
      }))),
      Effect.orElseSucceed(() => null),
    );
  };

  // A personal key Lumen refuses is marked invalid so later requests stop
  // trying it.
  const invalidateByok = query((db) => db.update(byokKey).set({ status: "invalid" }).where(eq(byokKey.id, identity.byok!.id))).pipe(
    Effect.tapError((error) => Effect.sync(() => console.error({ event: "byok_invalidation_error", ...logContext, errorName: errorName(error.cause) }))),
    Effect.ignore,
  );

  // Start on the admitted route and fail over through the rest in priority
  // order. A request admitted to the user's own key is over the club
  // allowance and never falls back onto a club route.
  const attempts = decision.route === "byok"
    ? ["byok" as const]
    : [decision.route, ...routes.filter((candidate) => candidate !== decision.route)];
  // Within a club route, a refused key is followed by another random key.
  let upstream: Response | null = null;
  routes: for (const candidate of attempts) {
    const tried = new Set<string>();
    while (tried.size < KEYS_PER_ROUTE && !signal.aborted) {
      const key = yield* nextKey(candidate, tried);
      if (!key) break;
      tried.add(key);
      const response = yield* send(candidate, key);
      // An unreachable upstream will not answer on another key either.
      if (!response) continue routes;
      void upstream?.body?.cancel().catch(() => { });
      upstream = response;
      route = candidate;
      if (candidate === "byok" && (response.status === 401 || response.status === 403)) yield* invalidateByok;
      if (!FAILOVER_STATUSES.includes(response.status)) break routes;
    }
  }

  if (!upstream) {
    if (signal.aborted) {
      yield* settleNow("aborted");
      return HttpServerResponse.empty({ status: 499, headers: { "x-router-request-id": requestId } });
    }
    yield* settleNow("error");
    return yield* byokUnreadable && attempts.length === 1
      ? chatError(502, "byok_unreadable", "Unable to use your personal Lumen key. Re-add it from Connections.", requestId)
      : chatError(502, "upstream_unreachable", "Unable to reach the upstream.", requestId);
  }

  const served = upstream;
  upstreamAccepted = served.ok || served.status >= 500;
  const upstreamSlug = modelUpstream(model, route)?.slug;
  const publicModel = upstreamSlug !== undefined && upstreamSlug !== chat.model ? chat.model : undefined;
  const respond = (body: BodyInit | null, rewritten = false) => {
    const headers = new Headers(served.headers);
    if (rewritten) {
      headers.delete("content-length");
      headers.delete("content-encoding");
    }
    headers.set("x-router-session", sessionId);
    headers.set("x-router-request-id", requestId);
    return HttpServerResponse.fromWeb(new Response(body, { status: served.status, headers }));
  };

  if (!served.ok || !served.body) {
    const errorText = yield* Effect.promise(() => served.text().catch(() => ""));
    console.error({ event: "upstream_http_error", ...logContext, route, upstreamStatus: served.status, ...upstreamErrorFields(jsonObject(errorText)?.error) });
    yield* settleNow("error");
    return respond(errorText || null);
  }

  const isEventStream = (served.headers.get("content-type") ?? "").includes("text/event-stream");
  if (!chat.stream && isEventStream) {
    return keepAliveCompletion(served.body, {
      requestId,
      sessionId,
      model: publicModel ?? chat.model,
      capture: usageCaptureTransform({
        clientWantsUsage: true,
        publicModel,
        onError: (error) => console.error({ event: "upstream_stream_error", ...logContext, route, upstreamStatus: served.status, ...upstreamErrorFields(error) }),
        onFinish: finish,
      }),
      onInterrupted: () => console.error({ event: "upstream_stream_interrupted", ...logContext, route, upstreamStatus: served.status, clientAborted: signal.aborted }),
      waitUntil: (promise) => execution.waitUntil(promise),
    });
  }

  // An upstream that answered with plain JSON is passed through as is.
  if (!isEventStream) {
    const responseText = yield* Effect.tryPromise(() => served.text()).pipe(Effect.orElseSucceed(() => null));
    if (responseText === null) {
      console.error({ event: "upstream_body_read_error", ...logContext, route, upstreamStatus: served.status, clientAborted: signal.aborted });
      yield* settleNow(signal.aborted ? "aborted" : "error");
      return yield* chatError(502, "upstream_unreachable", "Unable to read the upstream response.", requestId);
    }
    const response = jsonObject(responseText);
    const error = response?.error;
    if (error) console.error({ event: "upstream_body_error", ...logContext, route, upstreamStatus: served.status, ...upstreamErrorFields(error) });
    yield* settleNow(error ? "error" : "ok", parseOpenAiUsage(response?.usage));
    if (publicModel && typeof response?.model === "string" && response.model !== publicModel) {
      return respond(JSON.stringify({ ...response, model: publicModel }), true);
    }
    return respond(responseText);
  }

  // Streams are proxied as web streams. Usage is captured on the way through
  // and settled before the terminal events reach the client.
  const capture = usageCaptureTransform({
    clientWantsUsage: chat.clientWantsUsage,
    publicModel,
    onError: (error) => console.error({ event: "upstream_stream_error", ...logContext, route, upstreamStatus: served.status, ...upstreamErrorFields(error) }),
    onFinish: finish,
  });
  const output = new TransformStream<Uint8Array, Uint8Array>();
  // Errors and client cancellation do not always reach the transformer's
  // flush, so the pump is observed too.
  const pump = served.body.pipeThrough(capture.transform).pipeTo(output.writable).catch(async (error: unknown) => {
    console.error({ event: "upstream_stream_interrupted", ...logContext, route, upstreamStatus: served.status, clientAborted: signal.aborted, errorName: errorName(error) });
    await capture.finish("aborted");
  });
  execution.waitUntil(pump);
  return respond(output.readable, publicModel !== undefined);
});

// Answers a non-streaming client from an upstream event stream. The 200 and
// headers go out at once, whitespace follows every KEEPALIVE_MS while the
// reply is generated, and the folded completion is written last. A stream
// that fails part way ends with an OpenAI error object instead, still under
// the 200 already sent.
function keepAliveCompletion(upstreamBody: ReadableStream<Uint8Array>, options: {
  requestId: string;
  sessionId: string;
  model: string;
  capture: ReturnType<typeof usageCaptureTransform>;
  onInterrupted: () => void;
  waitUntil: (promise: Promise<unknown>) => void;
}) {
  const encoder = new TextEncoder();
  const aggregator = new ChatCompletionAggregator();
  let keepalive: ReturnType<typeof setInterval> | undefined;
  let closed = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const write = (text: string) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(text));
        } catch {
          closed = true;
        }
      };
      keepalive = setInterval(() => write(" "), KEEPALIVE_MS);
      const work = (async () => {
        try {
          const interrupted = !(await aggregateEventStream(upstreamBody.pipeThrough(options.capture.transform), aggregator));
          if (interrupted) options.onInterrupted();
          // No-op when the stream already settled through the transform.
          await options.capture.finish("aborted");
          write(JSON.stringify(aggregator.result({ model: options.model })));
        } finally {
          clearInterval(keepalive);
          if (!closed) {
            closed = true;
            try {
              controller.close();
            } catch {
              // The client already went away.
            }
          }
        }
      })();
      options.waitUntil(work);
    },
    cancel() {
      closed = true;
      clearInterval(keepalive);
    },
  });
  return HttpServerResponse.fromWeb(new Response(body, {
    status: 200,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
      "x-router-session": options.sessionId,
      "x-router-request-id": options.requestId,
    },
  }));
}

function limitReached(reason: DenyReason, snapshot: UsageSnapshot, requestId: string) {
  const window = reason === "weekly_cap" ? snapshot.weekly : snapshot.fiveHour;
  const label = reason === "weekly_cap" ? "Weekly" : "Five-hour";
  const publicUsageWindow = (value: typeof window) => {
    const { usedPercent, resetsInMs } = publicWindow(value, snapshot.pendingMicro);
    return { usedPercent, resetsInMs };
  };
  return HttpServerResponse.jsonUnsafe({
    error: {
      message: `${label} usage allowance reached. It resets in ${formatDuration(window.resetsInMs)}.`,
      type: "rate_limit_error",
      code: "usage_limit_reached",
      param: null,
    },
    usage: { fiveHour: publicUsageWindow(snapshot.fiveHour), weekly: publicUsageWindow(snapshot.weekly) },
  }, {
    status: 429,
    headers: { "retry-after": String(Math.max(1, Math.ceil(window.resetsInMs / 1000))), "x-router-request-id": requestId },
  });
}

function jsonObject(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === "object" ? value as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

function errorName(error: unknown): string | null {
  return error instanceof Error ? diagnosticIdentifier(error.name) : null;
}

function formatDuration(ms: number): string {
  const minutes = Math.max(1, Math.ceil(ms / 60_000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const remainder = minutes % 60;
  if (hours < 48) return remainder ? `${hours}h ${remainder}m` : `${hours}h`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

export const inferenceRoutes = HttpRouter.add("POST", "/inference/v1/chat/completions", handleChat).pipe(
  Layer.provide(inferenceKeyAuth),
);
