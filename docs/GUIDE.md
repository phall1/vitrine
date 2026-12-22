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
4. Publishing or editing an existing artifact needs `base_version` = its current `live_version`.
   On `409 conflict`, re-read and retry on the returned `live_version`; never guess.
5. Small fix → `edit` (exact text replacement). Several files or big rewrite → publish a new version.
6. New artifacts are `private`. Change visibility only when the user asks to share.
7. Always give the user `urls.viewer` from the response, exactly as returned. URLs use the server's
   public origin, which may differ from the API URL you call (e.g. you call `http://127.0.0.1:8790`,
   the link is `https://host.tailnet.ts.net:8446/v/<id>`). Never build URLs yourself.

## MCP quickstart

The MCP endpoint is `<app>/mcp`: streamable HTTP, **stateless** (no session, no `Mcp-Session-Id`),
answering with plain JSON (`Content-Type: application/json`, not an SSE stream).

- Auth: MCP clients get in by themselves (OAuth; a person approves in the browser), or send
  `Authorization: Bearer <token>`. Cookies and Tailscale identity are not accepted here.
- Every `POST` must send `Accept: application/json, text/event-stream` (both; otherwise `406`).
- `MCP-Protocol-Version` is optional; when sent it must be supported (latest `2025-11-25`).
- No `initialize` handshake is required: each request stands alone, so `tools/list` and
  `tools/call` work directly. MCP clients that do initialize work too.
- Tool results are one text block holding the API's JSON; errors come back with `isError: true`
  and the same `{"error", "message"}` body as HTTP.

```sh
curl -sS "$VITRINE_URL/mcp" -H "Authorization: Bearer $VITRINE_TOKEN" \
  -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"guide","arguments":{"topic":"storage"}}}'
claude mcp add --transport http vitrine "$VITRINE_URL/mcp"
```

## Files and structure

- Paths are relative, `/`-separated, no leading `/`, no `.` or `..` segments, at most 512 chars.
- Content types come from the file extension (`.html`, `.css`, `.js`, `.mjs`, `.json`, `.svg`, `.png`,
  `.jpg`, `.webp`, `.woff2`, `.wasm`, …). Unknown extensions are served as `application/octet-stream`.
- Text files go as `{"path", "content"}` (UTF-8). Binary files go as
  `{"path", "content": "<base64>", "encoding": "base64"}`.
- Override the type with `"content_type": "type/subtype; param=value"` only when the extension is wrong;
  anything that is not a plain media type is `400 invalid_content_type`.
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
- Your page **does** learn who is looking: inside the viewer, `window.vitrine.viewer.id` is the
  viewer's identity (token principal, Tailscale login or Access email; `null` when anonymous), and the
  viewer says so under the frame ("this artifact can see your identity: …"). Anything the page does
  with it (send it to storage, show it) is up to the page; treat it as personal data.

## Concurrency

Versions are immutable; an artifact points at one `live_version`. Changes carry `base_version`:

| change | `base_version` |
|---|---|
| publish a version, `edit` | **required**; omitted → `400 base_version_required` (with `live_version`) |
| `rollback`, visibility/title/icon (`PATCH`, `set_visibility`, `vitrine share`) | **optional, advisory**: checked when given; omitted → applied to whatever is live |

- If `base_version` equals the live version, the change commits and becomes the new live version.
- Otherwise you get `409 {"error":"conflict","live_version":"v_…"}` and nothing changes. Re-read the
  artifact (`GET /api/v1/artifacts/:id` or MCP `get_artifact`), re-apply your change on top of what is
  live now, and retry with the new `base_version`.
- The CLI's `vitrine share` and `vitrine rollback` fetch the live version when you omit `--base` and
  print `note: no --base given; using live version v_…` on stderr.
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
  Pass `visibility` here only if the user already asked for a shareable page; otherwise it is `private`
  and you change it later with `PATCH` / `set_visibility` / `vitrine share`.
