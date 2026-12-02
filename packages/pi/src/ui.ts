import { loadFooterSetting, saveFooterSetting } from "./settings";
import { formatCompact, formatDetails, usageSeverity, type PublicUsage } from "./usage";

export const PROVIDER_ID = "agentfanclub";
const STATUS_KEY = "agentfanclub-usage";
const REFRESH_MS = 5 * 60_000;

/**
 * The footer usage indicator is on by default and toggled with `/afc footer`.
 * Setting AGENTFANCLUB_USAGE_FOOTER to "0", "false", "off" or "no" hides it
 * regardless of the saved choice; `/afc` keeps working either way.
 */
export function footerEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const value = env.AGENTFANCLUB_USAGE_FOOTER?.trim().toLowerCase();
  return !(value === "0" || value === "false" || value === "off" || value === "no");
}

type UiTheme = {
  fg?(color: string, text: string): string;
  bold?(text: string): string;
};

interface Pane {
  render(width: number): string[];
  handleInput(data: string): void;
  invalidate(): void;
}

export interface UsageContext {
  mode: string;
  hasUI: boolean;
  model?: { provider: string };
  modelRegistry: {
    getApiKeyForProvider(provider: string): Promise<string | undefined>;
  };
  ui: {
    theme?: UiTheme;
    setStatus(key: string, text: string | undefined): void;
    notify(message: string, type?: "info" | "warning" | "error"): void;
    select(title: string, options: string[]): Promise<string | undefined>;
    custom<T>(
      factory: (tui: unknown, theme: UiTheme, keybindings: unknown, done: (value: T) => void) => Pane,
      options?: {
        overlay?: boolean;
        overlayOptions?: { width?: number; minWidth?: number; anchor?: string; margin?: number };
      },
    ): Promise<T>;
  };
}

export interface UsageApi {
  on(event: string, handler: (event: unknown, ctx: UsageContext) => unknown): unknown;
  registerCommand(name: string, options: {
    description?: string;
    getArgumentCompletions?: (prefix: string) => { value: string; label: string; description?: string }[] | null;
    handler: (args: string, ctx: UsageContext) => Promise<void> | void;
  }): void;
}

export type FetchUsage = (token: string | undefined, signal?: AbortSignal) => Promise<PublicUsage>;

export interface UsageUi {
  refresh(ctx: UsageContext): Promise<PublicUsage | null>;
}

function color(theme: UiTheme | undefined, name: string, text: string): string {
  try {
    return theme?.fg?.(name, text) ?? text;
  } catch {
    return text;
  }
}

class UsagePanel implements Pane {
  constructor(
    private readonly theme: UiTheme,
    private readonly lines: string[],
    private readonly done: (value: boolean) => void,
  ) {}

  render(_width: number): string[] {
    return [
      ...this.lines,
      "",
      color(this.theme, "dim", "Press Enter or Esc to close"),
    ];
  }

  handleInput(data: string): void {
    if (data === "\r" || data === "\n" || data === "\x1b" || data === "q" || data === "Q") this.done(true);
  }

  invalidate(): void { }
}

const FOOTER_COMPLETIONS = [
  { value: "footer on", label: "footer on", description: "Show usage in the footer" },
  { value: "footer off", label: "footer off", description: "Hide usage from the footer" },
  { value: "footer toggle", label: "footer toggle", description: "Toggle the footer usage indicator" },
];

