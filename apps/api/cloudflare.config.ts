import { resolve } from "node:path";
import { bindings, defineConfig, defineWorker, exports, triggers } from "cf/config";

// Exported so apps/web can run router-api next to the web Worker in `vite dev`.
// The entrypoint is an absolute path (not a `cf-worker` import) so that
// apps/web/vite.config.ts can import this file too.
export const apiWorker = (mode: string | undefined) => defineWorker({
	name: "router-api",
	compatibilityDate: "2026-10-12",
	compatibilityFlags: ["nodejs_compat"],
	entrypoint: resolve(import.meta.dirname, "src/index.ts"),
	workersDev: true,
	// Version preview URLs are on for the live Worker today; this is not Worker Previews.
	previewUrls: true,
	observability: {
		enabled: true,
		redactQueryString: true,
		logs: {
			enabled: true,
			invocationLogs: true,
			headSamplingRate: 1,
		},
		traces: {
			enabled: true,
			headSamplingRate: 1,
		},
	},
	domains: ["api.router.agentfan.club"],
	triggers: [triggers.scheduled({ schedule: "15 6 * * *" })],
	env: {
		// Local dev serves the web app on :3000 (previously set through .dev.vars).
		BETTER_AUTH_URL: bindings.text(mode === "development" ? "http://localhost:3000" : "https://router.agentfan.club"),
		RESEND_FROM_EMAIL: bindings.text("agent fan club <router@agentfan.club>"),
		// Migrations live in ./drizzle; see the db:migrate:* scripts.
		DB: bindings.d1({
			name: "router-db",
			id: "138dd66b-9f20-4040-b9be-aff881f951dd",
		}),
		USER_USAGE: bindings.durableObject({
			worker: "router-api",
			exportName: "UserUsage",
		}),
		// Secrets: set with `cf workers secrets update <NAME> --worker router-api`.
		// Declaring them types env and lets local dev load them from .dev.vars.
		// cf deploy keeps the values already set on the Worker.
		LUMEN_API_KEYS: bindings.secret(),
		SARVAM_API_KEY: bindings.secret(), // optional
		OPENCODE_GO_API_KEY: bindings.secret(), // optional
		BYOK_ENCRYPTION_KEY: bindings.secret(), // optional
		BETTER_AUTH_SECRET: bindings.secret(),
		RESEND_API_KEY: bindings.secret(),
		MICROSOFT_CLIENT_ID: bindings.secret(),
		MICROSOFT_CLIENT_SECRET: bindings.secret(),
		MICROSOFT_TENANT_ID: bindings.secret(),
	},
	// Replaces the Wrangler `migrations` history ([{ tag: "v1", new_sqlite_classes: ["UserUsage"] }]).
	// UserUsage is the only live class and its namespace is SQLite-backed.
	exports: {
		UserUsage: exports.durableObject({ storage: "sqlite" }),
	},
});

export default defineConfig(({ mode }) => ({ worker: apiWorker(mode) }));
