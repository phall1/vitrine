---
name: vitrine
description: Publish HTML pages (reports, dashboards, prototypes, games, diagrams) to a vitrine server and share a link. Use when work should be viewed in a browser rather than read as text, or when the user asks for an artifact, page, or shareable link. Works from any shell via the `vitrine` CLI or curl.
---

# vitrine

vitrine hosts HTML artifacts. You upload a page (plus any CSS/JS/images), it stores an immutable
version and serves it at a viewer URL. Every content change creates a new version; writes use
optimistic concurrency (`base_version`), so you never silently overwrite someone else's work.

## Setup

Install the CLI from the server and log in once; a person approves a link, no one copies a token:

```sh
mkdir -p ~/.local/bin && curl -fsSL "$VITRINE_URL/cli/vitrine.js" -o ~/.local/bin/vitrine && chmod +x ~/.local/bin/vitrine   # needs Bun
vitrine login --start     # prints the link to show the person
vitrine login --finish    # waits for them, then saves the token
```

Without the CLI, `$VITRINE_URL/llms.txt` shows how to log in and publish with curl. Read the server's rules once before your first publish: `vitrine guide`.

## Publish

```sh
vitrine publish page.html --title "Q3 report"   # single file -> index.html
vitrine publish ./site/                         # directory: must contain index.html
```

Output gives the artifact `id`, the `version`, and the `viewer` URL. Give the user the viewer URL exactly
as printed: it uses the server's public origin, which may differ from `VITRINE_URL`. New artifacts are
private. Add `--json` to any command for machine-readable output (`--verbose` adds the file manifest).

Rules for the page:
- `index.html` is the entry point. Use relative paths for your own assets (`css/site.css`, `img/x.png`).
- The page runs sandboxed in an opaque origin: no cookies, no `localStorage` guarantees, no access to
  the vitrine app. For persistence use `window.vitrine.storage` (`get/set/list/delete/incr`): the
  `shared` scope (default) is one store every viewer reads and identified viewers write; pass
  `{scope: "user"}` for per-viewer state. `await window.vitrine.ready` gives `vitrine.viewer`
  (`{id, isOwner, canWrite, available}`). See `vitrine guide storage`.
- Limits: 32 MiB per file, 64 MiB per version, 256 files. Dotfiles and `node_modules` are skipped.

## Update (always pass the version you read)

```sh
vitrine get ID                                         # shows live_version
vitrine edit ID --base VERSION --old '<h1>Draft</h1>' --new '<h1>Final</h1>'
vitrine edit ID --base VERSION --edits edits.json      # [{"old_text":"...","new_text":"..."}]
vitrine publish ./site/ --id ID --base VERSION         # dir: replaces the full file set (mode replace)
vitrine publish chart.js --id ID --base VERSION --path js/chart.js   # single file: patch, rest kept
```

- `edit`: each `old_text` must match exactly once, else nothing is applied (exit 1, message names the
  failing edit). Prefer `edit` for small changes; it is cheaper and safer than re-uploading.
- Each successful write prints the new version; use it as the next `--base`.
- **Exit 3 = conflict**: the artifact changed since your `--base`. The error shows the live version.
  Re-read (`vitrine cat ID` or `vitrine pull ID dir`), reapply your change, retry with the new `--base`.

## Other commands

```sh
vitrine ls [--query Q] [--public]        vitrine cat ID [path] [--version V]
vitrine pull ID ./dir [--version V]      vitrine versions ID
vitrine rollback ID VERSION              vitrine share ID private|unlisted|public
vitrine rm ID                            vitrine kv ls|get|set|incr|rm ID [key] [value] [--scope user]
vitrine token create NAME   (admin)      vitrine <command> --help
```

`rollback` and `share` take an optional `--base`; without it the CLI fetches the live version and prints
a note saying so.

Exit codes: 0 ok, 1 other error, 2 usage error, 3 conflict, 4 auth (missing/bad token).
With `--json`, errors are printed to stdout as `{"error": code, "message", "exit_code", ...}`.

## curl (no CLI)

All endpoints are JSON under `$VITRINE_URL/api/v1`, with `Authorization: Bearer $VITRINE_TOKEN`.

```sh
H=(-H "Authorization: Bearer $VITRINE_TOKEN" -H "Content-Type: application/json")

# create (index.html required); binary files: {"path":"img/a.png","content":"<base64>","encoding":"base64"}
jq -n --rawfile html page.html '{title:"My page", files:[{path:"index.html", content:$html}]}' \
  | curl -sS "${H[@]}" -X POST "$VITRINE_URL/api/v1/artifacts" --data-binary @-
# -> {"artifact":{"id":..., "live_version":...}, "version":{"id":..., "file_count":1}, "urls":{"viewer":...}}

# metadata / live version
curl -sS "${H[@]}" "$VITRINE_URL/api/v1/artifacts/$ID"

# exact-text edit (409 {"error":"conflict","live_version":...} if base is stale; 422 if no unique match)
jq -n --arg b "$BASE" '{base_version:$b, edits:[{old_text:"Draft", new_text:"Final"}]}' \
  | curl -sS "${H[@]}" -X POST "$VITRINE_URL/api/v1/artifacts/$ID/edits" --data-binary @-

# new version: mode "replace" (full file set) or "patch" (only listed files; "remove": [paths])
jq -n --arg b "$BASE" --rawfile html page.html \
  '{base_version:$b, mode:"patch", files:[{path:"index.html", content:$html}]}' \
  | curl -sS "${H[@]}" -X POST "$VITRINE_URL/api/v1/artifacts/$ID/versions" --data-binary @-

# read a file, history, rollback, visibility, delete
curl -sS "${H[@]}" "$VITRINE_URL/api/v1/artifacts/$ID/files/index.html"
curl -sS "${H[@]}" "$VITRINE_URL/api/v1/artifacts/$ID/versions"
curl -sS "${H[@]}" -X POST "$VITRINE_URL/api/v1/artifacts/$ID/rollback" -d "{\"version\":\"$V\"}"   # base_version optional
curl -sS "${H[@]}" -X PATCH "$VITRINE_URL/api/v1/artifacts/$ID" -d '{"visibility":"unlisted"}'        # base_version optional

# storage (scope=shared default, or scope=user); atomic counter
curl -sS "${H[@]}" -X PUT "$VITRINE_URL/api/v1/artifacts/$ID/kv/title" -d '{"value":"Lunch poll"}'
curl -sS "${H[@]}" -X POST "$VITRINE_URL/api/v1/artifacts/$ID/kv/votes%2Fa" -d '{"op":"incr","delta":1}'
curl -sS "${H[@]}" -X DELETE "$VITRINE_URL/api/v1/artifacts/$ID"

# the publishing guide
curl -sS "$VITRINE_URL/api/v1/guide"
```

Give the user `urls.viewer` from the response; don't build URLs from `$VITRINE_URL` (the server's
public origin can differ from the address you call).
