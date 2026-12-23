# vitrine HTTP API (v1)

Base: `<APP_ORIGIN>/api/v1`. JSON in and out. Machine-readable: `GET /api/v1/openapi.json`.
Rules for agents (concurrency, sizes, isolation): `GET /api/v1/guide` ([AGENTS.md](AGENTS.md); topics in [GUIDE.md](GUIDE.md)).

## Auth

- Agents: `Authorization: Bearer vt_<secret>`. An invalid or revoked bearer is always `401`.
- `BOOTSTRAP_TOKEN` (server secret), when set, authenticates as principal `admin`.
- Browsers: `POST /login` with a token mints a separate login-session token (`ses_…`, 30 days, revoked
  by `POST /logout` and by revoking the token it came from) and sets it as an HttpOnly `SameSite=Strict`
  cookie on the app origin. `/login` and `/logout` always require same-origin (`Origin` = `APP_ORIGIN`,
  or `Sec-Fetch-Site: same-origin` when no `Origin` is sent), else `403`.
- `TRUST_TAILSCALE_HEADERS=1`: `Tailscale-User-Login` is the principal, only on requests whose `Host` is
  `APP_ORIGIN`'s host (what `tailscale serve` forwards); loopback hosts are token-only.
- `TRUST_IDENTITY_HEADER=<header>` (e.g. `X-Auth-Request-Email`): an authenticating reverse proxy in front
  of the server can assert the signed-in email; the header is honored only on `APP_ORIGIN`'s exact host
  (and only if the configured name is a valid HTTP header token). `via` is `"header"`.
- Cloudflare Access: if `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` are set, a valid `Cf-Access-Jwt-Assertion`
  header (or the `CF_Authorization` cookie the browser still sends on Access-bypassed paths like `/api/*`)
  — RS256, `aud`, `iss` = `https://<ACCESS_TEAM_DOMAIN>`, `exp` required, `nbf` honored → its `email`.
- Proxy identities (Tailscale, identity header, Access) must look like `user@domain`. `admin` and
  principals without `@` are reserved for tokens, so a proxy identity can never be the bootstrap admin.
- Cookie / Tailscale / identity-header / Access credentials are *ambient*: non-GET requests carrying them
  must come from the app origin (`Origin` = `APP_ORIGIN`, never the request's own URL; or
  `Sec-Fetch-Site: same-origin` without `Origin`), else `403`.
- Host allowlist: when `APP_ORIGIN` is set or Tailscale headers are trusted, a request whose `Host` is not
  `APP_ORIGIN`'s or `CONTENT_ORIGIN`'s host (or a loopback name, token-only) is `421 misdirected`.
- Reads of `unlisted`/`public` artifacts need no auth. Writes always do.
- `/mcp` accepts bearer tokens only.
- Every `401` carries `login` (how to get a token, step by step) and `WWW-Authenticate` with
  `resource_metadata` (RFC 9728), which MCP clients follow by themselves.

### Agent access

An agent gets its own token when a person approves it. No one copies a token.

- **Device flow** (RFC 8628), for anything that can send HTTP. `POST /api/v1/oauth/device` with
  `client_name` → `{device_code, user_code, verification_uri, verification_uri_complete, expires_in,
  interval}`. Show the person the link and the code. Poll `POST /api/v1/oauth/token` with
  `grant_type=urn:ietf:params:oauth:grant-type:device_code` and `device_code`: `400
  authorization_pending`, `slow_down`, `access_denied` or `expired_token`, then `200 {access_token, …}` once.
- **Authorization code + PKCE** (OAuth 2.1), for MCP clients. Metadata at
  `/.well-known/oauth-protected-resource[/mcp]` and `/.well-known/oauth-authorization-server`; dynamic
  registration at `POST /api/v1/oauth/register` (nothing is stored; the client id is signed). Redirects
  go only to a registered https address, or http on loopback at any port, and never to this server itself
  (a hosted page could read the code). Client ID Metadata Documents are
  not supported.
