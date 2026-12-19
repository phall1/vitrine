# vitrine HTTP API (v1)

Base: `<APP_ORIGIN>/api/v1`. JSON in and out. Machine-readable: `GET /api/v1/openapi.json`.
Rules for agents (concurrency, sizes, isolation): `GET /api/v1/guide` ([GUIDE.md](GUIDE.md)).

## Auth

- Agents: `Authorization: Bearer vt_<secret>`. An invalid or revoked bearer is always `401`.
- `BOOTSTRAP_TOKEN` (server secret), when set, authenticates as principal `admin`.
- Browsers: `POST /login` with a token sets an HttpOnly `SameSite=Strict` cookie on the app origin.
- `TRUST_TAILSCALE_HEADERS=1`: `Tailscale-User-Login` is the principal (only behind `tailscale serve` on loopback).
- Cloudflare Access: if `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` are set, a valid `Cf-Access-Jwt-Assertion` → its `email`.
- Cookie / Tailscale / Access credentials are *ambient*: non-GET requests carrying them must come from
  the app origin (`Origin` matches or `Sec-Fetch-Site: same-origin`), else `403`.
- Reads of `unlisted`/`public` artifacts need no auth. Writes always do.
- `/mcp` accepts bearer tokens only.

## Errors

`{"error": "<code>", "message": "...", ...details}`

| status | code | details |
|---|---|---|
| 400 | `invalid_request` | bad JSON / field / path |
| 400 | `missing_index` | version without `index.html` |
| 400 | `base_version_required` | `live_version` |
| 401 | `unauthorized` | |
| 403 | `forbidden` | not owner / not admin / cross-origin ambient write |
| 404 | `not_found` | also returned for private artifacts you cannot see |
| 404 | `unknown_topic` | `topics` |
| 409 | `conflict` | `live_version` |
| 413 | `payload_too_large` | `limits` |
| 422 | `edit_failed` | `index`, `reason` (`not_found`/`ambiguous`), `matches`, `path` |
| 500 | `internal` | |

Limits: 32 MiB/file, 64 MiB/version, 256 files/version, path ≤ 512 chars; KV value ≤ 64 KiB JSON,
key ≤ 256 chars, 1000 keys/artifact; ≤ 100 edits/request.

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

Publish-type endpoints return `{artifact, version, urls}`.

## Endpoints

### Meta
- `GET /health` → `{ok, version}`
- `GET /whoami` → `{principal, via, admin}`
- `GET /guide?topic=&format=json` → markdown (or `{topics, text}`)
- `GET /openapi.json`

### Tokens (admin)
- `POST /tokens {name, principal?}` → `201 {id, token, principal, name, created_at}` (secret shown once; principal defaults to caller)
- `GET /tokens` → `{tokens: [{id, principal, name, created_at, revoked_at}]}`
- `DELETE /tokens/:tid` → `{revoked: true, id}`

### Artifacts
- `GET /artifacts?scope=mine|public&query=&cursor=&limit=` → `{artifacts, next_cursor}` (newest updated first; `limit` ≤ 200)
- `POST /artifacts {title?, icon?, visibility?, label?, files}` → `201`. `index.html` required. Defaults: title `Untitled`, icon `page`, visibility `private`.
  Multipart also accepted: fields `title`/`icon`/`visibility`/`label`; each file part's path is its field
  name, or its filename when the field is `files`/`file` (e.g. `curl -F "files=@index.html" -F "css/a.css=@a.css"`).
- `GET /artifacts/:id` → Artifact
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
- `POST /artifacts/:id/rollback {version, base_version, label?}` → `201`; new version with the target's files
  (label defaults to `rollback to <version>`).

Every mutation is optimistic: `base_version` must equal `live_version`, checked atomically in the same
D1 transaction that commits. Losers get `409 {error:"conflict", live_version}`.

### KV (per artifact)
- `GET /artifacts/:id/kv?prefix=` → `{artifact_id, keys: [{key, size, updated_at}]}` (viewers)
- `GET /artifacts/:id/kv/:key` → `{key, value, updated_at, found: true}`; `404` if missing, or with
  `?optional=1` → `{key, value: null, updated_at: null, found: false}` (viewers)
- `PUT /artifacts/:id/kv/:key {value}` → `{key, value, updated_at}` (owner)
- `DELETE /artifacts/:id/kv/:key` → `{deleted, key}` (owner)

Keys may contain `/` (URL-encode them).

## Content (not under /api)

`GET <CONTENT_ORIGIN or APP_ORIGIN>/a/<id>/<version|live>/<path>` — artifact files.

- `<path>` empty or ending in `/` → `index.html`. `/a/<id>/<v>` redirects to `/a/<id>/<v>/`.
- Private artifacts: only via a signed segment `<version>~<exp>~<sig>` (viewer and `urls.preview`). Credentials are never read here.
- Headers: `Content-Security-Policy: sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads`,
  `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Access-Control-Allow-Origin: *`, no cookies.
  Concrete versions are `immutable`; `live` is `no-cache`. `ETag` = sha256.
- HTML responses get the `window.vitrine.storage` bridge shim injected after `<head>`.
- With `CONTENT_ORIGIN` set: `/a/…` on the app host redirects to the content host; the content host serves nothing but `/a/…`.

## Viewer UI
`/` (your collection), `/explore` (public), `/v/<id>?version=` (viewer), `/login`, `POST /logout`.

## MCP
`POST <APP_ORIGIN>/mcp`, streamable HTTP (stateless, JSON responses), `Authorization: Bearer vt_…`.
Tools: `guide`, `list_artifacts`, `get_artifact`, `read_artifact`, `publish`, `edit`, `list_versions`,
`rollback`, `set_visibility`, `delete_artifact`, `kv_get`, `kv_set`, `kv_list` — each calls the endpoint above
with your token; errors come back as `isError` results containing the same JSON error.

```sh
claude mcp add --transport http vitrine https://vitrine.example/mcp --header "Authorization: Bearer $VITRINE_TOKEN"
```
