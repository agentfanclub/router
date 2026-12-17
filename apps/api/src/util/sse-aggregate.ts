// Folds an OpenAI chat completion event stream back into the single
// `chat.completion` object a non-streaming client expects. The router asks
// upstreams to stream even when the client did not, so long replies keep the
// connection alive instead of idling past proxy timeouts.

interface ToolCall {
  index: number;
  id?: string;
  type?: string;
  function: { name?: string; arguments: string };
}

interface Choice {
  index: number;
  role: string;
  content: string | null;
  reasoning_content?: string;
  reasoning?: string;
  tool_calls: ToolCall[];
  finish_reason: unknown;
}

export interface AggregatedError {
  error: { message: string; type: string; code: string | null; param: null } & Record<string, unknown>;
}

export class ChatCompletionAggregator {
  private id: string | undefined;
  private model: string | undefined;
  private created: number | undefined;
  private systemFingerprint: unknown;
  private usage: unknown;
  private choices = new Map<number, Choice>();
  private error: AggregatedError | undefined;
  private done = false;

  // Feeds one SSE event: the `data:` payload plus whether it was `event: error`.
  event(data: string, isErrorEvent = false): void {
    if (this.error) return;
    if (data.trim() === "[DONE]") {
      this.done = true;
      return;
    }
    let chunk: Record<string, unknown> | undefined;
    try {
      const value: unknown = JSON.parse(data);
      if (value && typeof value === "object") chunk = value as Record<string, unknown>;
    } catch {
      // Ignore non-JSON payloads unless they are flagged as errors.
    }
    if (chunk?.error != null || isErrorEvent) {
      this.error = toErrorBody(chunk?.error ?? (data || undefined));
      return;
    }
    if (!chunk) return;
    this.chunk(chunk);
  }

  chunk(chunk: Record<string, unknown>): void {
    if (typeof chunk.id === "string" && !this.id) this.id = chunk.id;
    if (typeof chunk.model === "string") this.model = chunk.model;
    if (typeof chunk.created === "number" && this.created === undefined) this.created = chunk.created;
    if (chunk.system_fingerprint != null) this.systemFingerprint = chunk.system_fingerprint;
    if (chunk.usage != null) this.usage = chunk.usage;
    if (!Array.isArray(chunk.choices)) return;
    chunk.choices.forEach((raw, position) => {
      if (!raw || typeof raw !== "object") return;
      const entry = raw as { index?: unknown; delta?: unknown; message?: unknown; finish_reason?: unknown };
      const index = typeof entry.index === "number" ? entry.index : position;
      let choice = this.choices.get(index);
      if (!choice) {
        choice = { index, role: "assistant", content: null, tool_calls: [], finish_reason: null };
        this.choices.set(index, choice);
      }
      const delta = (entry.delta ?? entry.message) as Record<string, unknown> | undefined;
      if (delta && typeof delta === "object") applyDelta(choice, delta);
      if (entry.finish_reason != null) choice.finish_reason = entry.finish_reason;
    });
  }

  // Marks the stream as cut off before it completed.
  interrupt(message = "The upstream stream was interrupted before it completed."): void {
    this.error ??= toErrorBody({ message, type: "server_error", code: "upstream_stream_interrupted" });
  }

