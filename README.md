<p align="center">
  <img src="./assets/hero.png" alt="Kleis" width="100%" />
</p>

OAuth account proxy for [OpenCode](https://github.com/anomalyco/opencode). One base URL for Codex and Claude.

> [!NOTE]
> "Kleis" is named from the idea of a key that can unlock many paths with one handle.

Re-authenticating OAuth accounts across clients and machines is painful. Kleis stores credentials centrally, keeps them valid, and lets clients authenticate with simple API keys.

---

## How it works

Each provider has its own proxy adapter because none of them behave the same way. Codex drops params the ChatGPT backend rejects and adds default instructions when a request has none. Claude needs tool name prefixing, system identity rewriting, beta header merging, and streaming response transformation to strip those prefixes back out.

Each API key routes to the primary account for a provider, or to the accounts the key is pinned to. Keys can also be limited to certain providers and models.

`GET /api.json` serves a models.dev-compatible catalog that merges upstream model data with Kleis routing info, so OpenCode discovers every model without manual config. Each API key also gets a scoped catalog at `GET /api/<models-discovery-token>/api.json` that only lists what the key can use. Both send an `ETag`, so OpenCode's polling gets a `304` until the catalog changes.

Requests are counted in minute buckets per API key and account, buffered off the proxy path. The admin panel shows usage, limits, and token health.

### Proxy routes

All take `Authorization: Bearer <kleis-api-key>` (or `x-api-key`).

| Route | Provider | Upstream |
|---|---|---|
| `POST /openai/v1/responses` | Codex | ChatGPT Codex Responses API |
| `POST /openai/v1/responses/compact` | Codex | Codex compaction |
| `POST /anthropic/v1/messages` | Claude | Anthropic Messages API |

Codex uses HTTP/SSE. A lower-latency WebSocket transport is experimental and off unless `CODEX_WEBSOCKET_ENABLED=true`.

### Usage limits

When an account hits its usage limit, Kleis returns a `429` with the reset time and the account label. By default it is a retryable `rate_limit_error` with `retry-after` set to the reset, so clients like OpenCode wait and retry. Send `x-kleis-on-limit: fail` to get a non-retryable error instead.

### Other endpoints

| Route | Auth | What it returns |
|---|---|---|
| `GET /api/limits` | API key | Limit windows of the accounts the key can use. `routed` marks the one its next request goes to; `enabled` shows if it's on. |
| `GET /healthz` | none | Liveness. `503` while a release is draining. |
| `GET /healthz?accounts=1` | none | Adds per-provider counts: total, enabled, healthy, needs reauth, limited. No labels or IDs. |
| `GET /reauth/:token` | link token | Page where an account owner renews a Claude sign-in. |
| `GET /admin/` | admin token | Admin panel. |

---

## Admin panel

Usage, rate limits, and token health for every account and key.

<p align="center">
  <img src="./assets/screenshots/overview.png" alt="Admin overview with accounts that need attention, request totals, an hourly requests chart, and usage by provider and API key" width="100%" />
</p>

<details>
<summary>Accounts, keys, and phone layout</summary>
<br />
<p align="center">
  <img src="./assets/screenshots/accounts.png" alt="Accounts tab with a Claude account expanded to show its rate-limit windows, token status, and usage by key and model" width="100%" />
</p>
<p align="center">
  <img src="./assets/screenshots/keys.png" alt="Keys tab with an API key expanded to show its usage by model and the OpenCode setup snippet" width="100%" />
</p>
<p align="center">
  <img src="./assets/screenshots/phone.png" alt="Admin overview on a phone" width="320" />
</p>
</details>

---

## Setup

Needs [Bun](https://bun.sh) (version pinned in `package.json`) and a database. [Turso](https://turso.tech) is recommended: it's free and hosted, so the data outlives the server.

```sh
bun install
cp .env.example .env   # then fill it in
bun run db:migrate
bun run dev
```

The admin panel is at `http://localhost:3003/admin/`.

| Variable | Required | What it does |
|---|---|---|
| `ADMIN_TOKEN` | yes | Bearer token for the admin panel and API. |
| `TURSO_CONNECTION_URL` | yes | `libsql://<db>.<region>.turso.io`, or `file:./data/kleis.db` for local SQLite. |
| `TURSO_AUTH_TOKEN` | Turso only | Turso auth token. |
| `PORT` | no | Listen port. Default `3003`. |
| `CODEX_WEBSOCKET_ENABLED` | no | `true` turns on the experimental Codex WebSocket transport. |
| `PROVIDER_REFRESH_INTERVAL_HOURS` | no | Hours before an idle Codex account is refreshed. Default `24`; `0` turns it off. |
| `DRAIN_GRACE_MS`, `DRAIN_TIMEOUT_MS` | no | Shutdown drain timing on `SIGTERM`. Defaults 6 s and 14 min. |

**Local SQLite.** Set `TURSO_CONNECTION_URL=file:./data/kleis.db` and leave `TURSO_AUTH_TOKEN` unset. With Docker, `docker-compose.yml` keeps `./data` in the `data` volume. Backups are on you, and only one Kleis process can use the file at a time, so it doesn't work with the blue/green deploy below.

---

## Accounts

Connect accounts from the admin panel, then set one primary account per provider.

**Codex.** Sign in with the browser callback flow or the headless device flow. Each ChatGPT user is its own account, so several members of one workspace can be added separately. Kleis refreshes Codex tokens when they expire, and checks hourly for accounts not refreshed in `PROVIDER_REFRESH_INTERVAL_HOURS` so idle ones stay valid. No external cron is needed.

**Claude.** Sign in on `claude.ai` for a one-year token. Kleis never refreshes Claude tokens, because a refresh would replace the year-long token with a short one. Accounts are flagged a month before they expire, and when a token is rejected.

**Reauthorizing.** Select **reauthorize** on an account to replace its credentials while keeping its ID, primary setting, key pins, and usage. For Claude you can instead share a **reauthorize link** (`/reauth/:token`): it is single-use, lasts 7 days, and lets the account's owner sign in without admin access.

Accounts can also be imported from existing tokens.

---

## OpenCode configuration

Needs OpenCode v2. After creating an API key in the admin panel (its **Use with OpenCode** panel has the exact snippet):

```sh
opencode service set env OPENCODE_MODELS_URL "https://your-kleis-domain/api/<models-discovery-token>"
opencode
```

Then run `/connect`, pick the `kleis` provider, paste the key, and choose a Kleis model in `/models`.

---

## Deploying

**Run Kleis as a long-running server**, on a VPS with Docker or Bun. It keeps caches, usage buffers, account polling, and the Codex refresh schedule in memory, and streams can stay open for many minutes.

### Docker

```sh
docker compose up -d --build
```

`docker-compose.yml` builds the image, runs migrations in a one-off `migrate` container, then starts the app on `127.0.0.1:3003` with settings from `.env`. Without Docker, run `bun run db:migrate` and then `bun run start`.

Put a reverse proxy with TLS in front. Don't buffer the streaming routes (`/openai/v1/*`, `/anthropic/v1/*`) and don't cap their duration. `deploy/Caddyfile` is a working Caddy config.

### How production runs

- **Images:** every push to `main` builds `ghcr.io/rexdotsh/kleis` and `ghcr.io/rexdotsh/kleis-migrate` for amd64 and arm64.
- **Migrations first:** the deploy job runs `scripts/deploy-release.sh` on the host over SSH. It pulls the images and runs the migrate image before starting the new release.
- **Blue/green:** releases alternate between two containers, `kleis-blue` (`127.0.0.1:3003`) and `kleis-green` (`127.0.0.1:3004`). Caddy sends traffic to whichever passes `/healthz`.
- **No dropped streams:** a new release gets traffic only after it passes `/healthz`; if it never does, the current release keeps serving. The old release then fails its health check, stops taking new connections, and exits once its in-flight streams finish (up to 14 minutes).

### Other platforms

- **Cloudflare Workers: doesn't work.** OpenAI's Codex backend (`chatgpt.com/backend-api/codex`) has been observed blocking requests from Workers egress IPs, so Codex proxying fails.
- **Vercel: not supported by the current code.** Kleis ran there before, but the Vercel config and entrypoint were removed when it moved to self-hosting. The app is now a Bun server with background timers, so Vercel would need an adapter. Even then, long streams use up function duration and bandwidth (Fast Origin Transfer) quickly on the free tier with real coding-agent traffic. It's only viable on a paid plan or for light use.

---

## Stack

Hono &middot; Turso (libSQL) &middot; Drizzle ORM &middot; Zod &middot; Bun

---

## Acknowledgments

Provider proxy behavior is derived from [OpenCode](https://github.com/anomalyco/opencode) and [pi-mono](https://github.com/badlogic/pi-mono). Source references are pinned to specific commits throughout the codebase.
