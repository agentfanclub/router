import type { UserUsage } from "./do/user-usage";

export interface Secrets {
  // Comma separated. Each request uses a random key.
  LUMEN_API_KEYS: string;
  // Optional: unset simply leaves Sarvam unavailable as a club upstream.
  SARVAM_API_KEY?: string;
  // Optional: enables OpenCode Go as a club upstream.
  OPENCODE_GO_API_KEY?: string;
  // Optional: user-supplied Lumen keys cannot be stored without it.
  BYOK_ENCRYPTION_KEY?: string;
  BETTER_AUTH_SECRET: string;
  // Legacy guest allowlist, separated by commas or spaces. New guests go in the
  // approved_guest_email table; remove this once its entries are moved there.
  APPROVED_GUEST_EMAILS?: string;
  RESEND_API_KEY: string;
  MICROSOFT_CLIENT_ID: string;
  MICROSOFT_CLIENT_SECRET: string;
  MICROSOFT_TENANT_ID: string;
}

export interface ApiEnv extends Secrets {
  DB: D1Database;
  USER_USAGE: DurableObjectNamespace<UserUsage>;
  // Cold storage for usage logs past retention. Written, never read.
  USAGE_ARCHIVE: R2Bucket;
  BETTER_AUTH_URL: string;
  RESEND_FROM_EMAIL: string;
}

// Wrangler generates bindings, but secrets need explicit declarations.
declare global {
  namespace Cloudflare {
    interface Env extends Secrets {}
  }

  interface Env extends Cloudflare.Env {}
}