export function installUsageUI(pi: UsageApi, fetchUsage: FetchUsage): UsageUi {
  const envAllowsFooter = footerEnabled();
  let footerSetting = loadFooterSetting() ?? true;
  let current: PublicUsage | null = null;
  let lastError: string | undefined;
  let inFlight: Promise<PublicUsage | null> | undefined;
  let latestContext: UsageContext | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let debounce: ReturnType<typeof setTimeout> | undefined;

  function applyStatus(ctx: UsageContext): void {
    if (!ctx.hasUI) return;
    if (!envAllowsFooter || !footerSetting || !current || ctx.model?.provider !== PROVIDER_ID) {
      ctx.ui.setStatus(STATUS_KEY, undefined);
      return;
    }
    const severity = usageSeverity(current);
    const name = severity === "critical" ? "error" : severity === "warning" ? "warning" : "success";
    ctx.ui.setStatus(STATUS_KEY, color(ctx.ui.theme, name, formatCompact(current)));
  }

  async function refresh(ctx: UsageContext, reportErrors = false): Promise<PublicUsage | null> {
    latestContext = ctx;
    if (inFlight) {
      const usage = await inFlight;
      applyStatus(ctx);
      if (reportErrors && !usage) {
        ctx.ui.notify(lastError ?? "Connect Agent Fan Club with /login before checking usage.", lastError ? "error" : "warning");
      }
      return usage;
    }

    inFlight = (async () => {
      try {
        const token = await ctx.modelRegistry.getApiKeyForProvider(PROVIDER_ID);
        if (!token) {
          current = null;
          lastError = undefined;
          applyStatus(ctx);
          if (reportErrors) ctx.ui.notify("Connect Agent Fan Club with /login before checking usage.", "warning");
          return null;
        }
        const usage = await fetchUsage(token, AbortSignal.timeout(15_000));
        current = usage;
        lastError = undefined;
        applyStatus(ctx);
        return usage;
      } catch (error) {
        current = null;
        lastError = error instanceof Error ? error.message : String(error);
        applyStatus(ctx);
        if (reportErrors) ctx.ui.notify(lastError, "error");
        return null;
      } finally {
        inFlight = undefined;
      }
    })();

    return inFlight;
  }

  function startTimer(ctx: UsageContext): void {
    latestContext = ctx;
    if (timer) return;
    timer = setInterval(() => {
      if (latestContext) void refresh(latestContext);
    }, REFRESH_MS);
    timer.unref?.();
  }

  function stopTimer(): void {
    if (timer) clearInterval(timer);
    timer = undefined;
    if (debounce) clearTimeout(debounce);
    debounce = undefined;
    latestContext = undefined;
  }

  pi.on("session_start", (_event, ctx) => {
    footerSetting = loadFooterSetting() ?? true;
    void refresh(ctx);
    startTimer(ctx);
  });

  pi.on("agent_end", (_event, ctx) => {
    latestContext = ctx;
    if (debounce) clearTimeout(debounce);
    // Give settlement a moment to reach the usage Durable Object.
    debounce = setTimeout(() => {
      if (latestContext) void refresh(latestContext);
    }, 500);
    debounce.unref?.();
  });

  pi.on("session_shutdown", () => {
    stopTimer();
  });

  async function setFooter(arg: string, ctx: UsageContext): Promise<void> {
    let next: boolean | undefined;
    if (arg === "on" || arg === "show") next = true;
    else if (arg === "off" || arg === "hide") next = false;
    else if (arg === "toggle") next = !footerSetting;
    else if (arg === "" && ctx.hasUI) {
      const choice = await ctx.ui.select("Agent Fan Club usage footer", ["Show", "Hide"]);
      if (choice === undefined) return;
      next = choice === "Show";
    } else if (arg !== "") {
      ctx.ui.notify("Usage: /afc footer on|off|toggle", "warning");
      return;
    }

    if (next !== undefined) {
      footerSetting = next;
      try {
        saveFooterSetting(next);
      } catch (error) {
        ctx.ui.notify(`Couldn't save the footer setting: ${error instanceof Error ? error.message : String(error)}`, "warning");
      }
      applyStatus(ctx);
      if (next && !current) void refresh(ctx);
    }

    const state = footerSetting ? "shown" : "hidden";
    ctx.ui.notify(
      footerSetting && !envAllowsFooter
        ? "Usage footer is on, but AGENTFANCLUB_USAGE_FOOTER keeps it hidden."
        : `Usage footer ${state}.`,
      "info",
    );
  }

  pi.registerCommand("afc", {
    description: "Show Agent Fan Club usage limits (/afc footer on|off to toggle the footer)",
    getArgumentCompletions: (prefix) => {
      const items = FOOTER_COMPLETIONS.filter((item) => item.value.startsWith(prefix.trimStart()));
      return items.length ? items : null;
    },
    handler: async (args, ctx) => {
      const [sub, ...rest] = args.trim().toLowerCase().split(/\s+/);
      if (sub === "footer") {
        await setFooter(rest.join(" "), ctx);
        return;
      }

      const usage = await refresh(ctx, true);
      if (!usage) return;

      const lines = formatDetails(usage);
      if (ctx.mode !== "tui" || !ctx.hasUI) {
        ctx.ui.notify(lines.join("\n"), "info");
        return;
      }

      const title = color(ctx.ui.theme, "accent", lines[0]!);
      const body = [title, ...lines.slice(1)];
      await ctx.ui.custom<boolean>(
        (_tui, theme, _keybindings, done) => new UsagePanel(theme, body, done),
        { overlay: true, overlayOptions: { width: 64, minWidth: 48, anchor: "center", margin: 1 } },
      );
    },
  });

  return {
    refresh: (ctx) => refresh(ctx),
  };
}
