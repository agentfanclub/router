import { cloudflare, type WorkerConfig } from "@cloudflare/vite-plugin";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { fileURLToPath } from "node:url";
import { apiWorker } from "../api/cloudflare.config.ts";

export default defineConfig({
  // Read .dev.vars from apps/api, as Wrangler did for the API Worker.
  envDir: "../api",
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
  plugins: [
    tailwindcss(),
    cloudflare({
      // Share local D1 and Durable Object state with `cf dev` and the db:migrate:local script in apps/api.
      persistState: { path: "../api/.cloudflare/state" },
      viteEnvironment: { name: "ssr" },
      // Run router-api next to the web Worker in `vite dev` only; it deploys on its own.
      // The plugin parses this config at runtime; its type expects the parsed shape.
      auxiliaryWorkers: [{ config: apiWorker("development") as unknown as WorkerConfig, devOnly: true }],
    }),
    tanstackStart(),
    react(),
  ],
});
