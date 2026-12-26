import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Context, Effect, Layer } from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import { Db, UsageCoordinator, WorkerEnv, WorkerExecution } from "../services";
import { catalog } from "../upstreams";
import { encryptSecret } from "../util/secret-box";
import { inferenceRoutes, inferenceTiming } from "./inference";

test.each([
  { model: "router-test-model", firstRoute: "lumen", fallback: "sarvam", weights: { lumen: 70, sarvam: 30 } },
  { model: "router-opencode-test-model", firstRoute: "opencode-go", fallback: "lumen", weights: { lumen: 50, "opencode-go": 50 } },
] as const)("$model uses the fallback when $firstRoute returns 429", async ({ model, firstRoute, fallback, weights }) => {
  if (model === "router-test-model") {
    catalog[model] = {
      ...catalog["glm5.3-flash"]!,
      id: model,
      upstreams: [
        { provider: "lumen", slug: "lumen-model", weight: 70 },
        { provider: "sarvam", slug: "glm5.3-flash", weight: 30 },
      ],
    };
  } else {
    catalog[model] = {
      ...catalog["glm-5.3"]!,
      id: model,
      upstreams: [
        { provider: "lumen", slug: "glm-5.3", weight: 50 },
        { provider: "opencode-go", slug: "glm-5.3", weight: 50 },
      ],
    };
  }
  const db = {
    select: () => ({
      from: () => ({
        leftJoin: () => ({
          where: () => ({ limit: async () => [{ keyId: "test-key", userId: "test-user" }] }),
        }),
      }),
    }),
  };
  const window = { usedMicro: 0, limitMicro: 1000, startMs: 0, resetsInMs: 0 };
  const snapshot = { fiveHour: window, weekly: window, pendingMicro: 0 };
  const services = Layer.mergeAll(
    Layer.succeed(Db, db as unknown as Db["Service"]),
    Layer.succeed(WorkerEnv, { LUMEN_API_KEYS: "lumen-key", SARVAM_API_KEY: "sarvam-key", OPENCODE_GO_API_KEY: "go-key" } as WorkerEnv["Service"]),
    Layer.succeed(UsageCoordinator, {
      admit: (input) => Effect.sync(() => {
        expect(input.model).toBe(model);
        expect(input.upstreamWeights).toEqual(weights);
        return { decision: "admit", route: firstRoute, snapshot } as const;
      }),
      settle: (_userId, input) => Effect.sync(() => {
        expect(input.route).toBe(fallback);
        return snapshot;
      }),
      status: () => Effect.succeed(snapshot),
    }),
  );
  const app = HttpRouter.toWebHandler(inferenceRoutes.pipe(Layer.provide(HttpServer.layerServices), Layer.provide(services)));
  const fetch = spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const body = JSON.parse(String(init?.body));
    const hostname = new URL(String(input)).hostname;
    if (hostname === "opencode.ai") {
      expect(body.model).toBe("glm-5.3");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer go-key");
      return Response.json({ error: { type: "GoUsageLimitError", message: "Go usage limit exceeded" } }, { status: 429 });
    }
    if (hostname === "lumen.ncsa.illinois.edu" && firstRoute === "lumen") {
      expect(body.model).toBe("lumen-model");
      return Response.json({ error: "rate limited" }, { status: 429 });
    }
    if (fallback === "sarvam") {
      expect(hostname).toBe("api.sarvam.ai");
      expect(body).toMatchObject({ model: "glm5.3-flash", reasoning_effort: "low" });
    } else {
      expect(hostname).toBe("lumen.ncsa.illinois.edu");
      expect(body.model).toBe("glm-5.3");
    }
    // Upstreams are asked to stream even for non-streaming clients.
    expect(body).toMatchObject({ stream: true, stream_options: { include_usage: true } });
    const result = { model: body.model, choices: [{ index: 0 }] };
    return new Response(`id: 1\ndata: ${JSON.stringify(result)}\n\ndata: [DONE]\n\n`, {
      headers: { "content-type": "text/event-stream" },
    });
  });
  const context = Context.make(WorkerExecution, { waitUntil() {} } as ExecutionContext);

  try {
    for (const stream of [false, true]) {
      const response = await app.handler(new Request("https://router.test/inference/v1/chat/completions", {
        method: "POST",
        headers: { authorization: "Bearer test-key" },
        body: JSON.stringify({ model, stream, messages: [] }),
      }), context);
      expect(response.status).toBe(200);
      const result = { model, choices: [{ index: 0 }] };
      if (stream) expect(await response.text()).toBe(`id: 1\ndata: ${JSON.stringify(result)}\n\ndata: [DONE]\n\n`);
      else {
        expect(response.headers.get("content-type")).toBe("application/json");
        expect(await response.json()).toMatchObject({
          object: "chat.completion",
          model,
          choices: [{ index: 0, message: { role: "assistant", content: null }, finish_reason: "stop" }],
        });
      }
    }
    expect(fetch).toHaveBeenCalledTimes(4);
  } finally {
    fetch.mockRestore();
    delete catalog[model];
    await app.dispose();
  }
});

