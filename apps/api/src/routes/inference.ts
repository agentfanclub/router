import { eq } from "drizzle-orm";
import { Effect, Layer, Schema } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { byokKey } from "../db/schema";
import type { DenyReason, UsageSnapshot } from "../do/user-usage";
import { OpenAiError } from "../http";
import { ApiKeyIdentity, inferenceKeyAuth } from "../middleware/api-key-auth";
import { Db, query, UsageCoordinator, WorkerEnv, WorkerExecution } from "../services";
import { catalog, modelUpstream, upstreamKeys, upstreams, type CatalogModel, type ModelCost, type UpstreamRoute } from "../upstreams";
import { decryptSecret } from "../util/secret-box";
import { aggregateEventStream, ChatCompletionAggregator, toErrorBody } from "../util/sse-aggregate";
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

// How often a reply that is still being generated sends a keepalive (an SSE
// comment for streams, a whitespace byte for non-streaming replies) when
// nothing else was written, so proxies with idle timeouts (Cloudflare's is
// ~100s) keep the connection open.
const KEEPALIVE_MS = 20_000;
const KEEPALIVE_COMMENT = ": keep-alive\n\n";

// How long the router waits for an upstream to answer before it commits to a
// 200 and keeps the client alive instead. Upstreams that answer within it,
// fast errors included, are relayed with their real status. Some take minutes
// just to send headers.
const COMMIT_GRACE_MS = 15_000;

