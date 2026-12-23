# AGENTS.md

This is the repository for FxEmbed, the home of FxTwitter, FixupX, and FxBluesky. FxEmbed generates rich embeds for social media posts (X/Twitter, Bluesky, TikTok) for chat platforms like Discord and Telegram. There is a public API provided for X/Twitter, Bluesky and such, the modern v2 API generates an OpenAPI spec. Typically deployed using Cloudflare Workers, this TypeScript app uses Hono for routing, i18next localization, zod API validation.

## @fxembed/atmosphere (monorepo package)

- **Path:** `packages/atmosphere/`. The worker and tests import it via `"@fxembed/atmosphere"`.
- **Build:** `npm run build:atmosphere` (runs before the worker build).
- **Transports:** `public` | `anonymous-proxy` (credentials) | `proxy-relay` (to another host’s OpenAPI) | `authenticated` (interface stub, not implemented) — see `packages/atmosphere/src/transports/`.
- **Bluesky:** runtime wiring (API roots, proxy) — `setBlueskyProviderEnv` + `setBlueskyProxyRuntime` from `worker.ts` and `@fxembed/atmosphere/providers/bluesky-runtime`.
- **Instagram:** same pattern — `setInstagramProviderEnv` + `setInstagramProxyRuntime` from `worker.ts`. The account proxy (`providers/instagram/account-proxy.ts`) calls `i.instagram.com/api/v1/…` with a `sessionid` cookie from `credentials.json`’s `instagram.accounts`, rotating accounts on 401/403/429. Logged-out paths still work without it; the proxy-only routes (likers, follow lists, tagged, stories, user search, typeahead) answer `501`. Android app id / capabilities / UA in `providers/instagram/constants.ts` come from a decompiled `com.instagram.android` build — see the comments there before changing them.
- **Threads:** `packages/atmosphere/src/providers/threads/`. Logged-out `threads.com` Relay GraphQL (`client.ts`) plus an account proxy (`account-proxy.ts` + `private-api.ts`) that reuses the _Instagram_ credential pool — `resolveThreadsAccounts` is `resolveInstagramAccounts` — and only swaps in the Threads app fingerprint. Endpoint paths, parameter names and the app id / capabilities / UA in `providers/threads/constants.ts` come from a decompiled `com.instagram.barcelona` build; the smali (not the JADX output) is where the `text_feed/…` and `fbsearch/text_app/…` route templates survive. Proxy-only routes (search, typeahead, trends, likes, follow lists, Replies/Reposts/Media tabs) answer `501` without credentials; post / profile / timeline / conversation prefer the proxy and fall back to logged-out.
- **TikTok:** `packages/atmosphere/src/providers/tiktok/`, routes registered from `src/providers/tiktok/atmosphere-register.ts`. Everything is read from TikTok's public server-rendered pages — the post page and `tiktok.com/@handle` (`__UNIVERSAL_DATA_FOR_REHYDRATION__`), and `/embed/v2/:id`, `/embed/@handle`, `/embed/tag/:tag`, `/embed/music/:id` (`__FRONTITY_CONNECT_STATE__`). **The Android app API is not a usable surface:** ByteDance signs requests (`X-Gorgon`/`X-Ladon`/`X-Argus`, native code in `libmetasec_ov.so`), and unsigned calls answer `200` with an empty body. Only `/aweme/v1/aweme/detail/` and `/aweme/v1/multi/aweme/detail/` answer unsigned, and only for a handful of requests per IP before a long `429` cooldown — so they stay a single-video fallback. TikTok's web `/api/…` endpoints need `X-Bogus`/`msToken` and are equally out. That is why there are no TikTok routes for comments, likers, follow lists, keyword search, typeahead or trends. `providers/tiktok/constants.ts` documents this and carries the app fingerprint plus the app's own route names, read out of a decompiled `com.zhiliaoapp.musically` 46.7.2 build. The `/proxy` route is registered on both the TikTok realm and the Atmosphere host because media URLs point back at whichever host served the payload.
- **Data cache:** `packages/atmosphere/src/cache/` (`@fxembed/atmosphere/cache`). `worker.ts` picks a backend with `setAtmosphereCacheStore(createDefaultCacheStore())`: the Cache API (`caches.default`) on Workers, an in-memory LRU elsewhere. `API_CACHE_ENABLED=false` turns it off. Providers wrap upstream calls in `cached(host, { key, ttl, shouldCache }, loader)`. For X, pass `cache: { namespace, ttl }` on a `graphQLOrchestrator` request or a `graphqlRequest` call, and the key is built from the upstream variables and headers. TTLs live in `providers/twitter/cache-policy.ts`. The cache stores **raw upstream data**, not processed output, so one entry serves the embed realms (including Discord, which skips the response cache) and the API realm. Only store real results: never cache failures, `{ errors }` payloads, or missing/suspended accounts. Screen name → id is cached for 24 h and self-heals (`invalidateStaleScreenNameMapping` / `dropScreenNameMapping` in `profile.ts`). The cache is off in tests (`test/helpers/env.ts`); `test/apiCache.test.ts` turns it on with a memory store.
- **Proxy-relay OpenAPI (optional):** `npm run openapi:atmosphere` fetches public specs and writes `packages/atmosphere/src/relay/generated/`. Use `createRelayFetch` from `@fxembed/atmosphere` for `User-Agent` + API key injection.
- **Self-hosting:** docs site `/deployment/atmosphere-transports/` — public-only, own proxy pool, relay to `https://api.fxtwitter.com` / `https://api.fxbsky.app`, or mixed. Mastodon / Twitter providers remain under `src/providers/*`; follow the Bluesky → `@fxembed/atmosphere` migration pattern when moving more code.