test("personal Lumen keys are tried in order until one serves the request", async () => {
  const model = "router-byok-model";
  catalog[model] = { ...catalog["glm5.3-flash"]!, id: model, upstreams: [{ provider: "lumen", slug: "lumen-model" }] };
  const encryptionKey = "test-encryption-key";
  const stored = await Promise.all(["personal-1", "personal-2", "personal-3"].map(async (secret, index) => ({
    id: `byok-${index + 1}`,
    ciphertext: await encryptSecret(secret, encryptionKey),
  })));
  const invalidated: unknown[] = [];
  const db = {
    select: () => ({
      from: () => ({
        leftJoin: () => ({
          where: () => ({ limit: async () => [{ keyId: "test-key", userId: "test-user", byokKeys: JSON.stringify(stored) }] }),
        }),
      }),
    }),
    update: () => ({ set: () => ({ where: async (condition: unknown) => { invalidated.push(condition); } }) }),
  };
  const window = { usedMicro: 0, limitMicro: 1000, startMs: 0, resetsInMs: 0 };
  const snapshot = { fiveHour: window, weekly: window, pendingMicro: 0 };
  const settledRoutes: string[] = [];
  const services = Layer.mergeAll(
    Layer.succeed(Db, db as unknown as Db["Service"]),
    // No club Lumen keys, so the user's own keys are the only route.
    Layer.succeed(WorkerEnv, { BYOK_ENCRYPTION_KEY: encryptionKey } as WorkerEnv["Service"]),
    Layer.succeed(UsageCoordinator, {
      admit: (input) => Effect.sync(() => {
        expect(input.routes).toEqual(["byok"]);
        return { decision: "admit", route: "byok", snapshot } as const;
      }),
      settle: (_userId, input) => Effect.sync(() => {
        settledRoutes.push(input.route);
        return snapshot;
      }),
      status: () => Effect.succeed(snapshot),
    }),
  );
  const app = HttpRouter.toWebHandler(inferenceRoutes.pipe(Layer.provide(HttpServer.layerServices), Layer.provide(services)));
  const used: string[] = [];
  const fetch = spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
    const key = new Headers(init?.headers).get("authorization")!.replace("Bearer ", "");
    used.push(key);
    // The first key is rate limited, the second has been revoked.
    if (key === "personal-1") return Response.json({ error: "rate limited, wait and retry" }, { status: 429 });
    if (key === "personal-2") return Response.json({ error: "invalid key" }, { status: 401 });
    const result = { model: "lumen-model", choices: [{ index: 0 }] };
    return new Response(`data: ${JSON.stringify(result)}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
  });
  const pending: Promise<unknown>[] = [];
  const context = Context.make(WorkerExecution, { waitUntil(promise: Promise<unknown>) { pending.push(promise); } } as ExecutionContext);

  try {
    const response = await app.handler(new Request("https://router.test/inference/v1/chat/completions", {
      method: "POST",
      headers: { authorization: "Bearer test-key" },
      body: JSON.stringify({ model, stream: true, messages: [] }),
    }), context);
    expect(response.status).toBe(200);
    await response.text();
    await Promise.all(pending);
    expect(used).toEqual(["personal-1", "personal-2", "personal-3"]);
    // Only the revoked key is marked invalid; a rate limit is temporary.
    expect(invalidated).toHaveLength(1);
    expect(settledRoutes).toEqual(["byok"]);
  } finally {
    fetch.mockRestore();
    delete catalog[model];
    await app.dispose();
  }
});

function singleRouteApp(settled: { status: string; usage: unknown }[], options: {
  env?: Record<string, string>;
  route?: "lumen" | "opencode-go";
  settledRoutes?: string[];
} = {}) {
  const db = {
    select: () => ({
      from: () => ({
        leftJoin: () => ({
          where: () => ({ limit: async () => [{ keyId: "test-key", userId: "test-user" }] }),
        }),
      }),
    }),
  };
  const window = { usedMicro: 0, limitMicro: 1000, startMs: 0, resetsInMs: 0 };
  const snapshot = { fiveHour: window, weekly: window, pendingMicro: 0 };
  const services = Layer.mergeAll(
    Layer.succeed(Db, db as unknown as Db["Service"]),
    Layer.succeed(WorkerEnv, (options.env ?? { LUMEN_API_KEYS: "lumen-key" }) as WorkerEnv["Service"]),
    Layer.succeed(UsageCoordinator, {
      admit: () => Effect.succeed({ decision: "admit", route: options.route ?? "lumen", snapshot } as const),
      settle: (_userId, input) => Effect.sync(() => {
        settled.push({ status: input.status, usage: input.usage });
        options.settledRoutes?.push(input.route);
        return snapshot;
      }),
      status: () => Effect.succeed(snapshot),
    }),
  );
  const pending: Promise<unknown>[] = [];
  const context = Context.make(WorkerExecution, { waitUntil(promise: Promise<unknown>) { pending.push(promise); } } as ExecutionContext);
  const app = HttpRouter.toWebHandler(inferenceRoutes.pipe(Layer.provide(HttpServer.layerServices), Layer.provide(services)));
  const call = (body: object) => app.handler(new Request("https://router.test/inference/v1/chat/completions", {
    method: "POST",
    headers: { authorization: "Bearer test-key" },
    body: JSON.stringify(body),
  }), context);
  return { app, call, settle: () => Promise.all(pending) };
}

test("non-streaming requests are folded from the upstream stream and billed from its usage", async () => {
  const settled: { status: string; usage: unknown }[] = [];
  const { app, call, settle } = singleRouteApp(settled);
  const usage = { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 };
  const fetch = spyOn(globalThis, "fetch").mockImplementation(async () => new Response([
    `data: ${JSON.stringify({ id: "c1", created: 1, model: "glm-5.4", choices: [{ index: 0, delta: { role: "assistant", reasoning_content: "hm" } }] })}`,
    `data: ${JSON.stringify({ id: "c1", created: 1, model: "glm-5.4", choices: [{ index: 0, delta: { content: "hi" }, finish_reason: "stop" }] })}`,
    `data: ${JSON.stringify({ id: "c1", created: 1, model: "glm-5.4", choices: [], usage })}`,
    "data: [DONE]",
  ].join("\n\n") + "\n\n", { headers: { "content-type": "text/event-stream" } }));
  try {
    const response = await call({ model: "glm-5.4", messages: [] });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      id: "c1",
      object: "chat.completion",
      created: 1,
      model: "glm-5.4",
      choices: [{ index: 0, message: { role: "assistant", content: "hi", reasoning_content: "hm" }, logprobs: null, finish_reason: "stop" }],
      usage,
    });
    await settle();
    expect(settled).toEqual([{ status: "ok", usage: { inputTokens: 10, outputTokens: 20, cachedTokens: 0 } }]);
  } finally {
    fetch.mockRestore();
    await app.dispose();
  }
});

test("a non-streaming request whose upstream stream fails ends with an error object", async () => {
  const settled: { status: string; usage: unknown }[] = [];
  const { app, call, settle } = singleRouteApp(settled);
  const fetch = spyOn(globalThis, "fetch").mockImplementation(async () => new Response(
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "par" } }] })}\n\n` +
    `data: ${JSON.stringify({ error: { message: "overloaded", type: "server_error" } })}\n\n`,
    { headers: { "content-type": "text/event-stream" } },
  ));
  try {
    const response = await call({ model: "glm-5.4", messages: [], stream: false });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ error: { message: "overloaded", type: "server_error", code: null, param: null } });
    await settle();
    expect(settled).toEqual([{ status: "error", usage: null }]);
  } finally {
    fetch.mockRestore();
    await app.dispose();
  }
});