// Overridable so tests can run with short timers.
export const inferenceTiming = { commitGraceMs: COMMIT_GRACE_MS, keepaliveMs: KEEPALIVE_MS };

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
  const { signal: requestSignal } = yield* HttpServerRequest.toWeb(request);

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
  // order, then the user's own keys when they can serve the model.
  const clubUpstreams = model.upstreams.filter(({ provider }) => upstreamKeys(env, provider).length > 0);
  const routes: UpstreamRoute[] = clubUpstreams.map(({ provider }) => provider);
  if (identity.byok.length > 0 && env.BYOK_ENCRYPTION_KEY && modelUpstream(model, "byok")) routes.push("byok");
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

  // Upstream attempts stop when the client goes away, including when it
  // cancels a response that was committed before any upstream answered.
  const upstreamAbort = new AbortController();
  if (requestSignal.aborted) upstreamAbort.abort();
  else requestSignal.addEventListener("abort", () => upstreamAbort.abort(), { once: true });
  const signal = upstreamAbort.signal;

  let byokUnreadable = 0;

  // How many keys a route may try before failing over to the next route.
  // Every one of the user's own keys is tried, in the order they set.
  const keyLimit = (candidate: UpstreamRoute) => candidate === "byok" ? identity.byok.length : KEYS_PER_ROUTE;

  // The next key to try on a route, or null when the route has none left.
  // `id` is what `tried` records: the stored key's id for the user's own
  // keys, the key itself for club keys. Personal keys that cannot be
  // decrypted are recorded as tried and skipped.
  const nextKey = Effect.fn(function* (candidate: UpstreamRoute, tried: Set<string>) {
    if (candidate === "byok") {
      for (const stored of identity.byok) {
        if (tried.has(stored.id)) continue;
        const secret = yield* Effect.tryPromise(() => decryptSecret(stored.ciphertext, env.BYOK_ENCRYPTION_KEY!)).pipe(
          Effect.orElseSucceed(() => null),
        );
        if (secret !== null) return { id: stored.id, secret };
        tried.add(stored.id);
        byokUnreadable++;
      }
      return null;
    }
    // A random untried key. Random choice evens out across per-key rate
    // limits without tracking usage.
    const keys = upstreamKeys(env, candidate).filter((key) => !tried.has(key));
    if (keys.length === 0) return null;
    const key = keys[Math.floor(Math.random() * keys.length)]!;
    return { id: key, secret: key };
  });

  let attempt = 0;
  let attemptRoute: UpstreamRoute = decision.route;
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

    attemptRoute = candidate;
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
  const invalidateByok = (id: string) => query((db) => db.update(byokKey).set({ status: "invalid" }).where(eq(byokKey.id, id))).pipe(
    Effect.tapError((error) => Effect.sync(() => console.error({ event: "byok_invalidation_error", ...logContext, errorName: errorName(error.cause) }))),
    Effect.ignore,
  );

  // Start on the admitted route and fail over through the rest in priority
  // order. A request admitted to the user's own key is over the club
  // allowance and never falls back onto a club route. Within a club route, a
  // refused key is followed by another random key; the user's own keys are
  // tried in the order they set. A request that ends without a response is
  // settled here.
  const attempts = decision.route === "byok"
    ? ["byok" as const]
    : [decision.route, ...routes.filter((candidate) => candidate !== decision.route)];
  const resolveUpstream = Effect.gen(function* () {
    let upstream: Response | null = null;
    routes: for (const candidate of attempts) {
      const tried = new Set<string>();
      while (tried.size < keyLimit(candidate) && !signal.aborted) {
        const key = yield* nextKey(candidate, tried);
        if (!key) break;
        tried.add(key.id);
        const response = yield* send(candidate, key.secret);
        // An unreachable upstream will not answer on another key either.
        if (!response) continue routes;
        void upstream?.body?.cancel().catch(() => { });
        upstream = response;
        route = candidate;
        const refusedByok = candidate === "byok" && (response.status === 401 || response.status === 403);
        if (refusedByok) yield* invalidateByok(key.id);
        if (!FAILOVER_STATUSES.includes(response.status) && !refusedByok) break routes;
      }
    }

    if (!upstream) {
      if (signal.aborted) {
        yield* settleNow("aborted");
        return { kind: "aborted" } as const;
      }
      yield* settleNow("error");
      const error = decision.route === "byok" && byokUnreadable === identity.byok.length
        ? chatError(502, "byok_unreadable", "Unable to use your personal Lumen key. Re-add it from Connections.", requestId)
        : chatError(502, "upstream_unreachable", "Unable to reach the upstream.", requestId);
      return { kind: "failed", error } as const;
    }
    upstreamAccepted = upstream.ok || upstream.status >= 500;
    return { kind: "served", response: upstream } as const;
  });

  // Failover runs detached from this handler, so it can keep going after a
  // 200 has been committed to the client.
  type Outcome = { kind: "aborted" } | { kind: "failed"; error: OpenAiError } | { kind: "served"; response: Response };
  let resolved = false;
  const outcome: Promise<Outcome> = Effect.runPromiseWith(yield* Effect.context<Db>())(resolveUpstream)
    .catch(async (error: unknown): Promise<Outcome> => {
      console.error({ event: "inference_resolve_error", ...logContext, errorName: errorName(error) });
      await finish("error", null);
      return { kind: "failed", error: chatError(502, "upstream_unreachable", "Unable to reach the upstream.", requestId) };
    })
    .finally(() => {
      resolved = true;
    });

  const isEventStream = (served: Response) => (served.headers.get("content-type") ?? "").includes("text/event-stream");
  const publicModelFor = () => {
    const upstreamSlug = modelUpstream(model, route)?.slug;
    return upstreamSlug !== undefined && upstreamSlug !== chat.model ? chat.model : undefined;
  };
  // Streams are proxied as web streams. Usage is captured on the way through
  // and settled before the terminal events reach the client.
  const streamSource = (served: Response & { body: ReadableStream<Uint8Array> }, clientWantsUsage: boolean): EventSource => {
    const capture = usageCaptureTransform({
      clientWantsUsage,
      publicModel: publicModelFor(),
      onError: (error) => console.error({ event: "upstream_stream_error", ...logContext, route, upstreamStatus: served.status, ...upstreamErrorFields(error) }),
      onFinish: finish,
    });
    return {
      events: served.body.pipeThrough(capture.transform),
      finish: capture.finish,
      onInterrupted: (error) => console.error({
        event: "upstream_stream_interrupted", ...logContext, route, upstreamStatus: served.status, clientAborted: signal.aborted,
        ...(error === undefined ? {} : { errorName: errorName(error) }),
      }),
    };
  };
  // An upstream error response, logged and settled.
  const readUpstreamError = async (served: Response) => {
    const errorText = await served.text().catch(() => "");
    console.error({ event: "upstream_http_error", ...logContext, route, upstreamStatus: served.status, ...upstreamErrorFields(jsonObject(errorText)?.error) });
    await finish("error", null);
    return errorText;
  };
  // A plain JSON upstream reply, settled from its usage. Null when it could
  // not be read.
  const readUpstreamJson = async (served: Response) => {
    const responseText = await served.text().catch(() => null);
    if (responseText === null) {
      console.error({ event: "upstream_body_read_error", ...logContext, route, upstreamStatus: served.status, clientAborted: signal.aborted });
      await finish(signal.aborted ? "aborted" : "error", null);
      return null;
    }
    const response = jsonObject(responseText);
    const error = response?.error;
    if (error) console.error({ event: "upstream_body_error", ...logContext, route, upstreamStatus: served.status, ...upstreamErrorFields(error) });
    await finish(error ? "error" : "ok", parseOpenAiUsage(response?.usage));
    const publicModel = publicModelFor();
    const rewritten = publicModel !== undefined && typeof response?.model === "string" && response.model !== publicModel;
    return { text: rewritten ? JSON.stringify({ ...response, model: publicModel }) : responseText, response, rewritten };
  };
  const unreadable = () => chatError(502, "upstream_unreachable", "Unable to read the upstream response.", requestId);

  // Wait briefly for the upstream. Anything that answers in time, fast
  // errors included, gets the same response and status as it always has.
  let graceTimer: ReturnType<typeof setTimeout> | undefined;
  const early = yield* Effect.promise(() => Promise.race([
    outcome,
    new Promise<null>((resolve) => {
      graceTimer = setTimeout(() => resolve(null), inferenceTiming.commitGraceMs);
    }),
  ]));
  clearTimeout(graceTimer);

  if (early) {
    if (early.kind === "aborted") return HttpServerResponse.empty({ status: 499, headers: { "x-router-request-id": requestId } });
    if (early.kind === "failed") return yield* early.error;

    const served = early.response;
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
      const errorText = yield* Effect.promise(() => readUpstreamError(served));
      return respond(errorText || null);
    }
    const streaming = served as Response & { body: ReadableStream<Uint8Array> };

    if (!chat.stream && isEventStream(served)) {
      return committedResponse(keepAliveCompletion(Promise.resolve(streamSource(streaming, true)), {
        model: chat.model,
        waitUntil: (promise) => execution.waitUntil(promise),
      }), "application/json", sessionId, requestId);
    }

    // An upstream that answered with plain JSON is passed through as is.
    if (!isEventStream(served)) {
      const json = yield* Effect.promise(() => readUpstreamJson(served));
      if (!json) return yield* unreadable();
      return respond(json.text, json.rewritten);
    }

    // Comments may be added between events, so the length can change.
    return respond(keepAliveEventStream(Promise.resolve(streamSource(streaming, chat.clientWantsUsage)), {
      waitUntil: (promise) => execution.waitUntil(promise),
    }), true);
  }

  // The upstream is slow to answer. Commit to a 200 now so proxies with idle
  // timeouts (Cloudflare's is ~100s) keep the connection open, and keep it
  // alive while failover carries on. A request that then fails ends with an
  // OpenAI error object inside the 200.
  console.info({ event: "client_committed_early", ...logContext, route: attemptRoute, attempt, graceMs: inferenceTiming.commitGraceMs });
  const sse = chat.stream;
  const errorPayload = (body: unknown) => sse ? `data: ${JSON.stringify(body)}\n\ndata: [DONE]\n\n` : JSON.stringify(body);
  const committedSource = async (result: Outcome): Promise<EventSource> => {
    if (result.kind === "aborted") return { text: "" };
    if (result.kind === "failed") return { text: errorPayload(result.error.body) };
    const served = result.response;
    if (!served.ok || !served.body) {
      const errorText = await readUpstreamError(served);
      const error = jsonObject(errorText)?.error
        ?? { message: errorText.trim() || `The upstream returned HTTP ${served.status}.`, type: "server_error", code: "upstream_error" };
      return { text: errorPayload(toErrorBody(error)) };
    }
    if (isEventStream(served)) return streamSource(served as Response & { body: ReadableStream<Uint8Array> }, sse ? chat.clientWantsUsage : true);
    const json = await readUpstreamJson(served);
    if (!json) return { text: errorPayload(unreadable().body) };
    if (!sse) return { text: json.text };
    if (json.response?.error || !json.response) return { text: errorPayload(toErrorBody(json.response?.error)) };
    return { text: `data: ${JSON.stringify(completionAsChunk(JSON.parse(json.text) as Record<string, unknown>, chat.clientWantsUsage))}\n\ndata: [DONE]\n\n` };
  };
  const options = {
    waitUntil: (promise: Promise<unknown>) => execution.waitUntil(promise),
    // A client that leaves before any upstream answered stops the attempts.
    onCancel: () => {
      if (!resolved) upstreamAbort.abort();
    },
    primed: true,
  };
  const source = outcome.then(committedSource);
  return sse
    ? committedResponse(keepAliveEventStream(source, options), "text/event-stream", sessionId, requestId)
    : committedResponse(keepAliveCompletion(source, { ...options, model: chat.model }), "application/json", sessionId, requestId);
});