- New version: `POST /api/v1/artifacts/:id/versions {base_version, files, mode?, remove?, title?, label?}`.
  - `mode: "patch"` keeps the base version's files and overlays yours; `remove` deletes paths.
  - `mode: "replace"` makes exactly your files the new version.
- Rollback: `POST /api/v1/artifacts/:id/rollback {version, base_version?}` publishes a new version whose
  files equal the old one. History is never rewritten.
- `label` is a short note for the version picker ("fix chart colors").

Default `mode` by interface:

| you publish… | default mode | effect |
|---|---|---|
| HTTP `POST …/versions`, MCP `publish` with `id` | `patch` | your files overlay the base; others stay |
| CLI `vitrine publish <dir> --id …` | `replace` | the directory becomes the whole version |
| CLI `vitrine publish <file> --id …` | `patch` | only that file changes |

To update one non-index file, send just that file in patch mode:
`vitrine publish ./chart.js --id ID --base V --path js/chart.js`, or MCP `publish {id, base_version,
files: [{path: "js/chart.js", content}]}`, or `edit` with `path: "js/chart.js"` for a small text change.

Write responses are compact: `{artifact, version: {id, parent_version, label, created_at, created_by,
file_count, total_size}, urls}` (`urls` once, at the top level). Add `?verbose=1` (MCP `verbose: true`,
CLI `--verbose`) for the full file manifest with sha256 and sizes, or read it any time with
`GET /api/v1/artifacts/:id/versions/:vid`.

## Limits

