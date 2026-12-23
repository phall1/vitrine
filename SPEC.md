# vitrine — spec (v1)

Open-source, self-hostable artifact hosting for agents. An agent publishes an HTML page (plus assets);
vitrine stores immutable versions and serves them at a shareable URL. Any harness can use it through
the HTTP API, the `vitrine` CLI, or the remote MCP endpoint served by the same server.

## Principles
- **HTTP API is the source of truth.** CLI and MCP are thin clients over it. No logic lives only in a client.
- **One codebase, many hosters.** The server is written against the Workers runtime API (Hono on workerd).
  - `cloudflare` hoster: Worker + D1 (metadata) + R2 (files) + custom domain + optional Access login. Deployed by Alchemy.
  - `local` hoster: same Worker run by workerd/Miniflare on the Mac with persisted local D1/R2 state,
    kept alive by launchd, exposed on the tailnet with `tailscale serve`. Also managed by Alchemy
    (custom resources `LaunchdService`, `TailscaleServe`).
  - `portable` hoster: builds a self-contained kit (bundled Worker, Miniflare runner, env with bootstrap
    token, Dockerfile, persisted state) runnable on any machine/container with Bun; no hosted service.
  - A hoster is an Effect returning a flat deployment record (`infra/src/hosting.ts`); anyone can add one
    and select it via `--stage`/`VITRINE_HOSTER`. Shared dependency-free descriptors in
    `packages/shared/src/hosting.ts` let an external org stack build the same Access apps and Worker env.
  - Storage is reached only through `D1Database`/`R2Bucket` bindings, so all hosters run identical code.
  - Login federation is pluggable: bearer tokens, cookie sessions, Tailscale, Cloudflare Access, or any
    reverse-proxy identity header (`TRUST_IDENTITY_HEADER`).
  - The front end is swappable: `VITRINE_WEB_DIST` embeds any prebuilt tree (e.g. Rune/WASM) that meets
    `packages/web/contract.ts` (`docs/FRONTEND.md`).
- **Artifact content is hostile.** It is agent-written HTML/JS and must never run with access to the
  app origin (tokens, API, UI).
- Infra in Alchemy everywhere. TypeScript, Bun for tooling and runtime (no Node), Bun workspaces (keep it simple).

## Repo layout
```
packages/server   Hono Worker: API, static front-end serving, content serving, remote MCP (/mcp)
packages/web      Landing page + /app single-page front end (vanilla TS/CSS, static build, demo worker)
packages/cli      `vitrine` CLI (Bun, zero deps beyond fetch), thin over the API
packages/shared   types + API client + dependency-free hosting descriptors (src/hosting.ts)
infra/            alchemy.run.ts: hoster registry (`local`, `cloudflare`, `portable`); src/hosters/;
                  custom resources; runtime/serve.ts Miniflare runner
docs/             AGENTS.md (the one short page agents read; served at /, /llms.txt, /api/v1/guide and, as a skill,
                  /skill.md), GUIDE.md (details by topic), API.md, HOSTING.md, FRONTEND.md
evals/            eval harness: agents build artifacts via vitrine only; Playwright render check
```

## Data model
- **Artifact**: `id` (uuid slug), `title`, `icon` (one word), `owner` (principal), `visibility`
  (`private` | `unlisted` | `public`), `live_version`, `created_at`, `updated_at`, `deleted_at`.
- **Version**: `id` (opaque, e.g. `v_<ulid>`), `artifact_id`, `parent_version`, `label`, `created_at`,
  `files`: map path → {sha256, size, content_type}. Immutable. Files stored content-addressed in R2
  under `blobs/<sha256>`.