  // The completion, or an OpenAI-style error body when the stream failed or
  // ended without finishing.
  result(fallback: { model: string; now?: number }): Record<string, unknown> | AggregatedError {
    if (this.error) return this.error;
    const finished = this.done || [...this.choices.values()].some((choice) => choice.finish_reason != null);
    if (!finished) {
      this.interrupt("The upstream stream ended before the completion finished.");
      return this.error!;
    }
    const choices = [...this.choices.values()].sort((a, b) => a.index - b.index).map((choice) => {
      const message: Record<string, unknown> = { role: choice.role, content: choice.content };
      if (choice.reasoning_content !== undefined) message.reasoning_content = choice.reasoning_content;
      if (choice.reasoning !== undefined) message.reasoning = choice.reasoning;
      if (choice.tool_calls.length > 0) {
        message.tool_calls = choice.tool_calls
          .sort((a, b) => a.index - b.index)
          .map(({ id, type, function: fn }) => ({ id, type: type ?? "function", function: { name: fn.name ?? "", arguments: fn.arguments } }));
      }
      return { index: choice.index, message, logprobs: null, finish_reason: choice.finish_reason ?? "stop" };
    });
    const completion: Record<string, unknown> = {
      id: this.id ?? `chatcmpl-${crypto.randomUUID()}`,
      object: "chat.completion",
      created: this.created ?? Math.floor((fallback.now ?? Date.now()) / 1000),
      model: this.model ?? fallback.model,
      choices,
    };
    if (this.systemFingerprint !== undefined) completion.system_fingerprint = this.systemFingerprint;
    if (this.usage !== undefined) completion.usage = this.usage;
    return completion;
  }
}

function applyDelta(choice: Choice, delta: Record<string, unknown>): void {
  if (typeof delta.role === "string" && delta.role) choice.role = delta.role;
  if (typeof delta.content === "string") choice.content = (choice.content ?? "") + delta.content;
  if (typeof delta.reasoning_content === "string") choice.reasoning_content = (choice.reasoning_content ?? "") + delta.reasoning_content;
  if (typeof delta.reasoning === "string") choice.reasoning = (choice.reasoning ?? "") + delta.reasoning;
  if (!Array.isArray(delta.tool_calls)) return;
  delta.tool_calls.forEach((raw, position) => {
    if (!raw || typeof raw !== "object") return;
    const part = raw as { index?: unknown; id?: unknown; type?: unknown; function?: { name?: unknown; arguments?: unknown } };
    const index = typeof part.index === "number" ? part.index : position;
    let call = choice.tool_calls.find((existing) => existing.index === index);
    if (!call) {
      call = { index, function: { arguments: "" } };
      choice.tool_calls.push(call);
    }
    if (typeof part.id === "string" && part.id && !call.id) call.id = part.id;
    if (typeof part.type === "string" && part.type) call.type = part.type;
    if (typeof part.function?.name === "string" && part.function.name && !call.function.name) call.function.name = part.function.name;
    if (typeof part.function?.arguments === "string") call.function.arguments += part.function.arguments;
  });
}

// An OpenAI-style error body for an upstream error value of any shape.
export function toErrorBody(error: unknown): AggregatedError {
  if (error && typeof error === "object") {
    const fields = error as Record<string, unknown>;
    return {
      error: {
        ...fields,
        message: typeof fields.message === "string" ? fields.message : "The upstream returned an error.",
        type: typeof fields.type === "string" ? fields.type : "server_error",
        code: typeof fields.code === "string" ? fields.code : fields.code != null ? String(fields.code) : null,
        param: null,
      },
    };
  }
  return {
    error: {
      message: typeof error === "string" && error ? error : "The upstream returned an error.",
      type: "server_error",
      code: null,
      param: null,
    },
  };
}

// Reads an SSE byte stream into the aggregator. Resolves true once the stream
// ends, or false when reading failed, which also marks the result as
// interrupted instead of throwing.
export async function aggregateEventStream(stream: ReadableStream<Uint8Array>, aggregator: ChatCompletionAggregator): Promise<boolean> {
  const decoder = new TextDecoder();
  let buffer = "";
  const handle = (raw: string) => {
    const lines = raw.replace(/\r\n/g, "\n").split("\n");
    const data = lines.filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart()).join("\n");
    const isErrorEvent = lines.some((line) => /^event:\s*error\s*$/.test(line));
    if (data || isErrorEvent) aggregator.event(data, isErrorEvent);
  };
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let boundary = /\r?\n\r?\n/.exec(buffer);
      while (boundary) {
        handle(buffer.slice(0, boundary.index));
        buffer = buffer.slice(boundary.index + boundary[0].length);
        boundary = /\r?\n\r?\n/.exec(buffer);
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) handle(buffer);
    return true;
  } catch {
    aggregator.interrupt();
    return false;
  } finally {
    reader.releaseLock();
  }
}
