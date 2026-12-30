import type { ExtensionAPI, ExtensionContext, ProviderConfig } from "@earendil-works/pi-coding-agent";
import { PROVIDER, storedModels, toStoredEntry } from "./catalog";
import { createProvider, staticModels } from "./provider";
import { installUsageUI, type UsageApi, type UsageContext } from "./ui";

type Model = ExtensionContext["model"];
type PendingDefault = { ctx: ExtensionContext; modelId: string; fallback: string | undefined };

const modelKey = (model: Model) => model && `${model.provider}/${model.id}`;

export default function (pi: ExtensionAPI) {
  const { baseUrl, oauth, fetchModels, fetchUsage } = createProvider("pi");
  // Set at startup when the saved default is an Agent Fan Club model Pi couldn't resolve yet.
  let pendingDefault: PendingDefault | undefined;

  pi.registerProvider(PROVIDER, {
    name: "Agent Fan Club",
    baseUrl,
    api: "openai-completions",
    authHeader: true,
    oauth,
    // The bundled catalog, so `--model agentfanclub/<id>` resolves even where Pi never refreshes
    // catalogs (print mode). Refreshes below replace it with the stored or live catalog.
    models: staticModels,
    async refreshModels(context) {
      const credential = context.credential;
      // Pi runs a cache-only pass before choosing the session's initial model, so restoring the
      // stored catalog here is what lets a saved Agent Fan Club default resolve at startup. Before
      // the first live fetch has been stored, the bundled catalog stands in for it.
      if (!context.allowNetwork) {
        if (!credential) return [];
        const stored = storedModels(context.stored, baseUrl);
        return stored.length > 0 ? stored : staticModels;
      }
      const token = credential?.type === "oauth" ? oauth.getApiKey(credential) : credential?.key;
      const models = await fetchModels(token, context.signal);
      if (!(await context.publish({ persist: toStoredEntry(models, baseUrl) }))) return models;
      if (pendingDefault && models.some((model) => model.id === pendingDefault?.modelId)) {
        // Pi publishes the returned list after this hook resolves; select once that has happened.
        setTimeout(() => void selectPendingDefault(), 0);
      }
      return models;
    },
  } satisfies ProviderConfig);

  async function selectPendingDefault() {
    const target = pendingDefault;
    pendingDefault = undefined;
    if (!target) return;
    const { ctx, modelId, fallback } = target;
    try {
      // A cache-only refresh republishes the catalog just persisted, so the synchronous lookup below sees it.
      await ctx.modelRegistry.refresh({ providers: [PROVIDER], allowNetwork: false });
      const model = ctx.modelRegistry.find(PROVIDER, modelId);
      // Leave the session alone once the user has picked a model, sent a message, or a turn is running.
      if (!model || pendingDefault || modelKey(ctx.model) !== fallback || !ctx.isIdle()) return;
      if (ctx.sessionManager.getEntries().some((entry) => entry.type === "message")) return;
      if (await pi.setModel(model)) ctx.ui.notify(`Switched to your default model ${PROVIDER}/${modelId}.`, "info");
    } catch {
      // The session may have been replaced or shut down while the catalog loaded.
    }
  }

  pi.on("session_start", (event, ctx) => {
    pendingDefault = undefined;
    // Only a fresh start goes through Pi's default-model selection. An explicit --model/--provider
    // or a --models scope takes precedence over the saved default, so leave those alone too.
    if (event.reason !== "startup" || ctx.scopedModels.length > 0) return;
    if (process.argv.some((arg) => /^--(model|models|provider)(=|$)/.test(arg))) return;
    const { defaultProvider, defaultModel } = pi.getSettings();
    if (defaultProvider !== PROVIDER || !defaultModel) return;
    if (ctx.model?.provider === PROVIDER && ctx.model.id === defaultModel) return;
    if (ctx.modelRegistry.find(PROVIDER, defaultModel)) return;
    pendingDefault = { ctx, modelId: defaultModel, fallback: modelKey(ctx.model) };
  });

  const usage = installUsageUI(pi as unknown as UsageApi, fetchUsage);
  pi.on("model_select", (_event, ctx) => {
    // Any model change after startup, including the user's own pick, cancels the deferred default.
    pendingDefault = undefined;
    void usage.refresh(ctx as unknown as UsageContext);
  });
}
