import { expect, test } from "bun:test";
import { aggregateEventStream, ChatCompletionAggregator } from "./sse-aggregate";

const sse = (...events: (string | object)[]) => events
  .map((event) => typeof event === "string" ? event : `data: ${JSON.stringify(event)}`)
  .join("\n\n") + "\n\n";

function streamOf(text: string, chunkSize = 7): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  let offset = 0;
  return new ReadableStream({
    pull(controller) {
      if (offset >= bytes.length) return controller.close();
      controller.enqueue(bytes.slice(offset, offset + chunkSize));
      offset += chunkSize;
    },
  });
}

async function aggregate(text: string) {
  const aggregator = new ChatCompletionAggregator();
  const completed = await aggregateEventStream(streamOf(text), aggregator);
  return { completed, result: aggregator.result({ model: "fallback-model", now: 1_700_000_000_000 }) };
}

const chunk = (delta: object, extra: object = {}) => ({
  id: "chatcmpl-1", object: "chat.completion.chunk", created: 1_700_000_123, model: "m",
  choices: [{ index: 0, delta, finish_reason: null }], ...extra,
});

test("folds content, reasoning, finish_reason and usage into one completion", async () => {
  const usage = { prompt_tokens: 12, completion_tokens: 34, total_tokens: 46 };
  const { completed, result } = await aggregate(sse(
    chunk({ role: "assistant", content: "" }),
    chunk({ reasoning_content: "thinking " }),
    chunk({ reasoning_content: "hard" }),
    chunk({ content: "Hello" }),
    chunk({ content: ", world" }),
    { ...chunk({}), choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
    { id: "chatcmpl-1", object: "chat.completion.chunk", created: 1_700_000_123, model: "m", choices: [], usage },
    "data: [DONE]",
  ));
  expect(completed).toBe(true);
  expect(result).toEqual({
    id: "chatcmpl-1",
    object: "chat.completion",
    created: 1_700_000_123,
    model: "m",
    choices: [{
      index: 0,
      message: { role: "assistant", content: "Hello, world", reasoning_content: "thinking hard" },
      logprobs: null,
      finish_reason: "stop",
    }],
    usage,
  });
});

test("aggregates tool calls by index with concatenated arguments", async () => {
  const { result } = await aggregate(sse(
    chunk({ role: "assistant", tool_calls: [{ index: 0, id: "call_a", type: "function", function: { name: "read", arguments: "" } }] }),
    chunk({ tool_calls: [{ index: 1, id: "call_b", type: "function", function: { name: "write", arguments: "{\"pa" } }] }),
    chunk({ tool_calls: [{ index: 0, function: { arguments: "{\"path\":" } }] }),
    chunk({ tool_calls: [{ index: 0, function: { arguments: "\"a.txt\"}" } }] }),
    chunk({ tool_calls: [{ index: 1, function: { arguments: "th\":\"b\"}" } }] }),
    { ...chunk({}), choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
    "data: [DONE]",
  ));
  expect(result).toMatchObject({
    choices: [{
      message: {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "call_a", type: "function", function: { name: "read", arguments: "{\"path\":\"a.txt\"}" } },
          { id: "call_b", type: "function", function: { name: "write", arguments: "{\"path\":\"b\"}" } },
        ],
      },
      finish_reason: "tool_calls",
    }],
  });
});

test("keeps the reasoning field name the upstream used and handles CRLF events", async () => {
  const text = sse(chunk({ reasoning: "r" }), chunk({ content: "c" }), "data: [DONE]").replace(/\n/g, "\r\n");
  const { result } = await aggregate(text);
  expect(result).toMatchObject({ choices: [{ message: { content: "c", reasoning: "r" }, finish_reason: "stop" }] });
  expect((result as { choices: { message: object }[] }).choices[0]!.message).not.toHaveProperty("reasoning_content");
});

test("fills in id, created and model when the upstream omits them", async () => {
  const { result } = await aggregate(sse({ choices: [{ delta: { content: "x" }, finish_reason: "length" }] }));
  expect(result).toMatchObject({
    object: "chat.completion",
    created: 1_700_000_000,
    model: "fallback-model",
    choices: [{ index: 0, message: { content: "x" }, finish_reason: "length" }],
  });
  expect((result as { id: string }).id).toStartWith("chatcmpl-");
});

test("a mid-stream error becomes an OpenAI error object", async () => {
  const { result } = await aggregate(sse(
    chunk({ content: "partial" }),
    { error: { message: "upstream overloaded", type: "server_error", code: 503 } },
    chunk({ content: "ignored" }),
    "data: [DONE]",
  ));
  expect(result).toEqual({ error: { message: "upstream overloaded", type: "server_error", code: "503", param: null } });
});

test("an event: error without JSON becomes an OpenAI error object", async () => {
  const { result } = await aggregate(sse(chunk({ content: "partial" }), "event: error\ndata: boom"));
  expect(result).toEqual({ error: { message: "boom", type: "server_error", code: null, param: null } });
});

test("a stream that ends before finishing is reported as interrupted", async () => {
  const { completed, result } = await aggregate(sse(chunk({ content: "partial" })));
  expect(completed).toBe(true);
  expect(result).toMatchObject({ error: { code: "upstream_stream_interrupted" } });
});

test("a stream that fails to read is reported as interrupted", async () => {
  const aggregator = new ChatCompletionAggregator();
  const encoder = new TextEncoder();
  let sent = false;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent) return controller.error(new Error("network"));
      sent = true;
      controller.enqueue(encoder.encode(sse(chunk({ content: "partial" }))));
    },
  });
  expect(await aggregateEventStream(stream, aggregator)).toBe(false);
  expect(aggregator.result({ model: "m" })).toMatchObject({ error: { code: "upstream_stream_interrupted", type: "server_error" } });
});
