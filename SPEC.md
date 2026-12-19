# vitrine — spec (v1)

Open-source, self-hostable artifact hosting for agents. An agent publishes an HTML page (plus assets);
vitrine stores immutable versions and serves them at a shareable URL. Any harness can use it through
the HTTP API, the `vitrine` CLI, or the remote MCP endpoint served by the same server.

## Principles
- **HTTP API is the source of truth.** CLI and MCP are thin clients over it. No logic lives only in a client.
- **One codebase, two targets.** The server is written against the Workers runtime API (Hono on workerd).
  - `cloudflare` target: Worker + D1 (metadata) + R2 (files). Deployed by Alchemy.
  - `local` target: same Worker run by workerd/Miniflare on the Mac with persisted local D1/R2 state,
    kept alive by launchd, exposed on the tailnet with `tailscale serve`. Also managed by Alchemy
    (custom resources `LaunchdService`, `TailscaleServe`).
  - Storage is reached only through `D1Database`/`R2Bucket` bindings, so both targets run identical code.
- **Artifact content is hostile.** It is agent-written HTML/JS and must never run with access to the
  app origin (tokens, API, UI).
- Infra in Alchemy everywhere. TypeScript, Bun for tooling, pnpm workspace optional (keep it simple).

## Repo layout
```
packages/server   Hono Worker: API, viewer UI, content serving, remote MCP (/mcp)
packages/cli      `vitrine` CLI (Bun/Node, zero deps beyond fetch), thin over the API
packages/shared   types + API client used by cli (and mcp if useful)
infra/            alchemy.run.ts: stages `local` (Mac) and `cloudflare`; custom resources
docs/             GUIDE.md (rules agents read before publishing), API.md
skills/vitrine/SKILL.md   drop-in skill for shell-only harnesses
evals/            eval harness: agents build artifacts via vitrine only; Playwright render check
```

## Data model
- **Artifact**: `id` (uuid slug), `title`, `icon` (one word), `owner` (principal), `visibility`
  (`private` | `unlisted` | `public`), `live_version`, `created_at`, `updated_at`, `deleted_at`.
- **Version**: `id` (opaque, e.g. `v_<ulid>`), `artifact_id`, `parent_version`, `label`, `created_at`,
  `files`: map path → {sha256, size, content_type}. Immutable. Files stored content-addressed in R2
  under `blobs/<sha256>`.
- **Token**: `id`, hashed secret, `principal`, `name`, `created_at`, `revoked_at`.
- **KV per artifact** (v1 runtime storage): `artifact_id`, `key`, `value` (JSON, ≤64 KiB), `updated_at`.

## Auth
- Agents: `Authorization: Bearer vt_<secret>`. Tokens created with `vitrine token create` (admin) or the
  bootstrap token printed on first start / set as a secret by Alchemy.
- Tailnet humans: on the `local` target, `tailscale serve` adds `Tailscale-User-Login`; trust it **only**
  when the server is bound to loopback (config flag `TRUST_TAILSCALE_HEADERS=1`). That login is the principal.
- Cloudflare humans: Cloudflare Access JWT header if configured, else token.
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
- Runtime bridge (`window.vitrine.storage.get/set/list/delete`) is a small script injected by the viewer
  page into nothing — the artifact talks to the parent via `postMessage`; the parent (app origin) does
  the authenticated KV call, scoped to that artifact, enforcing the viewer's permission
  (read for viewers, write for owner; unlisted/public viewers get per-artifact shared KV read-only in v1).

## HTTP API (JSON, all under /api/v1)
- `GET  /artifacts?query=&cursor=&limit=` — list mine (+ public with `?scope=public`)
- `POST /artifacts` — create. Body: `{title, icon?, files: [{path, content, encoding?:"utf8"|"base64"}], label?}`
  or multipart. `index.html` required. Returns artifact + version + urls.
