import type { ExtensionAPI, ProviderConfig, ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import { createProvider } from "./provider";
import { installUsageUI, type UsageApi, type UsageContext } from "./ui";

const providerId = "agentfanclub";

type CachedModel = ProviderModelConfig & {
  provider?: string;
  type?: "chat" | "image" | "classifier";
};

/** Rebuild the catalog from Pi's persisted snapshot, which is replayed before the initial model resolves. */
function readCachedModels(stored: { models: readonly unknown[] } | undefined): ProviderModelConfig[] {
  return (stored?.models ?? []).flatMap((entry) => {
    const model = entry as CachedModel;
    if (model.provider !== providerId || (model.type ?? "chat") !== "chat") return [];
    // Drop the persisted baseUrl so a changed AGENTFANCLUB_API_URL takes effect after signing in again.
    return [{ ...model, baseUrl: undefined }];
  });
}

export default function (pi: ExtensionAPI) {
  const { baseUrl, oauth, fetchModels, fetchUsage } = createProvider("pi");
  pi.registerProvider(providerId, {
    name: "Agent Fan Club",
    baseUrl,
    api: "openai-completions",
    authHeader: true,
    oauth,
    models: [],
    async refreshModels(context) {
      const cached = readCachedModels(context.stored);
      if (!context.allowNetwork || context.signal.aborted) return cached;
      const credential = context.credential;
      const token = credential?.type === "oauth" ? oauth.getApiKey(credential) : credential?.key;
      if (!token) return cached;
      const models = await fetchModels(token, context.signal);
      if (context.signal.aborted || models.length === 0) return cached;
      await context.publish({
        persist: {
          models: models.map((model) => ({ ...model, provider: providerId, baseUrl })),
          checkedAt: Date.now(),
        },
      });
      return models;
    },
  } satisfies ProviderConfig);

  const usage = installUsageUI(pi as unknown as UsageApi, fetchUsage);
  pi.on("model_select", (_event, ctx) => {
    void usage.refresh(ctx as unknown as UsageContext);
  });
}
