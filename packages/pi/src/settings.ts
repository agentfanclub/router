import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

type Env = Record<string, string | undefined>;

/**
 * Neither Pi nor Oh My Pi lets extensions write user settings (`appendEntry`
 * is per session), so preferences live in `$XDG_CONFIG_HOME/agentfanclub/settings.json`,
 * falling back to `~/.config/agentfanclub/settings.json`.
 */
export function settingsPath(env: Env = process.env): string {
  const base = env.XDG_CONFIG_HOME?.trim() || join(homedir(), ".config");
  return join(base, "agentfanclub", "settings.json");
}

function readSettings(path: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

/** The saved footer preference, or undefined when unset or unreadable. */
export function loadFooterSetting(path = settingsPath()): boolean | undefined {
  const value = readSettings(path).usageFooter;
  return typeof value === "boolean" ? value : undefined;
}

export function saveFooterSetting(enabled: boolean, path = settingsPath()): void {
  const settings = { ...readSettings(path), usageFooter: enabled };
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(settings, null, 2)}\n`);
}
