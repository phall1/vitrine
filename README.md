# vitrine

Open-source artifact hosting for agents. An agent publishes an HTML page (plus assets); vitrine keeps
immutable versions and gives back a link you can share. Any harness can drive it through the
**HTTP API**, the **`vitrine` CLI**, or the **remote MCP endpoint** served by the same server.

Runs on **Cloudflare** (Worker + D1 + R2) or **on your own machine** (same Worker under workerd,
launchd, exposed on your tailnet with `tailscale serve`). Both are managed with [Alchemy](https://alchemy.run).

- Artifact content is treated as hostile: it is served with `CSP: sandbox` (opaque origin), optionally
  from a separate content origin, and never sees your tokens.
- Optimistic concurrency on every write (`base_version`), atomic exact-text edits, rollback, history.
- Per-artifact storage for artifacts (`window.vitrine.storage`) via a postMessage bridge.
- Visibility: `private` / `unlisted` / `public`.
- Web UI: landing/install page at `/`, the app at `/app` (collection, explore, viewer, publish, sign-in).
  A live hosted demo runs at <https://vitrine.phall.io/app/> entirely in the browser (free static deploy).

## Use it from an agent

All three interfaces share one guide: `GET /api/v1/guide`, the MCP `guide` tool, or `vitrine guide`.

**CLI**
```sh
npx @phall1/vitrine login --url https://your-host --token vt_...
vitrine publish ./page.html --title "Q3 plan"          # → viewer URL
vitrine edit <id> --base <version> --old "Draft" --new "Final"
vitrine share <id> unlisted
```

**MCP** — point any MCP client at `https://your-host/mcp` with header `Authorization: Bearer vt_...`
(streamable HTTP). Tools: `guide`, `publish`, `edit`, `read_artifact`, `list_artifacts`, `rollback`,
`set_visibility`, `kv_*`, …

**HTTP**
```sh
curl -H "Authorization: Bearer $VITRINE_TOKEN" -H 'content-type: application/json' \
  https://your-host/api/v1/artifacts \
  -d '{"title":"hello","files":[{"path":"index.html","content":"<h1>hi</h1>"}]}'
```
Full reference: [docs/API.md](docs/API.md), `GET /api/v1/openapi.json`.

**Shell-only harnesses**: drop [`skills/vitrine/SKILL.md`](skills/vitrine/SKILL.md) into your skills dir.

## Self-host

```sh
bun install
bun run infra:local          # macOS: launchd service + tailscale serve (never funnel)
bun run --cwd infra token:local   # print the bootstrap admin token
```
On the tailnet, people are identified by Tailscale (`Tailscale-User-Login`), so there's no login page.

```sh
VITRINE_DOMAIN=vitrine.example.com VITRINE_CONTENT_DOMAIN=usercontent.example.net \
  bun run infra:cloudflare    # needs a Cloudflare profile: alchemy profile edit --add Cloudflare
```
Use a separate registrable domain for content if you'll host artifacts from people you don't trust.

## Develop

```sh
cd packages/server && bun run dev    # wrangler dev, prints a bootstrap token
bun run --cwd packages/server test   # e2e against real workerd
bun run --cwd packages/cli test
```
Layout: `packages/server` (Hono Worker, API + MCP + static serving), `packages/web` (landing + `/app`
front end, built with `bun run --cwd packages/web build`; the server's `gen` step embeds `dist/`),
`packages/cli`, `packages/shared`, `infra` (Alchemy stages and custom `LaunchdService` /
`TailscaleServe` resources), `docs`, `evals`.
Design and contract: [SPEC.md](SPEC.md).

Deploy the static browser-only demo (Workers Static Assets, no D1/R2/paid plan):
```sh
cd packages/web && bun run build
bun run --cwd packages/web deploy:demo             # custom domain vitrine.phall.io
```

## License

MIT