## MCP endpoints

- `src/mcp/` is a stateless MCP server over Streamable HTTP with JSON responses (no SSE stream, no sessions). `handleMcpRequest()` in `src/mcp/server.ts` handles `initialize`, `ping`, `tools/list`, `tools/call`; notifications get `202` with an empty body, `GET`/`DELETE` answer `405`, `OPTIONS` answers `204`.
- Tool catalogs live in `src/mcp/catalog/` (`twitter.ts`, `bluesky.ts`, `tiktok.ts`). Tools are declared with `defineTool` (`src/mcp/tools.ts`): the zod input schema is emitted with `z.toJSONSchema`, `/2/...` path placeholders are filled from the arguments and every other argument becomes a query parameter. `catalog/atmosphere.ts` rebases the catalogs under `/2/twitter/…` (names prefixed `twitter_`) and `/2/bluesky/…`.
- Mounted at `/mcp` on the `api` router (`api.fxtwitter.com/mcp`), the `bluesky-api` router (`api.fxbsky.app/mcp`) and the `atmosphere` router (`api.atmosphere.tools/mcp`). `createInternalDispatcher()` (`src/mcp/dispatch.ts`) calls the in-process Hono app, so MCP tool results are the same JSON as the REST API. On a host without a realm (local dev) use the realm prefixes: `/api/mcp`, `/blueskyapi/mcp`, `/atmosphere/mcp`.
- `cacheMiddleware` in `src/caches.ts` skips paths ending in `/mcp` — the cache layer only understands GET/HEAD/PURGE methods and would otherwise intercept POST JSON-RPC.
- Tests: `test/mcp.test.ts`. Docs: `docs/src/content/docs/api/mcp.mdx`.

## Environment variables

Environment variables are generally set in .env, not in Wrangler, except for certain secrets such as CREDENTIAL_KEY. When adding an environment variable, you generally have to add them in the following places for them to be included correctly during a build:

- `.env.example` (for documentation)
- `esbuild.config.mjs` (so it's passed to the worker during build)
- `vitest.config.mts` (for tests)
- `.github/workflows/deploy.yml` (So GitHub Actions variables/secrets are given to it during deployment)
- `src/types/env.d.ts` (for type documentation)
- `src/constants.ts` (We typically load all environment variables under the Constants object)

## Cursor Cloud specific instructions

### Prerequisites

- **Node.js Latest LTS (Currently 24.14.x)** (CI uses `24.14.1`). The VM uses nvm; run `source ~/.nvm/nvm.sh && nvm use 24.14.1` before any npm commands.
- Config files must exist before build/test: copy `wrangler.example.toml` → `wrangler.toml` and `.env.example` → `.env` if they don't already exist. `branding.json` is auto-copied from `branding.example.json` during build if missing.

### Key commands

| Task          | Command                                                        |
| ------------- | -------------------------------------------------------------- |
| Install deps  | `npm install`                                                  |
| Lint          | `npm run lint:eslint`                                          |
| Format        | `npm run prettier`                                             |
| Build (local) | `npm run build-local`                                          |
| Test          | `npm run test`                                                 |
| Dev server    | `npx wrangler dev --local` (serves on `http://localhost:8787`) |

### Docs site (`docs/`)

- Guide screenshots are static assets under `docs/public/guide/readme/` (served as `/guide/readme/*` in the docs site).
- Refresh API reference specs from **production**: `cd docs && npm run extract-openapi`
- Refresh from your **local worker** (after `wrangler dev --local`): `cd docs && npm run extract-openapi:local` (default port `8787`; custom: `npm run extract-openapi:local -- 9000`). The script sets `Host` to `api.fxtwitter.com` / `api.fxbsky.app` so routing matches production.
- Then `npm run dev` in `docs/` to preview.

### Dev server testing notes

- The worker routes by `Host` header. Use `-H "Host: fxtwitter.com"` (or `fxbsky.app`, `api.fxtwitter.com`, etc.) with curl to hit different realms.
- Embed responses require a bot User-Agent (e.g. `-H "User-Agent: Discordbot/2.0"`); otherwise the worker redirects to the original platform.
- Tests run inside Miniflare (local Cloudflare Workers simulator) via `@cloudflare/vitest-pool-workers` and use extensive mocks in `test/mocks/` — no real API credentials needed.
- No Cloudflare account or authentication is required for build, test, or local dev.

### Gotchas

- `credentials.enc.json` is optional; build gracefully falls back to empty strings if missing.
- `wrangler dev` triggers a build automatically (via the `[build]` section in `wrangler.toml`).