- `GET  /artifacts/:id` — metadata, live_version, visibility, urls (no content)
- `GET  /artifacts/:id/files?version=` — file list; `GET /artifacts/:id/files/*path?version=` — raw file
- `POST /artifacts/:id/versions` — publish. Body `{base_version, files, mode:"patch"|"replace", remove?, title?, label?}`.
  `409 {error:"conflict", live_version}` if base_version is not live.
- `POST /artifacts/:id/edits` — `{base_version, path?="index.html", edits:[{old_text,new_text}]}`.
  Each old_text must match exactly once at time of application or `422` naming the failing edit; atomic.
- `GET  /artifacts/:id/versions` — history; `POST /artifacts/:id/rollback {version, base_version}`
- `PATCH /artifacts/:id {visibility?, title?, icon?, base_version}`
- `DELETE /artifacts/:id` — soft delete
- `GET/PUT/DELETE /artifacts/:id/kv/:key`, `GET /artifacts/:id/kv?prefix=`
- `GET  /guide?topic=` — the agent guide (markdown), same text MCP `guide` returns
- `GET  /openapi.json`
- Errors: `{error: code, message, ...}` with stable codes. Limits: 32 MiB/file, 64 MiB/version, 256 files.

## URLs
- Viewer: `<APP_ORIGIN>/v/<id>` (chrome: title, version picker, share state, "open raw").
- Raw content: `<CONTENT_ORIGIN or APP_ORIGIN>/a/<id>/<version|live>/<path>`.
- Home `/`: my artifacts; `/explore`: public ones.

## MCP (remote, streamable HTTP at /mcp, bearer auth)
Tools mirror the API 1:1: `guide`, `list_artifacts`, `get_artifact`, `read_artifact`, `publish`,
`edit`, `list_versions`, `rollback`, `set_visibility`, `delete_artifact`, `kv_get/kv_set/kv_list`.
Tool descriptions carry the same rules as the guide (optimistic concurrency, isolation, size limits).

## CLI
`vitrine login --url <server> --token <t>` (stores ~/.config/vitrine/config.json; env `VITRINE_URL`,
`VITRINE_TOKEN` override), `vitrine publish <dir|file> [--id ID --base V] [--title] [--label]`,
`vitrine edit <id> --base V --old ... --new ...` (or `--edits edits.json`), `vitrine ls`, `vitrine get <id>`,
`vitrine cat <id> [path]`, `vitrine pull <id> <dir>`, `vitrine share <id> private|unlisted|public`,
`vitrine versions <id>`, `vitrine rollback <id> <version>`, `vitrine rm <id>`, `vitrine guide [topic]`,
`vitrine token create <name>`. Every command supports `--json`. Exit codes: 0 ok, 2 usage, 3 conflict, 4 auth, 1 other.

## Done-when (v1)
1. `bun run infra:local` (alchemy, stage local) brings the server up under launchd on the Mac, reachable
   at `https://<mac>.<tailnet>.ts.net:<port>/` via tailscale serve, surviving reboot.
2. `alchemy deploy --stage cloudflare` deploys the same server to Cloudflare (needs domain config; may be
   dry-run validated if no domain chosen yet).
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
- **PATCH `base_version`** is optional (checked when present) so visibility/title changes need no re-read.
- **Ambient credentials** (session cookie, Tailscale header, Access JWT) are accepted for non-GET API calls only
  from the app origin (Origin / Sec-Fetch-Site check). `/mcp` accepts bearer tokens only.
- **Viewer login:** `/login` accepts a token and stores it in an HttpOnly SameSite=Strict cookie on the app origin.
- **Migrations:** `packages/server/migrations/*.sql`, idempotent; the worker self-applies missing ones on first
  request, recording them in wrangler's `d1_migrations` table so alchemy/wrangler-applied runs agree.
- **Bundled text:** `docs/GUIDE.md` and migrations are compiled into `src/generated/assets.ts` by
  `bun run gen` (run by `dev`/`test`) so any bundler works without text loaders.