- **The person** answers at `/connect`, which also lists and disconnects their agents. Only a credential the
  browser or identity proxy attaches counts there, never a bearer token, and every POST must come from this
  origin. Allow also needs a box ticked. An approval can be taken back there before the agent has its token. Requests expire after 10 minutes, codes after 60 seconds; each works once.
- **The token** (`vta_…`, stored hashed, 90 days) acts as the person who approved it, `via: "agent"`. It is
  never admin, can't approve agents, create tokens or become a browser session. It stops working when
  disconnected, or when the token behind the approving browser session is revoked. Removing someone from
  Cloudflare Access does not revoke agents they approved: revoke those with `DELETE /api/v1/tokens/<agt_…>`
  (`GET /api/v1/tokens` lists them under `agents`).
- **Rate limits** (`429 rate_limited`, `Retry-After`): requests for access, per 10 minutes: 10 per network (IPv4
  address or IPv6 /64), 50 per IPv6 /48, 5000 in all; 30 code lookups per person. Networks are known only
  behind Cloudflare (`ACCESS_TEAM_DOMAIN` or `BEHIND_CLOUDFLARE=1`); elsewhere only the total applies, so a
  public self-hosted server should rate-limit `POST /api/v1/oauth/device` in its own proxy.

## Errors

`{"error": "<code>", "message": "...", ...details}`

| status | code | details |
|---|---|---|
| 400 | `invalid_request` | bad JSON / field / path / cursor |
| 400 | `invalid_content_type` | `index` (a `files[i].content_type` that is not a media type) |
| 400 | `missing_index` | version without `index.html` |
| 400 | `base_version_required` | `live_version` |
| 401 | `unauthorized` | `login` |
| 403 | `forbidden` | not owner / not admin / cross-origin ambient write |
| 403 | `read_only` | anonymous write to shared storage |
| 404 | `not_found` | also returned for private artifacts you cannot see |
| 404 | `unknown_topic` | `topics` |
| 409 | `conflict` | `live_version` |
| 409 | `not_a_number` | storage `incr` on a non-number value |
| 413 | `payload_too_large` | `limits` |
| 421 | `misdirected` | `Host` is not one of this server's origins |
| 422 | `edit_failed` | `index`, `reason` (`not_found`/`ambiguous`), `matches`, `path` |
| 429 | `rate_limited` | `retry_after` (seconds) |
| 500 | `internal` | |

