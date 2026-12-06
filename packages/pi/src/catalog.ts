import type { ProviderConfig, ProviderModelConfig } from "@earendil-works/pi-coding-agent";

export const PROVIDER = "agentfanclub";

type RefreshContext = Parameters<NonNullable<ProviderConfig["refreshModels"]>>[0];
type StoredEntry = NonNullable<RefreshContext["stored"]>;

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/**
 * Pi keeps refreshed catalogs in its models store (`models-store.json` in the agent dir) and hands
 * the provider's entry back on every refresh, including the cache-only pass that runs before Pi picks
 * the session's initial model. Entries are saved as full models for this provider and base URL so a
 * catalog fetched from another API origin is never reused.
 */
export function toStoredEntry(models: readonly ProviderModelConfig[], baseUrl: string): StoredEntry {
  const stored = models.map((model) => ({ ...model, provider: PROVIDER, baseUrl }));
  return { models: stored as unknown as StoredEntry["models"], checkedAt: Date.now() };
}

/** Models from Pi's stored catalog entry. Anything malformed or from another origin is skipped. */
export function storedModels(stored: Readonly<StoredEntry> | undefined, baseUrl: string): ProviderModelConfig[] {
  if (!object(stored) || !Array.isArray(stored.models)) return [];
  const models: ProviderModelConfig[] = [];
  for (const model of stored.models as unknown[]) {
    if (!object(model) || model.provider !== PROVIDER || model.baseUrl !== baseUrl) continue;
    if (model.type !== undefined && model.type !== "chat") continue;
    const { id, name, input, reasoning, contextWindow, maxTokens, cost } = model;
    if (typeof id !== "string" || !id || typeof name !== "string" || typeof reasoning !== "boolean") continue;
    if (!Array.isArray(input) || !input.every((kind) => kind === "text" || kind === "image")) continue;
    if (!finite(contextWindow) || !finite(maxTokens) || !object(cost)) continue;
    if (!finite(cost.input) || !finite(cost.output) || !finite(cost.cacheRead) || !finite(cost.cacheWrite)) continue;
    models.push({
      id,
      name,
      api: "openai-completions",
      input: [...input],
      reasoning,
      contextWindow,
      maxTokens,
      cost: { input: cost.input, output: cost.output, cacheRead: cost.cacheRead, cacheWrite: cost.cacheWrite },
    });
  }
  return models;
}
