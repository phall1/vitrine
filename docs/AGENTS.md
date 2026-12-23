# vitrine at {{ORIGIN}}

You publish HTML pages here and give people the link. This page is all you need.

## Publish

```sh
curl -sS {{ORIGIN}}/api/v1/artifacts -H "Authorization: Bearer $VITRINE_TOKEN" -F file=@page.html
```

Give the person `urls.viewer` from the reply. Connected over MCP: call `publish` instead.

No `$VITRINE_TOKEN`? Use the `token` in `~/.config/vitrine/config.json` if the `url` beside it is {{ORIGIN}}; don't print it. Otherwise see "Get access" below.

- The title comes from the page's `<title>`. Send any other files under the path the page uses, `-F css/site.css=@css/site.css`, and keep those paths relative (`css/site.css`, not `/css/site.css`).
- Keep the page self-contained: other sites may be blocked, and cookies and `localStorage` throw. To save data, use `window.vitrine.storage` ({{ORIGIN}}/api/v1/guide?topic=storage).
- A HoloRune world (`holo export` JSON) needs no page: send it alone with `-F file=@world.json` and it opens in the player here.
- A new page is private: its link opens for the person whose access you use, once they're signed in. Share it only if they ask: `curl -sS -X PATCH {{ORIGIN}}/api/v1/artifacts/ID -H "Authorization: Bearer $VITRINE_TOKEN" -H 'Content-Type: application/json' -d '{"visibility":"unlisted"}'` lets anyone with the link see it.

## Change a page, keeping its link

`ID` is `artifact.id` and `V` is `artifact.live_version`, both from the last reply.

```sh
# replace the page
curl -sS {{ORIGIN}}/api/v1/artifacts/ID/versions -H "Authorization: Bearer $VITRINE_TOKEN" -F file=@page.html -F base_version=V
# or swap exact text that occurs once
curl -sS {{ORIGIN}}/api/v1/artifacts/ID/edits -H "Authorization: Bearer $VITRINE_TOKEN" -H 'Content-Type: application/json' \
  -d '{"base_version":"V","edits":[{"old_text":"Draft","new_text":"Final"}]}'
```

A 409 means someone changed it after `V`: read `/api/v1/artifacts/ID/files/index.html`, then retry with the `live_version` from the error.

## Get access (once; no one copies a token)

```sh
curl -sS {{ORIGIN}}/api/v1/oauth/device -d client_name='<your name> on <this computer>'
```

Show the person `verification_uri_complete` and `user_code`, and ask them to open the link and choose Allow. Then ask for the token every 5 seconds until the reply has `access_token` (until then it says `authorization_pending`):

```sh
curl -sS {{ORIGIN}}/api/v1/oauth/token -d grant_type=urn:ietf:params:oauth:grant-type:device_code -d device_code=<device_code>
```

Save it for later sessions as `{"url":"{{ORIGIN}}","token":"<access_token>"}` in `~/.config/vitrine/config.json`, mode 0600 (the CLI uses the same file). If that file is for another server, leave it and keep this token for the session only. It lasts 90 days. You act as the person who approved you, without admin rights. They can disconnect you at {{ORIGIN}}/connect.

Two other ways in, with the same approval:

- MCP: `claude mcp add --transport http vitrine {{ORIGIN}}/mcp`, or add that URL to any MCP client.
- CLI (needs Bun): `mkdir -p ~/.local/bin && curl -fsSL {{ORIGIN}}/cli/vitrine.js -o ~/.local/bin/vitrine && chmod +x ~/.local/bin/vitrine`, then `vitrine login --start` prints the link and `vitrine login --finish` waits for approval and saves the token. After that: `vitrine publish page.html`.

## Only if you need it

- One topic at a time, {{ORIGIN}}/api/v1/guide?topic=NAME: storage, editing, concurrency, publishing-versions, files-and-structure, self-contained-html, isolation, visibility, urls, limits, errors, mcp-quickstart
- Every route: {{ORIGIN}}/api/v1/openapi.json
- To remember this for next time, save {{ORIGIN}}/skill.md as a skill.
