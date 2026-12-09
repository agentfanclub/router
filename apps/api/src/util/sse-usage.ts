import type { ParsedUsage } from "./usage";
import { parseOpenAiUsage } from "./usage";

// Capture terminal events before forwarding them. Clients can stop reading as
// soon as they receive [DONE], without waiting for the HTTP body to close.
export function usageCaptureTransform({ clientWantsUsage, publicModel, onFinish, onError }: {
  clientWantsUsage: boolean;
  publicModel?: string;
  // `outputChars` counts the generated text forwarded so far, so a stream that
  // ends without usage can still be costed.
  onFinish: (status: "ok" | "error" | "aborted", usage: ParsedUsage | null, outputChars: number) => Promise<void>;
  onError: (error: unknown) => void;
}): { transform: TransformStream<Uint8Array, Uint8Array>; finish: (status: "ok" | "error" | "aborted") => Promise<void> } {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = "";
  let captured: ParsedUsage | null = null;
  let outputChars = 0;
  let upstreamError = false;
  let terminalEvents = "";
  let completion: Promise<void> | undefined;

  const finish = (status: "ok" | "error" | "aborted") => {
    completion ??= onFinish(upstreamError ? "error" : status, captured, outputChars).catch((error) => {
      console.error("usage finalize failed", error);
    });
    return completion;
  };

  const event = async (raw: string): Promise<string> => {
    const lines = raw.split("\n");
    const data = lines.filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart()).join("\n");
    if (data.trim() === "[DONE]") {
      await finish("ok");
      const output = terminalEvents + raw + "\n\n";
      terminalEvents = "";
      return output;
    }
    const errorEvent = lines.some((line) => /^event:\s*error\s*$/.test(line));
    let parsed: { model?: unknown; usage?: unknown; choices?: { finish_reason?: unknown }[]; error?: unknown } = {};
    if (data) {
      try {
        const value: unknown = JSON.parse(data);
        if (value && typeof value === "object") parsed = value;
      } catch {
        // Forward non-JSON events unchanged, but still honor event: error.
      }
    }
    if (Array.isArray(parsed.choices)) outputChars += generatedChars(parsed.choices);
    if (parsed.usage !== undefined) captured = parseOpenAiUsage(parsed.usage) ?? captured;
    if (parsed.error != null || errorEvent) {
      upstreamError = true;
      onError(parsed.error);
      await finish("error");
    }
    if (!clientWantsUsage && Array.isArray(parsed.choices) && parsed.choices.length === 0 && parsed.usage !== undefined && parsed.error == null) {
      return "";
    }
    if (publicModel && typeof parsed.model === "string" && parsed.model !== publicModel) {
      const fields = lines.filter((line) => !line.startsWith("data:"));
      fields.push(`data: ${JSON.stringify({ ...parsed, model: publicModel })}`);
      raw = fields.join("\n");
    }
    // Tool-call clients may close at finish_reason before reading usage.
    // Hold that event and everything after it until accounting is complete.
    if (terminalEvents || (Array.isArray(parsed.choices) && parsed.choices.some((choice) => choice?.finish_reason != null))) {
      terminalEvents += raw + "\n\n";
      return "";
    }
    return raw + "\n\n";
  };

  const transform = new TransformStream<Uint8Array, Uint8Array>({
    async transform(chunk, controller) {
      // Normalize line endings only once a complete line has arrived, so CRLF
      // split across network chunks is handled correctly.
      buffer += decoder.decode(chunk, { stream: true });
      let boundary = /\r?\n\r?\n/.exec(buffer);
      while (boundary) {
        const raw = buffer.slice(0, boundary.index).replace(/\r\n/g, "\n");
        buffer = buffer.slice(boundary.index + boundary[0].length);
        const output = await event(raw);
        if (output) controller.enqueue(encoder.encode(output));
        boundary = /\r?\n\r?\n/.exec(buffer);
      }
    },
    async flush(controller) {
      buffer += decoder.decode();
      if (buffer) {
        const output = await event(buffer.replace(/\r\n/g, "\n"));
        if (output) controller.enqueue(encoder.encode(output));
      }
      await finish(captured ? "ok" : "aborted");
      if (terminalEvents) controller.enqueue(encoder.encode(terminalEvents));
    },
    cancel() {
      return finish("aborted");
    },
  });
  return { transform, finish };
}

// Text, reasoning and tool-call arguments in a chunk's deltas.
function generatedChars(choices: unknown[]): number {
  let chars = 0;
  for (const choice of choices) {
    const delta = (choice as { delta?: Record<string, unknown> } | null)?.delta;
    if (!delta || typeof delta !== "object") continue;
    for (const field of ["content", "reasoning_content", "reasoning"]) {
      const value = delta[field];
      if (typeof value === "string") chars += value.length;
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const call of delta.tool_calls) {
        const args = (call as { function?: { arguments?: unknown } } | null)?.function?.arguments;
        if (typeof args === "string") chars += args.length;
      }
    }
  }
  return chars;
}
