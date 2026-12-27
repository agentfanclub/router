import { expect, test } from "bun:test";
import { catalog, pickClubUpstream, publicCatalog, upstreamKeys, upstreams, type UpstreamId } from "./upstreams";
import { deriveSessionId, parseOpenAiUsage } from "./util/usage";

test("GLM-5.3 uses OpenCode Go with a separate public price", () => {
  const model = catalog["glm-5.3"]!;
  expect(model.upstreams).toEqual([
    { provider: "opencode-go", slug: "glm-5.3", cost: { input: 1.4, output: 4.4, cache_read: 0.26, cache_write: 0 } },
  ]);
  expect(publicCatalog["glm-5.3"]?.cost).toEqual({ input: 0.6607065, output: 2.124159, cache_read: 0.6607065, cache_write: 0 });
  expect(publicCatalog["glm-5.3"]?.previous_cost).toEqual({ input: 1.321413, output: 4.248318, cache_read: 1.321413, cache_write: 0 });
  expect(upstreams["opencode-go"].authHeaders("test-key")).toEqual({ authorization: "Bearer test-key" });
  expect(upstreamKeys({} as Parameters<typeof upstreamKeys>[0], "opencode-go")).toEqual([]);
  expect(parseOpenAiUsage({ prompt_tokens: 10, completion_tokens: 1, cost: 0 })?.reportedCostMicro).toBe(0);
});

test("GLM-5.4 uses Lumen only and DeepSeek V4 Flash is removed", () => {
  const model = catalog["glm-5.4"]!;
  expect(model.upstreams).toEqual([{ provider: "lumen" }]);
  expect(model.limit).toEqual({ context: 1048576, output: 131072 });
  expect(publicCatalog["glm-5.4"]?.cost).toEqual({ input: 1.29, output: 4.18, cache_read: 0.24, cache_write: 1.2 });
  expect(catalog["deepseek-v4-flash"]).toBeUndefined();
});

test("Sarvam uses v2 and subscription-key authentication for both models", () => {
  expect(upstreams.sarvam.url).toBe("https://api.sarvam.ai/v2/chat/completions");
  expect(upstreams.sarvam.authHeaders("test-key")).toEqual({ "api-subscription-key": "test-key" });
  for (const id of ["glm5.3-flash", "sarvam-105b"]) {
    expect(catalog[id]?.upstreams).toEqual([{ provider: "sarvam" }]);
    expect(publicCatalog[id]?.id).toBe(id);
  }
});

test("Lumen retains Bearer authentication", () => {
  expect(upstreams.lumen.authHeaders("test-key")).toEqual({ authorization: "Bearer test-key" });
});

test("Sarvam normalizes token limits and uses model-specific reasoning defaults", () => {
  for (const [model, effort] of [["glm5.3-flash", "low"], ["sarvam-105b", "medium"]]) {
    const body: Record<string, unknown> = { model, max_completion_tokens: 128 };
    upstreams.sarvam.prepareBody?.(body);
    expect(body).toEqual({ model, max_tokens: 128, reasoning_effort: effort });
  }
});

test("Sarvam preserves explicit token limits and reasoning effort", () => {
  const body: Record<string, unknown> = {
    model: "glm5.3-flash", max_tokens: 64, max_completion_tokens: 128, reasoning_effort: "high",
  };
  upstreams.sarvam.prepareBody?.(body);
  expect(body).toEqual({ model: "glm5.3-flash", max_tokens: 64, reasoning_effort: "high" });
});

test("weights split sessions proportionally and a weight change moves only the difference", () => {
  const sessions = Array.from({ length: 20_000 }, (_, i) => deriveSessionId([{ role: "user", content: `Question ${i}` }]));
  const routes: UpstreamId[] = ["lumen", "sarvam"];
  const pick = (lumen: number) => sessions.map((id) => pickClubUpstream(id, routes, { lumen, sarvam: 100 - lumen }));
  const before = pick(70);
  const after = pick(80);
  expect(before.filter((route) => route === "lumen").length / sessions.length).toBeCloseTo(0.7, 2);
  expect(before.filter((route, i) => route !== after[i]).length / sessions.length).toBeCloseTo(0.1, 2);
  expect(pick(70)).toEqual(before);
});