Limits: 32 MiB/file, 64 MiB/version, 256 files/version, path ≤ 512 chars; storage value ≤ 64 KiB JSON,
key ≤ 256 chars, 1000 keys per namespace (shared, and each viewer's user scope); ≤ 100 edits/request.

## Objects

```jsonc
// Artifact
{ "id": "uuid", "title": "…", "icon": "chart", "owner": "alice", "visibility": "private|unlisted|public",
  "live_version": "v_01…", "created_at": "ISO", "updated_at": "ISO",
  "urls": { "viewer": "<app>/v/<id>", "live": "<content>/a/<id>/live/", "version": "<content>/a/<id>/<v>/",
            "api": "<app>/api/v1/artifacts/<id>",
            "preview": "<content>/a/<id>/<v>~<exp>~<sig>/"   // owner only, private artifacts, valid 12h
  } }
// Version
{ "id": "v_<ulid>", "artifact_id": "…", "parent_version": "v_…|null", "label": "…|null",
  "created_at": "ISO", "created_by": "alice", "total_size": 1234,
  "files": { "index.html": { "sha256": "…", "size": 123, "content_type": "text/html; charset=utf-8" } } }
// FileInput
{ "path": "img/a.png", "content": "<utf8 text or base64>", "encoding": "utf8|base64" }
```

Write endpoints (create, publish, edit, rollback) return a compact
`{artifact, version: VersionSummary, urls}`. `urls` appears once, at the top level (the artifact object
there has no `urls`). `VersionSummary` = `{id, parent_version, label, created_at, created_by,
file_count, total_size}`; with `?verbose=1` `version` is the full Version (with `files`).
All URLs use `APP_ORIGIN` / `CONTENT_ORIGIN`, which may differ from the address the API was called on.

## Endpoints

### Meta
- `GET /health` → `{ok, version}`
- `GET /whoami` → `{principal, via, admin}`
- `GET /guide?topic=&format=json` → markdown (or `{topics, text}`): the short agent page, one topic, or `topic=all`
- `GET /openapi.json`

### Tokens (admin)
- `POST /tokens {name, principal?}` → `201 {id, token, principal, name, created_at}` (secret shown once; principal defaults to caller)
- `GET /tokens` → `{tokens: [{id, principal, name, created_at, revoked_at}], agents: [{id, principal, name, created_at, expires_at, revoked_at}]}`
- `DELETE /tokens/:tid` → `{revoked: true, id}`; takes `tok_…` and `agt_…` ids

### Artifacts
- `GET /artifacts?scope=mine|public&query=&cursor=&limit=` → `{artifacts, next_cursor}` (newest updated first; `limit` ≤ 200)
- `POST /artifacts {title?, icon?, visibility?, label?, files}` → `201`. `index.html` required. Defaults: title from the page's `<title>` (else `Untitled`), icon `page`, visibility `private`.
  Multipart also accepted: fields `title`/`icon`/`visibility`/`label`; each file part's path is its field
  name, or its filename when the field is `files`/`file`; an `.html` file sent as `file` becomes `index.html`
  (e.g. `curl -F file=@page.html -F css/a.css=@a.css`).
  A HoloRune world (`"format": "holorune.world/1"`, first or last key) sent as the only file needs no
  `index.html`: it is stored as `world.json` beside a generated page, and its file name is the default title.
- `GET /artifacts/:id` → Artifact
- `GET /artifacts/:id/viewer?version=` → viewer bootstrap used by the `/app` viewer:
  `{artifact, version, versions: [{id, label, created_at}], src, sandbox, viewer: {id, isOwner, canWrite}, vn, urls: {viewer, raw}}`.
  `version` defaults to the live version (404 if unknown); `src` is the content URL to frame, using a
  signed segment for private artifacts; `vn` is the storage-bridge nonce to append as `?vn=`.
- `PATCH /artifacts/:id {visibility?, title?, icon?, base_version?}` → Artifact. `base_version` optional; `409` if given and stale.
- `DELETE /artifacts/:id` → `{deleted: true, id}` (soft delete; everything 404s afterwards)

### Files
- `GET /artifacts/:id/files?version=` → `{artifact_id, version, files}` (default `live`)
- `GET /artifacts/:id/files/<path>?version=` → raw bytes, `X-Vitrine-Version` header. Sent with
  `Content-Security-Policy: sandbox` and `Content-Disposition: attachment` so it never renders on the app origin.

### Versions
- `GET /artifacts/:id/versions` → `{artifact_id, live_version, versions: [{id, parent_version, label, created_at, created_by, total_size, file_count}]}` newest first
- `GET /artifacts/:id/versions/:vid` → Version
- `POST /artifacts/:id/versions {base_version, files?, mode?: "patch"|"replace", remove?, title?, label?}` → `201`.
  `patch` overlays `files` on the base and deletes `remove`; `replace` uses exactly `files`. Multipart accepted (repeat `remove`).
- `POST /artifacts/:id/edits {base_version, path?="index.html", edits: [{old_text, new_text}], label?}` → `201`.
  Edits apply in order; each `old_text` must match exactly once at that point; any failure → `422`, nothing written.
- `POST /artifacts/:id/rollback {version, base_version?, label?}` → `201`; new version with the target's files
  (label defaults to `rollback to <version>`). `base_version` is advisory: checked when given, else the
  live version is the base.

Content mutations are optimistic: `base_version` (required for versions/edits, optional for rollback and
PATCH) must equal `live_version`, checked atomically in the same D1 transaction that commits. Losers get
`409 {error:"conflict", live_version}`. `?verbose=1` works on create, versions, edits and rollback.

### Storage (per artifact, two scopes)
Every route takes `?scope=shared` (default; one namespace per artifact) or `?scope=user` (the caller's
own namespace, keyed by principal). Reading needs view access. Writing `shared` needs an identified
caller (owner or any viewer with a token, login cookie, Tailscale identity, identity header, or Access JWT); anonymous
writes are `403 read_only`. `scope=user` without identity is `401 unauthorized`.

- `GET /artifacts/:id/kv?prefix=&scope=` → `{artifact_id, scope, keys: [{key, size, updated_at}]}`
- `GET /artifacts/:id/kv/:key?scope=` → `{key, scope, value, updated_at, found: true}`; `404` if missing, or with
  `?optional=1` → `{key, scope, value: null, updated_at: null, found: false}`
- `PUT /artifacts/:id/kv/:key?scope= {value}` → `{key, scope, value, updated_at}`
- `POST /artifacts/:id/kv/:key?scope= {op: "incr", delta?: number = 1}` → `{key, scope, value, updated_at}`:
  one atomic SQL upsert; a missing key starts at 0; `409 not_a_number` if the value is not a number.
- `DELETE /artifacts/:id/kv/:key?scope=` → `{deleted, key, scope}`

Keys may contain `/` (URL-encode them).

## Content (not under /api)

`GET <CONTENT_ORIGIN or APP_ORIGIN>/a/<id>/<version|live>/<path>` — artifact files.

- `<path>` empty or ending in `/` → `index.html`. `/a/<id>/<v>` redirects to `/a/<id>/<v>/`.
- Private artifacts: only via a signed segment `<version>~<exp>~<sig>` (viewer and `urls.preview`). Credentials are never read here.
- Headers: `Content-Security-Policy: sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads`,
  `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Access-Control-Allow-Origin: *`, no cookies.
  Concrete versions are `immutable`; `live` is `no-cache`. `ETag` = sha256.
- HTML responses get the `window.vitrine` bridge shim injected after `<head>`. The viewer loads the frame
  with `?vn=<nonce>` (fresh per load); the shim echoes it and the viewer answers only the current nonce,
  rotating it when the frame navigates. HTML served with `vn` is `Cache-Control: no-store`.
- `/a/-/holorune/<build>/{gpu.js,player.js,player.wasm}`: the shared HoloRune player, same headers, `immutable`.
- `/favicon.ico` and `/favicon.svg` are served on both origins.
- With `CONTENT_ORIGIN` set: `/a/…` on the app host redirects to the content host; the content host serves nothing but `/a/…`.

## Web UI
A live server is app-only: `/` and `/app` serve the app shell (collection), with `/app/explore` (public),
`/app/publish`, `/app/login`, and `/v/<id>?version=` (viewer; also `/app/v/<id>`). `/explore`, `/publish`
and `/login` serve the same shell as aliases; sessions end with `POST /logout`. The app reads everything
from `/api/v1`, including `GET /artifacts/:id/viewer` for the viewer frame. The marketing landing page and
seeded demo artifacts are not embedded or served by a live server.
The static demo worker (`packages/web/worker.ts`, `vitrine.phall.io`) serves the landing page at `/`, the
app at `/app/*`, and seeded demo artifacts under `/demo/*`; when no live API answers `/api/v1/health`, the
same front end runs in browser-only demo mode. The demo is read-only by default (`DEMO_PUBLISH=false`):
publish and visibility controls are hidden and the demo transport refuses writes. Enabling `DEMO_PUBLISH`
permits browser-local writes in localStorage only; nothing is sent to a server.

## MCP
`POST <APP_ORIGIN>/mcp`, streamable HTTP (stateless, JSON responses), `Authorization: Bearer vt_…`.
Tools: `guide`, `list_artifacts`, `get_artifact`, `read_artifact`, `publish`, `edit`, `list_versions`,
`rollback`, `set_visibility`, `delete_artifact`, `kv_get`, `kv_set`, `kv_incr`, `kv_delete`, `kv_list` — each
calls the endpoint above with your token; errors come back as `isError` results containing the same JSON
error. Requests need `Accept: application/json, text/event-stream`; no session or `initialize` is required
(see the guide's "MCP quickstart").

```sh
claude mcp add --transport http vitrine https://vitrine.example/mcp --header "Authorization: Bearer $VITRINE_TOKEN"
```
