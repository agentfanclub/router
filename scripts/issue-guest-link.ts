import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { betterAuth } from "better-auth";
import { magicLink } from "better-auth/plugins";
import { getPlatformProxy, unstable_readConfig } from "wrangler";
import { authDatabase, isIllinoisEmail, magicLinkTokenStorage } from "../apps/api/src/auth";

// Build with `bun build scripts/issue-guest-link.ts --target=node --packages=external --outfile scripts/issue-guest-link.mjs`.
// Run that bundle with Node because Wrangler's remote connection uses Node worker threads.
// Approves the address in approved_guest_email (if it isn't already), then writes
// a 48-hour first sign-in link to the output file. The optional note is stored
// with the approval, e.g. who asked for it.
const [address, outputPath, note] = process.argv.slice(2);
const email = address?.trim().toLowerCase();
if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || isIllinoisEmail(email) || !outputPath) {
  throw new Error("Usage: node scripts/issue-guest-link.mjs <guest-email> <new-output-file> [note]");
}

const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
if (!accountId) throw new Error("Set CLOUDFLARE_ACCOUNT_ID to the Router Cloudflare account.");

const config = unstable_readConfig({ config: fileURLToPath(new URL("../apps/api/wrangler.jsonc", import.meta.url)) });
const database = config.d1_databases.find(({ binding }) => binding === "DB");
const baseURL = config.vars.BETTER_AUTH_URL;
if (!database || typeof baseURL !== "string") throw new Error("Router database or sign-in URL is missing.");

const directory = await mkdtemp(join(tmpdir(), "router-guest-link-"));
try {
  const configPath = join(directory, "wrangler.json");
  await writeFile(configPath, JSON.stringify({
    name: "router-guest-link",
    account_id: accountId,
    compatibility_date: config.compatibility_date,
    d1_databases: [{ ...database, remote: true }],
  }));
  const proxy = await getPlatformProxy<{ DB: D1Database }>({ configPath, persist: false, envFiles: [] });
  try {
    const existing = await proxy.env.DB.prepare('SELECT 1 FROM "user" WHERE email = ?').bind(email).first();
    if (existing) throw new Error("This address already has a Router account.");

    await proxy.env.DB.prepare("INSERT INTO approved_guest_email (email, note, added_at) VALUES (?, ?, ?) ON CONFLICT (email) DO NOTHING")
      .bind(email, note?.trim() || null, Date.now())
      .run();

    const auth = betterAuth({
      baseURL,
      basePath: "/api/auth",
      // This process only issues a magic link. The deployed Worker creates the session.
      secret: randomBytes(32).toString("base64url"),
      database: authDatabase(proxy.env.DB),
      plugins: [magicLink({
        expiresIn: 48 * 60 * 60,
        storeToken: magicLinkTokenStorage,
        sendMagicLink: async ({ token }) => {
          const url = new URL("/login/verify", baseURL);
          url.searchParams.set("token", token);
          await writeFile(outputPath, `${url}\n`, { flag: "wx", mode: 0o600 });
        },
      })],
    });
    await auth.api.signInMagicLink({
      headers: new Headers({ origin: new URL(baseURL).origin }),
      body: { email, callbackURL: "/" },
    });
  } finally {
    await proxy.dispose();
  }
} finally {
  await rm(directory, { recursive: true, force: true });
}
