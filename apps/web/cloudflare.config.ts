import { bindings, defineConfig } from "cf/config";

export default defineConfig({
	worker: {
		name: "router-web",
		compatibilityDate: "2026-10-12",
		compatibilityFlags: ["nodejs_compat"],
		entrypoint: "@tanstack/react-start/server-entry",
		workersDev: true,
		// Version preview URLs are on for the live Worker today; this is not Worker Previews.
		previewUrls: true,
		domains: ["router.agentfan.club"],
		env: {
			API: bindings.worker({ worker: "router-api" }),
		},
	},
});