test("an upstream that answers a non-streaming request with JSON is passed through", async () => {
  const settled: { status: string; usage: unknown }[] = [];
  const { app, call, settle } = singleRouteApp(settled);
  const result = { id: "c1", object: "chat.completion", model: "glm-5.4", choices: [], usage: { prompt_tokens: 1, completion_tokens: 2 } };
  const fetch = spyOn(globalThis, "fetch").mockImplementation(async () => Response.json(result));
  try {
    const response = await call({ model: "glm-5.4", messages: [] });
    expect(await response.json()).toEqual(result);
    await settle();
    expect(settled).toEqual([{ status: "ok", usage: { inputTokens: 1, outputTokens: 2, cachedTokens: 0 } }]);
  } finally {
    fetch.mockRestore();
    await app.dispose();
  }
});

describe("slow upstreams", () => {
  const defaults = { ...inferenceTiming };
  const twoRouteModel = "router-slow-two-route";
  beforeEach(() => {
    inferenceTiming.commitGraceMs = 20;
    inferenceTiming.keepaliveMs = 30;
    catalog[twoRouteModel] = {
      ...catalog["glm-5.4"]!,
      id: twoRouteModel,
      upstreams: [
        { provider: "lumen", slug: "glm-5.4", weight: 50 },
        { provider: "opencode-go", slug: "glm-5.3", weight: 50 },
      ],
    };
  });
  afterEach(() => {
    Object.assign(inferenceTiming, defaults);
    delete catalog[twoRouteModel];
  });

  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const usage = { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 };
  const makeEvents = (model: string) => [
    `data: ${JSON.stringify({ id: "c1", created: 1, model, choices: [{ index: 0, delta: { role: "assistant", content: "hi" } }] })}`,
    `data: ${JSON.stringify({ id: "c1", created: 1, model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}`,
    `data: ${JSON.stringify({ id: "c1", created: 1, model, choices: [], usage })}`,
    "data: [DONE]",
  ].map((event) => event + "\n\n");
  const events = makeEvents("glm-5.4");
  const sse = (text: string) => new Response(text, { headers: { "content-type": "text/event-stream" } });
  const keepalives = (text: string) => /^(: keep-alive\n\n)*/.exec(text)![0].length / ": keep-alive\n\n".length;
  // Club keys on both routes, admitted to OpenCode Go first.
  const twoRoutes = { env: { LUMEN_API_KEYS: "lumen-key", OPENCODE_GO_API_KEY: "go-key" }, route: "opencode-go" as const };

  test("a streaming client is committed to a 200 and kept alive until the upstream answers", async () => {
    const settled: { status: string; usage: unknown }[] = [];
    const { app, call, settle } = singleRouteApp(settled);
    const fetch = spyOn(globalThis, "fetch").mockImplementation(async () => {
      await sleep(120);
      return sse(events.join(""));
    });
    try {
      const response = await call({ model: "glm-5.4", messages: [], stream: true });
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("text/event-stream");
      const text = await response.text();
      expect(keepalives(text)).toBeGreaterThanOrEqual(2);
      // Usage was not asked for, so its chunk is hidden.
      expect(text.replace(/^(: keep-alive\n\n)*/, "")).toBe(events[0]! + events[1]! + events[3]!);
      await settle();
      expect(settled).toEqual([{ status: "ok", usage: { inputTokens: 10, outputTokens: 20, cachedTokens: 0 } }]);
    } finally {
      fetch.mockRestore();
      await app.dispose();
    }
  });

  test("keepalive comments fill long gaps between streamed events", async () => {
    const settled: { status: string; usage: unknown }[] = [];
    const { app, call, settle } = singleRouteApp(settled);
    const encoder = new TextEncoder();
    const fetch = spyOn(globalThis, "fetch").mockImplementation(async () => new Response(new ReadableStream({
      async start(controller) {
        // The first event arrives in two pieces with a long gap inside it.
        controller.enqueue(encoder.encode(events[0]!.slice(0, 20)));
        await sleep(100);
        controller.enqueue(encoder.encode(events[0]!.slice(20)));
        await sleep(100);
        controller.enqueue(encoder.encode(events.slice(1).join("")));
        controller.close();
      },
    }), { headers: { "content-type": "text/event-stream" } }));
    try {
      const response = await call({ model: "glm-5.4", messages: [], stream: true, stream_options: { include_usage: true } });
      expect(response.status).toBe(200);
      const text = await response.text();
      const parts = text.split("\n\n").filter(Boolean);
      // Comments only ever sit between whole events.
      expect(parts.filter((part) => part !== ": keep-alive").map((part) => part + "\n\n")).toEqual(events);
      expect(parts.filter((part) => part === ": keep-alive").length).toBeGreaterThanOrEqual(2);
      await settle();
      expect(settled).toEqual([{ status: "ok", usage: { inputTokens: 10, outputTokens: 20, cachedTokens: 0 } }]);
    } finally {
      fetch.mockRestore();
      await app.dispose();
    }
  });

  test("a slow upstream that fails over after the commit still serves the stream", async () => {
    const settled: { status: string; usage: unknown }[] = [];
    const settledRoutes: string[] = [];
    const { app, call, settle } = singleRouteApp(settled, { ...twoRoutes, settledRoutes });
    const fetch = spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      await sleep(80);
      if (new URL(String(input)).hostname === "opencode.ai") {
        return Response.json({ error: { type: "GoUsageLimitError", message: "Go usage limit exceeded" } }, { status: 429 });
      }
      return sse(events.join(""));
    });
    try {
      const response = await call({ model: twoRouteModel, messages: [], stream: true, stream_options: { include_usage: true } });
      expect(response.status).toBe(200);
      const text = await response.text();
      expect(keepalives(text)).toBeGreaterThanOrEqual(2);
      expect(text.replace(/^(: keep-alive\n\n)*/, "")).toBe(makeEvents(twoRouteModel).join(""));
      expect(fetch).toHaveBeenCalledTimes(2);
      await settle();
      expect(settled).toEqual([{ status: "ok", usage: { inputTokens: 10, outputTokens: 20, cachedTokens: 0 } }]);
      expect(settledRoutes).toEqual(["lumen"]);
    } finally {
      fetch.mockRestore();
      await app.dispose();
    }
  });

  test("a request whose every upstream fails after the commit ends with an error event", async () => {
    const settled: { status: string; usage: unknown }[] = [];
    const { app, call, settle } = singleRouteApp(settled, twoRoutes);
    const fetch = spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      await sleep(60);
      return new URL(String(input)).hostname === "opencode.ai"
        ? Response.json({ error: { type: "GoUsageLimitError", message: "Go usage limit exceeded" } }, { status: 429 })
        : Response.json({ error: { message: "rate limited", type: "rate_limit_error", code: "rate_limited" } }, { status: 429 });
    });
    try {
      const response = await call({ model: twoRouteModel, messages: [], stream: true });
      expect(response.status).toBe(200);
      const text = await response.text();
      expect(keepalives(text)).toBeGreaterThanOrEqual(1);
      const error = { error: { message: "rate limited", type: "rate_limit_error", code: "rate_limited", param: null } };
      expect(text.replace(/^(: keep-alive\n\n)*/, "")).toBe(`data: ${JSON.stringify(error)}\n\ndata: [DONE]\n\n`);
      expect(fetch).toHaveBeenCalledTimes(2);
      await settle();
      expect(settled).toEqual([{ status: "error", usage: null }]);
    } finally {
      fetch.mockRestore();
      await app.dispose();
    }
  });

  test("an unreachable upstream after the commit ends with an error event", async () => {
    const settled: { status: string; usage: unknown }[] = [];
    const { app, call, settle } = singleRouteApp(settled);
    const fetch = spyOn(globalThis, "fetch").mockImplementation(async () => {
      await sleep(60);
      throw new TypeError("network down");
    });
    try {
      const response = await call({ model: "glm-5.4", messages: [], stream: true });
      expect(response.status).toBe(200);
      const text = await response.text();
      const error = { error: { message: "Unable to reach the upstream.", type: "server_error", code: "upstream_unreachable", param: null } };
      expect(text.replace(/^(: keep-alive\n\n)*/, "")).toBe(`data: ${JSON.stringify(error)}\n\ndata: [DONE]\n\n`);
      await settle();
      expect(settled).toEqual([{ status: "error", usage: null }]);
    } finally {
      fetch.mockRestore();
      await app.dispose();
    }
  });

  test("a client that leaves while waiting stops the attempts and settles as aborted", async () => {
    const settled: { status: string; usage: unknown }[] = [];
    const { app, call, settle } = singleRouteApp(settled);
    let upstreamAborted = false;
    const fetch = spyOn(globalThis, "fetch").mockImplementation((_input, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        upstreamAborted = true;
        reject(new DOMException("aborted", "AbortError"));
      });
    }));
    try {
      const response = await call({ model: "glm-5.4", messages: [], stream: true });
      expect(response.status).toBe(200);
      const reader = response.body!.getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toBe(": keep-alive\n\n");
      await reader.cancel();
      await settle();
      expect(upstreamAborted).toBe(true);
      expect(settled).toEqual([{ status: "aborted", usage: null }]);
    } finally {
      fetch.mockRestore();
      await app.dispose();
    }
  });

  test("an upstream that fails fast keeps its real status", async () => {
    const settled: { status: string; usage: unknown }[] = [];
    const { app, call, settle } = singleRouteApp(settled);
    inferenceTiming.commitGraceMs = 5_000;
    const error = { error: { message: "bad request", type: "invalid_request_error" } };
    const fetch = spyOn(globalThis, "fetch").mockImplementation(async () => Response.json(error, { status: 400 }));
    try {
      for (const stream of [true, false]) {
        const response = await call({ model: "glm-5.4", messages: [], stream });
        expect(response.status).toBe(400);
        expect(await response.json()).toEqual(error);
      }
      await settle();
      expect(settled).toEqual([{ status: "error", usage: null }, { status: "error", usage: null }]);
    } finally {
      fetch.mockRestore();
      await app.dispose();
    }
  });

  test("a non-streaming client gets whitespace while waiting, then the completion", async () => {
    const settled: { status: string; usage: unknown }[] = [];
    const { app, call, settle } = singleRouteApp(settled);
    const fetch = spyOn(globalThis, "fetch").mockImplementation(async () => {
      await sleep(120);
      return sse(events.join(""));
    });
    try {
      const response = await call({ model: "glm-5.4", messages: [] });
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("application/json");
      const text = await response.text();
      expect(/^ {2,}\{/.test(text)).toBe(true);
      expect(JSON.parse(text)).toMatchObject({
        id: "c1",
        object: "chat.completion",
        choices: [{ index: 0, message: { role: "assistant", content: "hi" }, finish_reason: "stop" }],
        usage,
      });
      await settle();
      expect(settled).toEqual([{ status: "ok", usage: { inputTokens: 10, outputTokens: 20, cachedTokens: 0 } }]);
    } finally {
      fetch.mockRestore();
      await app.dispose();
    }
  });

  test("a non-streaming client whose upstream fails after the commit gets an error object", async () => {
    const settled: { status: string; usage: unknown }[] = [];
    const { app, call, settle } = singleRouteApp(settled);
    const fetch = spyOn(globalThis, "fetch").mockImplementation(async () => {
      await sleep(60);
      return new Response("upstream exploded", { status: 503 });
    });
    try {
      const response = await call({ model: "glm-5.4", messages: [] });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ error: { message: "upstream exploded", type: "server_error", code: "upstream_error", param: null } });
      await settle();
      expect(settled).toEqual([{ status: "error", usage: null }]);
    } finally {
      fetch.mockRestore();
      await app.dispose();
    }
  });
});