- **Token**: `id`, hashed secret, `principal`, `name`, `created_at`, `revoked_at`.
- **Storage per artifact** (runtime storage, table `storage`): `artifact_id`, `principal` (`''` = shared
  scope, else that viewer's user scope), `key`, `value` (JSON, ≤64 KiB), `updated_at`.

## Auth
- Agents: `Authorization: Bearer vt_<secret>`. Tokens created with `vitrine token create` (admin) or the
  bootstrap token printed on first start / set as a secret by Alchemy.
- Agents without a token ask for one and a person approves it at `/connect` (device flow, or OAuth
  authorization code + PKCE for MCP clients): a named `vta_` token that acts as that person, is never admin,
  lasts 90 days and can be revoked at `/connect`. See "Agent access" in docs/API.md.
- Tailnet humans: on the `local` target, `tailscale serve` adds `Tailscale-User-Login`; trust it **only**
  when the server is bound to loopback (config flag `TRUST_TAILSCALE_HEADERS=1`) and only on requests whose
  `Host` is `APP_ORIGIN`'s host (the name `tailscale serve` forwards, port included). That login is the principal.
- Cloudflare humans: Cloudflare Access JWT header, or the `CF_Authorization` cookie on Access-bypassed paths
  such as `/api/*` (when `ACCESS_AUD`/`ACCESS_TEAM_DOMAIN` are configured; `aud`, `iss`, `exp` required, `nbf`),
  else token. Machine clients use bearer tokens on the bypassed API/MCP paths without an Access login.
- Reverse-proxy humans: `TRUST_IDENTITY_HEADER=<header name>` (e.g. `X-Auth-Request-Email` from oauth2-proxy
  or Pomerium) is the principal, honored only on `APP_ORIGIN`'s exact host and only when the config name is a
  valid header token; the value must be `user@domain`. `via` is `"header"`.
- Proxy identities (Tailscale, Access, identity header) must be `user@domain`; `admin` and every principal
  without `@` are reserved for tokens, so no proxy identity can become the bootstrap admin or a token-only
  principal.
- Host allowlist: with `APP_ORIGIN` set or Tailscale trust on, any other `Host` than `APP_ORIGIN`'s or
  `CONTENT_ORIGIN`'s is `421` (DNS rebinding); loopback names are also served but token-only.
- Local trust boundary: anything that can open a TCP connection to the loopback port can forge `Host` and
  `Tailscale-User-Login` — that is, other processes and other users on the Mac. Browsers cannot (rebinding
  sends the attacker's `Host`; custom headers need CORS). The fix, `tailscale serve unix:<0700 socket>`
  with the TCP port token-only, needs root/operator-with-sudo for `tailscale serve` of a socket
  (`tailscale` 1.104: "must be root, or be an operator and able to run 'sudo tailscale'"), so the
  unattended deploy does not use it. Keep the local target on single-user Macs.
- Viewing: `private` → owner only; `unlisted` → anyone with link; `public` → anyone, listed in /explore.
- Writes always need auth. No anonymous upload, ever.

## Content isolation
- Config `CONTENT_ORIGIN`. If set (e.g. `https://usercontent.example`), artifact files are served only
  there, path `/a/<artifact>/<version>/<path>`, and the app origin's viewer embeds it in an iframe.
  Content origin never accepts cookies/auth and never serves API routes.
- If not set (tailnet, single hostname): the viewer embeds the artifact in
  `<iframe sandbox="allow-scripts allow-forms allow-popups allow-modals allow-downloads">`
  (**never** `allow-same-origin`), and content responses carry
  `Content-Security-Policy: sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads`
  so even direct navigation to the content URL gets an opaque origin.
- Content responses: no cookies, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`.
- Runtime bridge (`window.vitrine.storage.get/set/list/delete/incr`, `window.vitrine.viewer`,
  `window.vitrine.ready`): the artifact talks to the parent via `postMessage`; the parent (app origin) does
  the authenticated storage call, scoped to that artifact, enforcing the viewer's permission. Scopes:
  `shared` (default; one namespace per artifact; everyone who can view reads, owner and any identified
  viewer write; anonymous read-only) and `user` (one namespace per identified viewer). Errors carry a
  `code` (`read_only`, `unauthorized`, `too_large`, `not_a_number`, `invalid`, `not_found`, `unavailable`,
  `forbidden`, `timeout`). The viewer answers only messages carrying its current per-load nonce: minted by
  the server per viewer load as `<random>.<exp>.<hmac(artifact, version, random, exp)>` (10 minutes),
  passed in the frame URL as `?vn=`, injected into the shim by the content server only when it verifies for
  that artifact and version, and rotated when the frame navigates. So a page reached by in-frame navigation,
  or handed another artifact's nonce, never gets the first artifact's storage. Replies use targetOrigin
  `'*'`: the frame is sandboxed into an opaque origin on both targets, so no origin would match; the reply
  goes to `e.source` only while the nonce is still current.
- Privacy: inside the viewer the artifact learns the viewer's identity (`window.vitrine.viewer.id`); the
  viewer states this under the frame.

## HTTP API (JSON, all under /api/v1)
- `GET  /artifacts?query=&cursor=&limit=` — list mine (+ public with `?scope=public`)
- `POST /artifacts` — create. Body: `{title, icon?, files: [{path, content, encoding?:"utf8"|"base64"}], label?}`
  or multipart. `index.html` required, unless the only file is a HoloRune world (see docs/API.md). Returns artifact + version + urls.
- `GET  /artifacts/:id` — metadata, live_version, visibility, urls (no content)
- `GET  /artifacts/:id/viewer?version=` — viewer bootstrap: `{artifact, version, versions, src, sandbox, viewer, vn, urls}`;
  `src` is the signed content URL for private artifacts, `vn` the per-load storage-bridge nonce
- `GET  /artifacts/:id/files?version=` — file list; `GET /artifacts/:id/files/*path?version=` — raw file
- `POST /artifacts/:id/versions` — publish. Body `{base_version, files, mode:"patch"|"replace", remove?, title?, label?}`.
  `409 {error:"conflict", live_version}` if base_version is not live.
- `POST /artifacts/:id/edits` — `{base_version, path?="index.html", edits:[{old_text,new_text}]}`.
  Each old_text must match exactly once at time of application or `422` naming the failing edit; atomic.
- Write responses are compact `{artifact, version: {id, label, file_count, …}, urls}` (`urls` once, top
  level); `?verbose=1` returns the full file manifest.
- `GET  /artifacts/:id/versions` — history; `POST /artifacts/:id/rollback {version, base_version?}`
  (`base_version` advisory: checked when given)
- `PATCH /artifacts/:id {visibility?, title?, icon?, base_version?}` (`base_version` advisory)
- `DELETE /artifacts/:id` — soft delete
- `GET/PUT/DELETE /artifacts/:id/kv/:key?scope=shared|user`, `POST /artifacts/:id/kv/:key {op:"incr", delta?}`
  (atomic), `GET /artifacts/:id/kv?prefix=&scope=`
- `GET  /guide?topic=` — the short agent page; with a topic, that section of docs/GUIDE.md (`all` for the whole file). MCP `guide` returns the same
- `GET  /openapi.json`
- Errors: `{error: code, message, ...}` with stable codes. Limits: 32 MiB/file, 64 MiB/version, 256 files.

## URLs
- Live server: `/` and `/app` both serve the app shell (my collection); `/app/explore` (public),
  `/app/publish`, `/app/login`, and the viewer at `<APP_ORIGIN>/v/<id>` (or `/app/v/<id>`) are the same
  client-rendered shell reading `/api/v1`. `/explore`, `/publish` and `/login` are aliases; `POST /logout`
  ends a session. Live servers are app-only: the static landing/install page and seeded demo artifacts
  are not embedded or served there.
- Static demo (`vitrine.phall.io`): landing/install page at `/`, the demo app at `/app/*`, and seeded demo
  artifacts under `/demo/a/*`.
- Raw content: `<CONTENT_ORIGIN or APP_ORIGIN>/a/<id>/<version|live>/<path>`.
- `/favicon.ico`, `/favicon.svg` on both origins.
- Every URL in a response uses `APP_ORIGIN` / `CONTENT_ORIGIN` (request origin when unset). Clients print
  server-provided URLs and never build their own.

## MCP (remote, streamable HTTP at /mcp, bearer auth)
Tools mirror the API 1:1: `guide`, `list_artifacts`, `get_artifact`, `read_artifact`, `publish`,
`edit`, `list_versions`, `rollback`, `set_visibility`, `delete_artifact`, `kv_get/kv_set/kv_incr/kv_delete/kv_list`.
Shared rules (concurrency, isolation, URLs, limits) are stated once in the server instructions and the
guide; tool descriptions stay short and specific.

## CLI
`vitrine login --url <server> --token <t>` (stores ~/.config/vitrine/config.json; env `VITRINE_URL`,
`VITRINE_TOKEN` override), `vitrine publish <dir|file> [--id ID --base V] [--title] [--label]`,
`vitrine edit <id> --base V --old ... --new ...` (or `--edits edits.json`), `vitrine ls`, `vitrine get <id>`,
`vitrine cat <id> [path]`, `vitrine pull <id> <dir>`, `vitrine share <id> private|unlisted|public`,
`vitrine versions <id>`, `vitrine rollback <id> <version>`, `vitrine rm <id>`, `vitrine guide [topic]`,
`vitrine kv ls|get|set|incr|rm <id> … [--scope shared|user]`, `--verbose` on writes,
`vitrine token create <name>`. Every command supports `--json`. Exit codes: 0 ok, 2 usage, 3 conflict, 4 auth, 1 other.

## Done-when (v1)
1. `bun run infra:local` (alchemy, stage local) brings the server up under launchd on the Mac, reachable
   at `https://<mac>.<tailnet>.ts.net:<port>/` via tailscale serve, surviving reboot.
2. `alchemy deploy --stage cloudflare` deploys the same server to Cloudflare (needs domain config; may be
   dry-run validated if no domain chosen yet); `--stage portable` writes a runnable self-host kit; custom
   hosters implement `infra/src/hosting.ts`.
3. API, CLI, MCP pass an end-to-end test suite against a local server (create → edit → conflict → rollback
   → visibility → KV → isolation headers).
4. Eval loop: ≥5 fresh subagents, given only docs + one interface each (CLI / MCP / curl), each build a
   real artifact (designs for vitrine itself); all publish successfully and render with no console errors
   in Playwright; friction found is fixed in docs/API.
5. Public repo `phall1/vitrine`, MIT, README with quickstart for all three interfaces.

## Server implementation notes and deviations (v1)
Recorded by the server implementation; docs/API.md is the detailed reference.
- **Token API (addition):** `POST/GET /api/v1/tokens`, `DELETE /api/v1/tokens/:id` (admin), plus
  `GET /api/v1/whoami`, `GET /api/v1/health`, `GET /api/v1/artifacts/:id/versions/:vid`. Admin = principal
  `admin` (bootstrap token) or anyone listed in the `ADMINS` var.
- **Private content URLs:** the content origin never reads credentials, so private artifacts are served only
  through a signed version segment `/a/<id>/<version>~<exp>~<hmac>/<path>` minted by the viewer (and returned
  to owners as `urls.preview`, 12h). Unsigned `/a/…` for private artifacts is 404.
- **CSP sandbox in both modes:** content responses carry the sandbox CSP even when `CONTENT_ORIGIN` is set
  (defense in depth; artifacts behave identically on both targets and cannot share storage via the content origin).
  Content also sends `Access-Control-Allow-Origin: *`, required for sandboxed (opaque-origin) pages to fetch
  their own files and load module scripts.
- **Storage bridge delivery:** the `window.vitrine.storage` shim is injected by the content server into
  every served HTML document (after `<head>`); it talks to the viewer page via `postMessage`. Outside the viewer
  its calls reject. Missing keys resolve to `null`.
- **Rollback** publishes a new version (parent = base) whose files equal the target; history is append-only.
- **PATCH and rollback `base_version`** are optional (checked when present) so visibility/title changes and
  rollbacks need no re-read; the CLI fetches the live version when `--base` is omitted and says so.
- **Ambient credentials** (session cookie, Tailscale header, reverse-proxy identity header, Access JWT) are
  accepted for non-GET API calls only from the app origin (`Origin` = `APP_ORIGIN`, never the request URL;
  `Sec-Fetch-Site: same-origin` when no Origin). Without `APP_ORIGIN` the request origin is the reference.
  `/mcp` accepts bearer tokens only.
- **Viewer login:** `/login` (same-origin only) accepts a token and mints a login session (`ses_…` token,
  30 days, table `token_sessions` records its parent) stored in an HttpOnly SameSite=Strict cookie on the
  app origin. `/logout` (same-origin only) revokes it; revoking the parent token kills its sessions.
- **content_type** on JSON file uploads must be a media type (`type/subtype` + params, no CR/LF), else
  `400 invalid_content_type`.
- **Migrations:** `packages/server/migrations/*.sql`, idempotent; the worker self-applies missing ones on first
  request, recording them in wrangler's `d1_migrations` table so alchemy/wrangler-applied runs agree.
- **Bundled text:** `docs/GUIDE.md` and migrations are compiled into `src/generated/assets.ts` by
  `bun run gen` (run by `dev`/`test`) so any bundler works without text loaders.
- **Front end:** `packages/web` builds a static site to `dist/` (Bun.build): the `/app` SPA consuming
  `/api/v1` (and the viewer bootstrap endpoint), plus the static-demo-only landing at `/` and four seeded
  demo artifacts under `/demo/a/` (`vitrine-in-vitrine` is the self-portrait: the landing preview, and
  first in the demo collection/explore). `bun run gen` embeds the app assets — excluding `index.html`,
  `landing.*` and `demo/**` — into `src/generated/web.ts` (text as UTF-8, binary assets such as
  `.wasm`/images/fonts as base64); `VITRINE_WEB_DIST` can substitute any prebuilt tree that passes
  `packages/web/contract.ts` (e.g. Rune/WASM), and any embedded static asset is served with its content
  type. The live server serves the shell at `/`, `/app`, `/app/*`, `/explore`, `/publish`, `/login` and
  `/v/<id>` with `Cache-Control: no-store` and a strict CSP (`script-src 'self' 'wasm-unsafe-eval'`);
  `/v/<id>` returns 404 status for artifacts the caller cannot view (the app renders 404s from the API).
- **Static demo deploy:** `packages/web/worker.ts` + `wrangler.jsonc` serve the same `dist/` from Workers
  Static Assets (free plan, no D1/R2) with SPA fallbacks and sandbox headers; `/api/v1/health` answers
  `{ok:false, demo:true, publish:<DEMO_PUBLISH>}`, so the app runs a browser-only backend (seeded demo
  artifacts kept in localStorage and framed via blob: URLs) at zero cost. The demo is read-only by
  default: `DEMO_PUBLISH` in `wrangler.jsonc` is `false` (the publish/visibility write paths are hidden
  and refused); if a host explicitly enables it (`1`/`true`/`yes`), visitor writes still stay in that
  browser's localStorage and are never shared.