// What a kept-alive body reads: upstream events already passed through usage
// capture, or a final payload written as is.
type EventSource =
  | {
    events: ReadableStream<Uint8Array>;
    finish: (status: "ok" | "error" | "aborted") => Promise<void>;
    onInterrupted: (error?: unknown) => void;
  }
  | { text: string };

interface KeepAliveOptions {
  waitUntil: (promise: Promise<unknown>) => void;
  // Called when the client cancels the body.
  onCancel?: () => void;
  // Send the first keepalive at once rather than after one interval.
  primed?: boolean;
}

function committedResponse(body: ReadableStream<Uint8Array>, contentType: string, sessionId: string, requestId: string) {
  return HttpServerResponse.fromWeb(new Response(body, {
    status: 200,
    headers: {
      "content-type": contentType,
      "cache-control": "no-store",
      "x-router-session": sessionId,
      "x-router-request-id": requestId,
    },
  }));
}

// Answers a non-streaming client. Whitespace goes out every keepalive
// interval while the source is awaited and the reply is generated, and the
// folded completion is written last. A source that fails ends with an OpenAI
// error object instead, still under the 200 already sent. JSON parsers skip
// the leading whitespace.
function keepAliveCompletion(source: Promise<EventSource>, options: KeepAliveOptions & { model: string }): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const aggregator = new ChatCompletionAggregator();
  let keepalive: ReturnType<typeof setInterval> | undefined;
  let closed = false;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      const write = (text: string) => {
        if (closed || !text) return;
        try {
          controller.enqueue(encoder.encode(text));
        } catch {
          closed = true;
        }
      };
      if (options.primed) write(" ");
      keepalive = setInterval(() => write(" "), inferenceTiming.keepaliveMs);
      const work = (async () => {
        try {
          const resolved = await source.catch(() => ({ text: JSON.stringify(toErrorBody(undefined)) }));
          if ("text" in resolved) {
            write(resolved.text);
            return;
          }
          const interrupted = !(await aggregateEventStream(resolved.events, aggregator));
          if (interrupted) resolved.onInterrupted();
          // No-op when the stream already settled through the transform.
          await resolved.finish("aborted");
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
      options.onCancel?.();
    },
  });
}