describe("stream interruptions", () => {
  const encoder = new TextEncoder();
  const first = `data: ${JSON.stringify({ id: "c1", created: 1, model: "glm-5.4", choices: [{ index: 0, delta: { role: "assistant", content: "hi" } }] })}\n\n`;
  const interruptions = (log: ReturnType<typeof spyOn>) =>
    log.mock.calls.filter(([entry]) => (entry as { event?: string } | undefined)?.event === "upstream_stream_interrupted");

  test("a streaming client that disconnects is settled as aborted without logging an upstream interruption", async () => {
    const settled: { status: string; usage: unknown }[] = [];
    const { app, call, settle } = singleRouteApp(settled);
    let upstreamCancelled = false;
    const log = spyOn(console, "error").mockImplementation(() => { });
    const fetch = spyOn(globalThis, "fetch").mockImplementation(async () => new Response(new ReadableStream({
      start(controller) {
        // The upstream answers at once, then keeps generating.
        controller.enqueue(encoder.encode(first));
      },
      cancel() {
        upstreamCancelled = true;
      },
    }), { headers: { "content-type": "text/event-stream" } }));
    try {
      const response = await call({ model: "glm-5.4", messages: [], stream: true });
      expect(response.status).toBe(200);
      const reader = response.body!.getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toBe(first);
      await reader.cancel();
      await settle();
      expect(upstreamCancelled).toBe(true);
      expect(settled).toEqual([{ status: "aborted", usage: null }]);
      expect(interruptions(log)).toEqual([]);
    } finally {
      log.mockRestore();
      fetch.mockRestore();
      await app.dispose();
    }
  });

  test("an upstream stream that fails part way is logged as interrupted", async () => {
    const settled: { status: string; usage: unknown }[] = [];
    const { app, call, settle } = singleRouteApp(settled);
    const log = spyOn(console, "error").mockImplementation(() => { });
    const fetch = spyOn(globalThis, "fetch").mockImplementation(async () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(first));
        setTimeout(() => controller.error(new TypeError("Network connection lost.")), 10);
      },
    }), { headers: { "content-type": "text/event-stream" } }));
    try {
      const response = await call({ model: "glm-5.4", messages: [], stream: true });
      expect(response.status).toBe(200);
      await response.text().catch(() => { });
      await settle();
      expect(settled).toEqual([{ status: "aborted", usage: null }]);
      expect(interruptions(log)).toHaveLength(1);
      expect(interruptions(log)[0]![0]).toMatchObject({ clientAborted: false, errorName: "TypeError" });
    } finally {
      log.mockRestore();
      fetch.mockRestore();
      await app.dispose();
    }
  });
});