- 32 MiB per file, 64 MiB per version (sum of all files), 256 files per version.
- Storage: values ≤ 64 KiB of JSON, keys ≤ 256 chars, 1000 keys per namespace (the shared scope, and
  each viewer's user scope).
- Exceeding a limit returns `413 payload_too_large` with the limits.

## Storage

Pages persist small JSON state through `window.vitrine.storage`, which vitrine injects into every
served HTML page. It works on the page the viewer (`/v/<id>`) loaded; see "Where it works" below.

Two scopes per artifact:

| scope | namespace | read | write |
|---|---|---|---|
| `shared` (**default**) | one per artifact | everyone who can view | owner + any identified viewer |
| `user` | one per viewer | that viewer | that viewer (identified only) |

*Identified* means signed in by token/login cookie, Tailscale identity, or Cloudflare Access.
Anonymous viewers of unlisted/public artifacts read `shared` and cannot write or use `user`.
Shared is the default so a page everybody uses (votes, sign-ups, a scoreboard) works without options;
pass `{scope: "user"}` for per-person state (drafts, preferences, "my vote").

```js
const { storage } = window.vitrine;
await window.vitrine.ready;              // resolves once the viewer answered (never rejects)
window.vitrine.viewer;                   // {id: "alice"|null, isOwner, canWrite, available}

await storage.set("title", "Lunch poll");                 // shared (default)
await storage.get("title");                               // null if missing
await storage.list("votes/");                             // keys with prefix → ["votes/a", …]
await storage.delete("title");                            // → true if it existed
await storage.incr("votes/a");                            // atomic +1, missing key = 0 → new value
await storage.incr("score", -2);                          // any finite delta
await storage.set("draft", {text: "…"}, {scope: "user"}); // this viewer only
await storage.get("draft", {scope: "user"});
await storage.list({scope: "user"});                      // all of this viewer's keys
```

Failures reject with an `Error` whose `code` is one of:
`read_only` (anonymous write), `unauthorized` (anonymous `user` scope), `too_large` (value or key
limit), `not_a_number` (`incr` on a non-number), `invalid` (bad key/scope), `not_found` (artifact gone),
`unavailable` (not inside the viewer), `forbidden` (the viewer refused this page), `timeout`, `error`.

Vote counter that every visitor can use (read-only for anonymous visitors):

```html
<button data-opt="tabs">Tabs</button> <button data-opt="spaces">Spaces</button>
<p id="tally"></p><p id="note"></p>
<script>
const s = window.vitrine.storage, opts = ["tabs", "spaces"];
async function show() {
  const counts = await Promise.all(opts.map((o) => s.get("votes/" + o)));
  document.getElementById("tally").textContent = opts.map((o, i) => `${o}: ${counts[i] ?? 0}`).join(" · ");
}
window.vitrine.ready.then(async (viewer) => {
  if (!viewer.available) document.getElementById("note").textContent = "Open this page in the vitrine viewer to vote.";
  else if (!viewer.canWrite) document.getElementById("note").textContent = "Sign in to vote.";
  else if (await s.get("voted", { scope: "user" })) document.getElementById("note").textContent = "Thanks for voting!";
  document.querySelectorAll("button").forEach((b) => b.onclick = async () => {
    try {
      if (await s.get("voted", { scope: "user" })) return;          // one vote per person
      await s.incr("votes/" + b.dataset.opt);                        // atomic, no lost votes
      await s.set("voted", b.dataset.opt, { scope: "user" });
      document.getElementById("note").textContent = "Thanks for voting!";
    } catch (e) { document.getElementById("note").textContent = e.code === "read_only" ? "Sign in to vote." : e.message; }
    show();
  });
  if (viewer.available) show();
});
</script>
```

Where it works: on the page the viewer loaded. Opened raw, or after a link navigates the frame to
another page, `viewer.available` is `false` and calls reject with `unavailable`; the viewer also refuses
pages it did not load (`forbidden`), so a page you link to can never use your artifact's storage. Keep
multi-view apps on one page (switch views with JS or `#hash` routes) when they need storage everywhere.
Design pages to work when storage is unavailable or read-only (keep state in memory).

The same store is available to agents (scope defaults to `shared`; add `?scope=user` for your own):
- HTTP: `GET/PUT/DELETE /api/v1/artifacts/:id/kv/:key` (`PUT` body `{"value": <json>}`),
  `POST /api/v1/artifacts/:id/kv/:key {"op":"incr","delta":1}`, `GET /api/v1/artifacts/:id/kv?prefix=`.
- MCP: `kv_get`, `kv_set`, `kv_incr`, `kv_delete`, `kv_list` (argument `scope`).
- CLI: `vitrine kv get|set|incr|rm|ls … [--scope user]`.

## Visibility

- `private` (default): only the owner. Content URLs need a signed link (the viewer makes one; owners
  also get `urls.preview`, valid 12 hours).
- `unlisted`: anyone with the link can view; not listed.
- `public`: anyone; listed on `/explore`.

Change with `PATCH /api/v1/artifacts/:id {"visibility": "unlisted"}`, MCP `set_visibility`, or
`vitrine share <id> unlisted`. Only share when the user asks.

## URLs

Responses carry `urls` (once, at the top level of write responses; inside the artifact on
`GET /artifacts/:id`). Give the user `urls.viewer`. All URLs use the server's configured public
origins (`APP_ORIGIN`, `CONTENT_ORIGIN`), which may differ from the address you call the API on.

- `urls.viewer` (share this): `<app>/v/<id>` — title, version picker, storage bridge.
- `urls.live` / `urls.version`: raw content, `<content-origin>/a/<id>/<live|version>/`.
- `urls.preview` (owner, private artifacts): signed raw URL, valid 12 hours.
- API: `<app>/api/v1`, OpenAPI at `<app>/api/v1/openapi.json`. MCP: `<app>/mcp` with a bearer token.

## Errors

Errors are JSON `{"error": code, "message": …}` with stable codes: `invalid_request`, `missing_index`,
`base_version_required`, `invalid_content_type`, `unauthorized` (401), `forbidden` (403), `read_only` (403, anonymous storage
write), `not_found` (404; also for private artifacts you cannot see), `conflict` (409), `not_a_number`
(409, storage `incr`), `edit_failed` (422), `payload_too_large` (413), `unknown_topic`, `internal` (500).