// Answers a streaming client. Upstream events are forwarded as they arrive,
// and an SSE comment goes out whenever nothing was written for a keepalive
// interval, before the first event or between events. Usage capture only
// emits whole events, so a comment never lands inside one.
function keepAliveEventStream(source: Promise<EventSource>, options: KeepAliveOptions): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const comment = encoder.encode(KEEPALIVE_COMMENT);
  let keepalive: ReturnType<typeof setInterval> | undefined;
  let closed = false;
  let resolved: EventSource | undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      let wrote = false;
      const write = (bytes: Uint8Array) => {
        if (closed || bytes.byteLength === 0) return;
        try {
          controller.enqueue(bytes);
          wrote = true;
        } catch {
          closed = true;
        }
      };
      if (options.primed) write(comment);
      keepalive = setInterval(() => {
        if (!wrote) write(comment);
        wrote = false;
      }, inferenceTiming.keepaliveMs);
      const work = (async () => {
        let failure: unknown;
        try {
          resolved = await source.catch(() => ({ text: `data: ${JSON.stringify(toErrorBody(undefined))}\n\ndata: [DONE]\n\n` }));
          if ("text" in resolved) {
            write(encoder.encode(resolved.text));
            return;
          }
          if (closed) {
            // The client left while the upstream was being resolved.
            await resolved.events.cancel().catch(() => { });
            await resolved.finish("aborted");
            return;
          }
          reader = resolved.events.getReader();
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            write(value);
          }
        } catch (error) {
          // Errors and client cancellation do not always reach the
          // transformer's flush, so they are settled here too.
          if (resolved && "events" in resolved) {
            if (!closed) resolved.onInterrupted(error);
            await resolved.finish("aborted");
          }
          failure = error;
        } finally {
          clearInterval(keepalive);
          if (!closed) {
            closed = true;
            try {
              if (failure === undefined) controller.close();
              else controller.error(failure);
            } catch {
              // The client already went away.
            }
          }
        }
      })();
      options.waitUntil(work);
    },
    async cancel(reason) {
      closed = true;
      clearInterval(keepalive);
      options.onCancel?.();
      // The client left. That is not an upstream interruption, so it is only
      // settled as aborted, as before keepalives.
      if (resolved && "events" in resolved) {
        await reader?.cancel(reason).catch(() => { });
        await resolved.finish("aborted");
      }
    },
  });
}

// A chat.completion from an upstream that ignored `stream: true`, as the one
// chunk a streaming client expects.
function completionAsChunk(completion: Record<string, unknown>, includeUsage: boolean): Record<string, unknown> {
  const { usage, choices, ...rest } = completion;
  return {
    ...rest,
    object: "chat.completion.chunk",
    choices: Array.isArray(choices)
      ? choices.map((choice: { index?: unknown; message?: unknown; finish_reason?: unknown; logprobs?: unknown }) => ({
        index: choice.index ?? 0,
        delta: choice.message ?? {},
        logprobs: choice.logprobs ?? null,
        finish_reason: choice.finish_reason ?? null,
      }))
      : [],
    ...(includeUsage && usage !== undefined ? { usage } : {}),
  };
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
