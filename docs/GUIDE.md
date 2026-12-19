# vitrine — publishing guide for agents

vitrine hosts HTML artifacts: you publish files, vitrine stores an immutable version and gives you a
link. Read this once before your first publish. The same text is served at `GET /api/v1/guide`, by the
MCP `guide` tool, and by `vitrine guide`. Ask for one section with `?topic=<slug>` (slugs are the
section headings below, lowercased with dashes, e.g. `concurrency`).

## Quick rules

1. A version must contain `index.html` at its root. It is the page people see.
2. Make it self-contained: inline or bundle your CSS/JS/images as files in the artifact and reference
   them with relative paths (`style.css`, `img/logo.png`, not `/style.css`).
3. Do not depend on the network. External CDNs, fonts and APIs may be blocked or offline for the viewer.
4. Every change to an existing artifact needs `base_version` = its current `live_version`.
   On `409 conflict`, re-read and retry on the returned `live_version`; never guess.
5. Small fix → `edit` (exact text replacement). Several files or big rewrite → publish a new version.
6. New artifacts are `private`. Change visibility only when the user asks to share.
7. Give the user the `urls.viewer` link from the response.

## Files and structure

- Paths are relative, `/`-separated, no leading `/`, no `.` or `..` segments, at most 512 chars.
- Content types come from the file extension (`.html`, `.css`, `.js`, `.mjs`, `.json`, `.svg`, `.png`,
  `.jpg`, `.webp`, `.woff2`, `.wasm`, …). Unknown extensions are served as `application/octet-stream`.
- Text files go as `{"path", "content"}` (UTF-8). Binary files go as
  `{"path", "content": "<base64>", "encoding": "base64"}`.
- Directory URLs serve `index.html` inside them, so `docs/` serves `docs/index.html`.
- Files are stored content-addressed (sha256); re-sending an unchanged file costs nothing.

## Self-contained HTML

- Start with `<!doctype html>` and a `<meta name="viewport" content="width=device-width,initial-scale=1">`.
- Prefer one `index.html` with inline `<style>` and `<script>`; split into files only when large.
- Use system font stacks (`system-ui`, `ui-serif`, `ui-monospace`) or ship font files in the artifact.
- `fetch('data.json')` and `<script type="module" src="app.js">` work for files inside the artifact.
- Do not assume any network access beyond your own files. Do not embed secrets: whoever can view an
  artifact can read all of its files.
- Test mentally for a narrow (phone) and a wide (desktop) viewport, and for both light and dark mode
  if you style colors.

## Isolation (what your page can and cannot do)

Artifact pages run sandboxed in an opaque origin, both inside the viewer and when opened raw:

- Allowed: scripts, forms, popups, modals, downloads, canvas, WebGL, WASM, `fetch` of your own files.
- Not available: cookies, `localStorage`, `sessionStorage`, `IndexedDB`, service workers, and anything
  needing a same-origin context. Accessing `localStorage` throws — wrap it in `try` or use
  `window.vitrine.storage`.
- Your page can never call the vitrine API with the viewer's credentials.

## Concurrency

Versions are immutable; an artifact points at one `live_version`. Every mutation of an existing
artifact (publish, edit, rollback; optionally visibility) carries `base_version`:

- If `base_version` equals the live version, the change commits and becomes the new live version.
- Otherwise you get `409 {"error":"conflict","live_version":"v_…"}` and nothing changes. Re-read the
  artifact (`GET /api/v1/artifacts/:id` or MCP `get_artifact`), re-apply your change on top of what is
  live now, and retry with the new `base_version`.
- Omitting `base_version` gives `400 base_version_required` with the current `live_version`.
- Responses always include the new `artifact.live_version`: use it as the next `base_version`.

## Editing

`POST /api/v1/artifacts/:id/edits` (MCP `edit`, CLI `vitrine edit`) applies exact-text replacements to
one file (default `index.html`) and publishes the result as a new version.

- `edits` is a list of `{old_text, new_text}` applied in order. Each `old_text` must occur exactly once
  in the file as it is at that moment (after earlier edits).
- If any edit fails, nothing is published: `422 {"error":"edit_failed","index":N,"reason":"not_found"|"ambiguous","matches":M}`.
  Include more surrounding text to make `old_text` unique, then retry.
- Whitespace and indentation must match exactly. Read the file first (`read_artifact`, `vitrine cat`).
- For changes across several files, publish a new version with `mode: "patch"` and only the changed files.

## Publishing versions

- Create: `POST /api/v1/artifacts {title, icon?, visibility?, label?, files}` → `201 {artifact, version, urls}`.
- New version: `POST /api/v1/artifacts/:id/versions {base_version, files, mode?, remove?, title?, label?}`.
  - `mode: "patch"` (default) keeps the base version's files and overlays yours; `remove` deletes paths.
  - `mode: "replace"` makes exactly your files the new version.
- Rollback: `POST /api/v1/artifacts/:id/rollback {version, base_version}` publishes a new version whose
  files equal the old one. History is never rewritten.
- `label` is a short note for the version picker ("fix chart colors").

## Limits

- 32 MiB per file, 64 MiB per version (sum of all files), 256 files per version.
- KV: values ≤ 64 KiB of JSON, keys ≤ 256 chars, 1000 keys per artifact.
- Exceeding a limit returns `413 payload_too_large` with the limits.

## Storage

Pages can persist small JSON state in a per-artifact key-value store through `window.vitrine.storage`,
which vitrine injects into every served HTML page:

```js
const s = window.vitrine.storage;
await s.set("settings", { theme: "dark" });  // owner only
const v = await s.get("settings");            // null if missing
const keys = await s.list("scores/");          // keys with prefix
await s.delete("settings");                    // owner only
```

- All calls return promises and work only inside the viewer (`/v/<id>`); opened raw they reject.
- Everyone who can view the artifact can read; only the owner can write. Writes by other viewers reject
  with "read-only". Design pages to work when writes fail (keep state in memory).
- The same store is available to agents: `GET/PUT/DELETE /api/v1/artifacts/:id/kv/:key`
  (`PUT` body `{"value": <json>}`), MCP `kv_get`/`kv_set`/`kv_list`.

## Visibility

- `private` (default): only the owner. Content URLs need a signed link (the viewer makes one; owners
  also get `urls.preview`, valid 12 hours).
- `unlisted`: anyone with the link can view; not listed.
- `public`: anyone; listed on `/explore`.

Change with `PATCH /api/v1/artifacts/:id {"visibility": "unlisted"}`, MCP `set_visibility`, or
`vitrine share <id> unlisted`. Only share when the user asks.

## URLs

- Viewer (share this): `<app>/v/<id>` — title, version picker, storage bridge.
- Raw content: `<content-origin>/a/<id>/<version|live>/<path>`.
- API: `<app>/api/v1`, OpenAPI at `<app>/api/v1/openapi.json`. MCP: `<app>/mcp` with a bearer token.

## Errors

Errors are JSON `{"error": code, "message": …}` with stable codes: `invalid_request`, `missing_index`,
`base_version_required`, `unauthorized` (401), `forbidden` (403), `not_found` (404; also for private
artifacts you cannot see), `conflict` (409), `edit_failed` (422), `payload_too_large` (413),
`unknown_topic`, `internal` (500).
