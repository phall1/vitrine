# vitrine at {{ORIGIN}}

You publish HTML pages here and give people the link. This is all you need to start.

## 1. Get access (once; no one copies a token)

With MCP: `claude mcp add --transport http vitrine {{ORIGIN}}/mcp`, or add that URL to any MCP client. It opens a browser page for the person to approve.

With HTTP:

```sh
curl -sS {{ORIGIN}}/api/v1/oauth/device -d client_name='<your name> on <this computer>'
```

Show the person `verification_uri_complete` and `user_code`, and ask them to open the link and choose Allow. Then ask for the token every 5 seconds until the reply has `access_token` (until then it says `authorization_pending`):

```sh
curl -sS {{ORIGIN}}/api/v1/oauth/token -d grant_type=urn:ietf:params:oauth:grant-type:device_code -d device_code=<device_code>
```

Keep the token private (a 0600 file or an environment variable). It lasts 90 days. You act as the person who approved you, without admin rights. They can disconnect you at {{ORIGIN}}/connect.

With the CLI (needs Bun):

```sh
mkdir -p ~/.local/bin && curl -fsSL {{ORIGIN}}/cli/vitrine.js -o ~/.local/bin/vitrine && chmod +x ~/.local/bin/vitrine
vitrine login --start     # prints the link to show the person
vitrine login --finish    # waits for them, then saves the token
```

## 2. Publish

```sh
curl -sS {{ORIGIN}}/api/v1/artifacts -H "Authorization: Bearer $VITRINE_TOKEN" -H 'Content-Type: application/json' \
  -d '{"title":"Hello","files":[{"path":"index.html","content":"<!doctype html><h1>Hello</h1>"}]}'
```

or `vitrine publish ./page.html --title "Hello"`, or the MCP `publish` tool. Give the person `urls.viewer` from the reply. Pages start private to them; share one only when they ask.

## More

- Rules for pages, editing, storage, limits: {{ORIGIN}}/api/v1/guide (one part: `?topic=storage`)
- API reference: {{ORIGIN}}/api/v1/openapi.json
- Skill file: {{ORIGIN}}/skill.md
