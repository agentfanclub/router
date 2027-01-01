# Router

Agent Fan Club's LLM proxy for Illinois accounts. It puts the club's Lumen,
Sarvam, and OpenCode Go access behind one Chat Completions endpoint, with
per-user allowances and a dashboard for API keys, models, and usage.

The API and web app run on Cloudflare Workers. D1 holds accounts and request
history; a SQLite Durable Object per user handles usage limits and requests
in flight.

## Using it

Sign in at [router.agentfan.club](https://router.agentfan.club) with your
Illinois NetID account or email, then create an API key. Set your tool's
OpenAI-compatible provider to use this base URL:

```text
https://api.router.agentfan.club/inference/v1
```

Choose Chat Completions mode. Model discovery uses `GET /api/models`, which
returns an object keyed by model ID. Tools that expect `/v1/models` need the
model ID entered manually.

```sh
export AGENTFANCLUB_API_KEY="sk-afcrouter-..."

curl https://api.router.agentfan.club/inference/v1/chat/completions \
  -H "Authorization: Bearer $AGENTFANCLUB_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "glm-5.3",
    "messages": [{"role": "user", "content": "Hello!"}],
    "max_tokens": 256
  }'
```

Add `"stream": true` for SSE responses. Fetch the catalog with the same bearer
token at `https://api.router.agentfan.club/api/models`.

There are also plugins for [OpenCode v2](packages/opencode/README.md) and
[Pi / Oh My Pi](packages/pi/README.md). They handle browser sign-in, model
discovery, and a usage indicator in the terminal. Each connection gets its
own API key, which you can revoke from the dashboard.

## How requests work

The API authenticates the bearer key, looks up the model, and asks the user's
Durable Object to admit the request. The object tracks separate five-hour
and weekly cost windows, plus estimated reservations for requests still
running. All of a user's API keys share these limits.

These are fixed-duration windows anchored by traffic. The first request
starts a window; the first request after it expires starts the next one.
Admission checks recorded spend plus existing reservations. The last
admitted request can take a window over its limit.

The model catalog defines upstream priority, optional routing weights, model
aliases, and prices. Conversations stay on an eligible club upstream to
preserve prompt-cache reuse. The router derives the conversation ID from the
system prompt and first user message. Within an upstream, it picks a random
configured key and tries up to three keys on 401, 402, or 429 responses
before moving to the next route. A fetch failure also moves to the next route.

Users can add personal Lumen keys in the dashboard. The first active key in
their saved order is a fallback when club routes cannot serve the request
or the club allowance is exhausted. Personal-key requests do not consume
the club allowance. A request admitted over the allowance stays on the
personal route.

Upstream requests always stream so the router can capture token usage.
For non-streaming clients, it assembles the events into one JSON completion.
If the upstream has not answered within 15 seconds, the router sends HTTP 200
and keeps the connection open while it waits. Keepalives go out every 20
seconds of inactivity, as SSE comments for streaming clients or whitespace
for non-streaming clients. Errors after HTTP 200 carry an OpenAI error object
in the response body or stream.

Settlement replaces the reservation with reported usage. If the upstream
never reports usage, the user is charged nothing, while the router records
an estimated upstream cost where possible. Money is stored as integer
micro-dollars. User charges and the club's upstream costs are tracked
separately.

## Repository

| Path | Contents |
| --- | --- |
| `apps/api` | Effect HTTP API, Better Auth, Drizzle schema and migrations, usage coordinator |
| `apps/web` | React, TanStack Start, and Tailwind dashboard |
| `packages/opencode` | OpenCode v2 provider and usage footer |
| `packages/pi` | Shared Pi and Oh My Pi provider integration |

The web worker calls the API through a Cloudflare service binding. Auth
requests stay on the web origin so session cookies also work during server
rendering. Sign-in supports Microsoft and email links or codes, restricted
to Illinois NetID addresses and approved guests.

Guests (non-Illinois addresses) can use email sign-in once their address is
in the `approved_guest_email` D1 table. One command approves a guest and
writes a 48-hour first sign-in link to a new file (mode 0600), which you
send them yourself. It refuses Illinois addresses and addresses that already
have an account, and needs `CLOUDFLARE_ACCOUNT_ID` plus Wrangler credentials
(`CLOUDFLARE_API_TOKEN` or `wrangler login`) for the Router account:

```sh
bun build scripts/issue-guest-link.ts --target=node --packages=external --outfile scripts/issue-guest-link.mjs
node scripts/issue-guest-link.mjs guest@example.com ./guest-link.txt "optional note"
```

No secret change or redeploy is needed. To revoke a guest, delete their row
(and their user, if they have one). The older `APPROVED_GUEST_EMAILS` worker
secret is still honored as a fallback until its addresses are moved into the
table.

Router API keys are stored as hashes and shown only when created. Personal
Lumen keys are encrypted with `BYOK_ENCRYPTION_KEY` because the router needs
to recover them to call Lumen. Request history contains token counts,
timing, routing, and cost metadata. It does not store prompts or completions.

Raw request logs stay in D1 for seven days, using US Central calendar-day
boundaries. A daily cron archives older rows to R2, folds them into daily
totals, and removes them from D1. Lifetime totals update with each log write.

## Local development

Use Bun 1.3.12 or newer and Node.js 22.12 or newer.

```sh
bun install
cp apps/api/.env.example apps/api/.dev.vars
```

Edit `apps/api/.dev.vars`. The example lists the upstream keys, Microsoft
app credentials, Resend settings, and auth secret. Keep `BETTER_AUTH_URL` set
to `http://localhost:3000`; Microsoft sign-in needs a matching callback at
`http://localhost:3000/api/auth/callback/microsoft` in your app registration.
Email sign-in needs a Resend key and a verified sender domain.

Configure at least one upstream key to serve inference requests.
`SARVAM_API_KEY` and `OPENCODE_GO_API_KEY` are optional; without them, those
club routes are unavailable. Set `BYOK_ENCRYPTION_KEY` to enable storage of
personal Lumen keys. Use independent random secrets of at least 32 characters
for it and `BETTER_AUTH_SECRET`.

Apply the local database migrations, then start the app:

```sh
bun run --filter @router/api db:migrate:local
bun run dev
```

Open `http://localhost:3000`. The Vite Cloudflare plugin starts the API as an
auxiliary worker and shares its state in `apps/api/.wrangler/state`.

For a standalone API on `http://localhost:8787`, run `bun run dev:api`.
The plugin READMEs explain how to point each client at a local API.

## Checks and database changes

```sh
bun run --filter @router/api test
bun run --filter @router/web test
bun run typecheck
```

The root typecheck task runs builds first. `bun run build` builds both workers;
`bun run typegen` regenerates Cloudflare binding types.

Edit `apps/api/src/db/schema.ts`, then generate and apply a migration:

```sh
bun run --filter @router/api db:generate
bun run --filter @router/api db:migrate:local
```

Model definitions live in `apps/api/src/data/models.json`. Upstream URLs,
authentication headers, and provider-specific request changes live in
`apps/api/src/upstreams.ts`.

## Deployment

The checked-in Wrangler configs name the club's Workers, custom domains,
D1 database, R2 bucket, and service binding. To deploy your own instance,
update both `wrangler.jsonc` files for your Cloudflare account and domains,
provision the database and bucket, and set the API worker's secrets with
`wrangler secret put` from `apps/api`. Use `.env.example` as the variable
reference, with production URLs and credentials.

Apply production migrations before deploying. The root deploy command
deploys the API first, then the web app:

```sh
bun run --filter @router/api db:migrate:remote
bun run deploy
```
