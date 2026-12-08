# Router

Agent Fan Club Router

README coming soon....

## Develop

```sh
bun install
cp apps/api/.env.example apps/api/.dev.vars   # then fill in values
(cd apps/api && bun run db:migrate:local)
bun run dev        # web on :3000, with router-api running alongside
bun run dev:api    # router-api alone on :8787
```

Both Workers use Cloudflare's [`cf` CLI](https://developers.cloudflare.com/cf/)
with a `cloudflare.config.ts` per app, and build with Vite and the Cloudflare
Vite plugin 2.0. Local D1 and Durable Object state lives in
`apps/api/.cloudflare/state` and is shared by both dev servers. Both read
secrets from `apps/api/.dev.vars`.
`bun run dev:clone-prod` copies production D1 into it.

## Deploy

Pushes to `main` deploy `router-api`, then `router-web`, through
`.github/workflows/deploy.yml`. Pull requests run typecheck, build, tests and
`cf deploy --dry-run` for both apps. The workflow needs the
`CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` repository secrets.

D1 migrations are not applied by CI. Apply them before merging a change that
depends on them:

```sh
cd apps/api && bun run db:migrate:remote
```

Secrets are set per Worker, for example
`bunx cf workers secrets update RESEND_API_KEY --worker router-api`.
To deploy by hand, run `bun run deploy` (after `bunx cf auth login`).
