# Agent Fan Club for Pi and Oh My Pi

One package provides the `agentfanclub` provider in both clients. Pi reads the
`pi` manifest and Oh My Pi reads the `omp` manifest. The entry points share device
sign-in and model discovery, with a small adapter for each client's provider API.

From this repository, load the extension for one invocation:

```sh
# Pi
pi -e ./packages/pi/src/index.ts

# Oh My Pi
omp -e ./packages/pi/src/omp.ts
```

For a persistent local install, use `pi install ./packages/pi` or
`omp plugin install ./packages/pi`. Restart the client after installing.
The npm package name is `@agentfanclub/pi`. Install it with
`pi install npm:@agentfanclub/pi` or `omp plugin install @agentfanclub/pi`.
Browser sign-in requires the device-authorization API and web routes to be deployed.

Run `/login`, select **Agent Fan Club**, open the browser link, compare the code,
and approve. Then use `/model` to select an Agent Fan Club model. The client saves
the dedicated API key in its own credential store. Neither the key nor the
private device secret appears in the browser URL.

The approval page and API Keys entry identify the client as Pi or Oh My Pi.
Disable or delete that key on the website to revoke access. `/logout` only removes
the locally saved credential. The key does not expire and needs no token refresh.

The extension fetches `/api/models` with the saved credential and uses the host's
OpenAI Chat Completions transport at `/inference/v1`. Model discovery refreshes
through each client's native discovery hook. Names, limits, modalities, reasoning
support, and costs per million tokens come from the API catalog. Cache reads use
the input price, and cache writes cost zero.

The package also bundles a copy of the API catalog (`src/models.generated.ts`,
generated from `apps/api/src/data/models.json` by `node scripts/sync-models.mjs`,
which also runs on `prepack`; `typecheck` fails when it is out of date). Both
clients register it as the provider's static models, so `--model agentfanclub/<id>`
resolves before live discovery has run or when it returns nothing, including in
print mode (`pi -p`, `omp -p`). The live catalog replaces it in Pi and sits
alongside it in Oh My Pi once discovery succeeds.

Agent Fan Club models can be the default for new sessions. In Pi, each successful
catalog fetch is saved through Pi's own model store (`models-store.json` in the
Pi agent directory) and restored before Pi picks the session's model; until a
catalog has been saved, the bundled one stands in, so a saved `agentfanclub/...`
default resolves immediately once you are signed in, even offline. If the saved
default is a model newer than the bundled catalog, Pi starts on another provider's
model on that first launch; once the background catalog refresh finishes in
interactive or RPC mode, the extension switches the new session to your default
unless you have already picked a model, sent a message, or started Pi with
`--model`, `--provider` or `--models`. Oh My Pi caches discovered models itself
and waits for discovery before falling back, so it needs none of this.

While an Agent Fan Club model is selected, the footer shows the current five-hour
and weekly allowance usage, for example `AFC 5h 42% · 7d 12%`. Run `/afc` for the
full breakdown, including reset times and in-flight reservations. The extension
reads usage from `GET /api/usage/limits` with the saved API key; dollar limits are
not exposed.

Run `/afc footer off` to hide the footer indicator and `/afc footer on` to show it
again (`/afc footer toggle` flips it; plain `/afc footer` opens a picker). The
change applies immediately and is saved to
`$XDG_CONFIG_HOME/agentfanclub/settings.json` (default
`~/.config/agentfanclub/settings.json`), so it carries over to new sessions in
both Pi and Oh My Pi. Setting `AGENTFANCLUB_USAGE_FOOTER=0` (also `false`, `off`
or `no`) in the client's environment hides the footer regardless of the saved
choice. `/afc` still works with the footer hidden.

For local development, run the API and web app, apply the D1 migrations, and set
`BETTER_AUTH_URL` in the API's `.dev.vars` to the web origin. Point the extension
at the API origin when starting the client:

```sh
AGENTFANCLUB_API_URL=http://localhost:8787 pi -e ./packages/pi/src/index.ts
AGENTFANCLUB_API_URL=http://localhost:8787 omp -e ./packages/pi/src/omp.ts
```

Credentials are tied to the API origin. Sign in again after changing it.
HTTPS is required except on loopback addresses.

Typechecked against Pi 1.3.0 and Oh My Pi 18.12.3. The package imports their SDKs
only for types, so it does not bundle either client or require both at runtime.
