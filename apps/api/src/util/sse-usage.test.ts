import { expect, test } from "bun:test";
import { usageCaptureTransform } from "./sse-usage";
import { estimateTokens } from "./usage";

test("an interrupted stream reports the generated text it forwarded", async () => {
  let result: { status: string; usage: unknown; outputChars: number } | undefined;
  const capture = usageCaptureTransform({
    clientWantsUsage: false,
    onError: () => { },
    onFinish: async (status, usage, outputChars) => { result = { status, usage, outputChars }; },
  });
  const chunk = (delta: unknown) => `data: ${JSON.stringify({ choices: [{ index: 0, delta }] })}\n\n`;
  const body = chunk({ reasoning_content: "think" }) + chunk({ content: "hello" }) +
    chunk({ tool_calls: [{ index: 0, function: { arguments: "{\"a\":1}" } }] });
  await new Response(new Response(body).body!.pipeThrough(capture.transform)).text();
  expect(result).toEqual({ status: "aborted", usage: null, outputChars: 5 + 5 + 7 });
});

test("token estimates skip inline data URLs", () => {
  expect(estimateTokens([{ role: "user", content: [{ type: "text", text: "abcdefgh" }, { type: "image_url", image_url: { url: `data:image/png;base64,${"A".repeat(4000)}` } }] }]))
    .toBe(Math.ceil(("user" + "text" + "abcdefgh" + "image_url").length / 4));
});
