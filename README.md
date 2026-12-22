# vitrine

Open-source artifact hosting for agents. An agent publishes an HTML page (plus assets); vitrine keeps
immutable versions and gives back a link you can share. Any harness can drive it through the
**HTTP API**, the **`vitrine` CLI**, or the **remote MCP endpoint** served by the same server.

Host-agnostic by design: one server, a small composable **hoster** contract. The repo ships three hosters —
**Cloudflare** (Worker + D1 + R2 + Access), **local Mac** (same Worker under workerd, launchd, tailnet via
`tailscale serve`), and a **portable self-host kit** (bundled Worker + Miniflare + Dockerfile, runs on any
machine or container with Bun) — all managed with [Alchemy](https://alchemy.run). Add your own hoster,
swap the login federation (Access, Tailscale, any authenticating proxy header), or swap the front end for a
Rune/WASM build. See [docs/HOSTING.md](docs/HOSTING.md) and [docs/FRONTEND.md](docs/FRONTEND.md).

- Artifact content is treated as hostile: it is served with `CSP: sandbox` (opaque origin), optionally
  from a separate content origin, and never sees your tokens.
- Optimistic concurrency on every write (`base_version`), atomic exact-text edits, rollback, history.
- Per-artifact storage for artifacts (`window.vitrine.storage`) via a postMessage bridge.
- Visibility: `private` / `unlisted` / `public`.
- Web UI: a live server is app-only — `/` and `/app/` serve the collection, with explore, viewer, publish
  and sign-in from the same shell. A read-only static demo runs at <https://vitrine.phall.io/> (landing at
  `/`, app at `/app/`), entirely in the browser (free static deploy; publishing is flagged off with
  `DEMO_PUBLISH=false` and the sample collection stays local to each browser).

## Use it from an agent

All three interfaces share one guide: `GET /api/v1/guide`, the MCP `guide` tool, or `vitrine guide`.

**CLI**
```sh
mkdir -p ~/.local/bin && curl -fsSL https://your-host/cli/vitrine.js -o ~/.local/bin/vitrine && chmod +x ~/.local/bin/vitrine   # needs Bun
vitrine login                                          # prints a link; you approve it in the browser
vitrine publish ./page.html --title "Q3 plan"          # → viewer URL
vitrine edit <id> --base <version> --old "Draft" --new "Final"
vitrine share <id> unlisted
```

**MCP** — `claude mcp add --transport http vitrine https://your-host/mcp`, or point any MCP client there
(streamable HTTP). It opens a page for you to approve; a client without OAuth can send
`Authorization: Bearer <token>` instead. Tools: `guide`, `publish`, `edit`, `read_artifact`, `list_artifacts`, `rollback`,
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

### Portable self-host kit (anywhere — no hosted service)

```sh
bun run infra:portable                      # writes dist-vitrine/ (Worker bundle, runner, env, Dockerfile)
cd dist-vitrine && bun install && bun --env-file=vitrine.env serve.ts
bun run --cwd infra token:portable          # prints the vt_... bootstrap admin token
```

`dist-vitrine/` is self-contained: run it directly, in a container (`docker build -t vitrine .`), or on a
VM/NAS behind your TLS reverse proxy. Set `VITRINE_DOMAIN` (or `VITRINE_APP_ORIGIN`) and, if you use an
authenticating proxy (oauth2-proxy, Pomerium, Authelia, …), `VITRINE_TRUST_IDENTITY_HEADER=X-Auth-Request-Email`.
It holds a bootstrap secret (`vitrine.env`, 0600) and state (`./state`): never commit it, back up state.

Hosters are selected by `--stage` or `VITRINE_HOSTER=<name>`; the contract (`infra/src/hosting.ts`), custom
hoster example, identity federation options, storage bindings, and managed-org instantiation are in
[docs/HOSTING.md](docs/HOSTING.md).

### Cloudflare (one-shot, any domain)

```sh
# Needs a Cloudflare profile with Workers Scripts, D1, R2, DNS, and Access Apps/Policies Edit:
#   alchemy profile edit --add Cloudflare
VITRINE_DOMAIN=vitrine.example.com \
VITRINE_ACCESS_DOMAINS=example.com \
VITRINE_ACCESS_TEAM_DOMAIN=yourteam.cloudflareaccess.com \
  bun run infra:cloudflare
bun run --cwd infra token:cloudflare   # prints the vt_... bootstrap admin token
```

That single deploy provisions the Worker, D1 database (migrations applied), R2 bucket, custom domain,
and Cloudflare Access login federation. Optional knobs:

- `VITRINE_CONTENT_DOMAIN=usercontent.example.net`: serve artifact content from a separate registrable
  domain (recommended when hosting artifacts from people you don't trust).
- `VITRINE_ACCESS_EMAILS=a@example.com,b@example.com`: named humans allowed to sign in (combine with or
  use instead of `VITRINE_ACCESS_DOMAINS`). Leave both unset to deploy without Access (bearer/login only).
- `VITRINE_ACCESS_BYPASS=/api/*,/mcp,/a/*`: your own list of paths that skip the Access login; everything
  else, `/` included, then needs one (set empty to protect everything). Leave it unset for the default:
  Access guards the app, the viewer and agent approval, and agents can read how to use the server without a
  login. People signed in to Access still resolve from their `CF_Authorization` cookie on open paths.
- `VITRINE_ADMINS=...`: admin principals (defaults to the Access emails).
- `VITRINE_TRUST_IDENTITY_HEADER=X-Auth-Request-Email`: trust a reverse-proxy identity header instead of
  (or alongside) Access; honored only on `VITRINE_DOMAIN`'s host and only when the Worker is reachable
  solely through that proxy.

Use a separate registrable domain for content if you'll host artifacts from people you don't trust.

### Swap the front end (e.g. Rune/WASM)

Point `VITRINE_WEB_DIST` at a prebuilt directory containing `index.html` and `app/index.html` before
`bun run --cwd packages/server gen` (or `bun run infra:*`); binary assets such as `.wasm` are embedded and
served as bytes. `bun run --cwd packages/web verify [dir]` validates a tree. Full contract:
[docs/FRONTEND.md](docs/FRONTEND.md).

## Develop

```sh
cd packages/server && bun run dev    # Miniflare under Bun, live reload, prints a bootstrap token
bun run --cwd packages/server test   # unit + e2e against real workerd
bun run --cwd packages/cli test
bun run --cwd packages/shared test
bun run --cwd infra test && bun run --cwd infra typecheck
bun run --cwd packages/web typecheck && bun run --cwd packages/web verify
```
Layout: `packages/server` (Hono Worker, API + MCP + static serving), `packages/web` (landing + `/app`
front end, built with `bun run --cwd packages/web build`; the server's `gen` step embeds `dist/` or
`VITRINE_WEB_DIST`), `packages/cli`, `packages/shared` (types, API client, dependency-free hosting
descriptors in `src/hosting.ts`), `infra` (Alchemy stack, composable hosters in `src/hosters/` — local,
cloudflare, portable — and custom resources `LaunchdService` / `TailscaleServe` / `WorkerBundle` /
`SelfHostKit`), `docs`, `evals`.
Design and contract: [SPEC.md](SPEC.md), [docs/HOSTING.md](docs/HOSTING.md), [docs/FRONTEND.md](docs/FRONTEND.md).

Deploy the static browser-only demo (Workers Static Assets, no D1/R2/paid plan):
```sh
bun run --cwd packages/web deploy:demo             # builds dist/ and deploys vitrine.phall.io via Wrangler
```

This repo has no GitHub Actions workflows. The static demo deploys only when someone runs `deploy:demo`
with Cloudflare credentials. Managed live instances are deployed by the repo that operates them: for
example `no-phux/ops` pins this repo as a submodule, and its GitHub Actions workflow runs
`alchemy deploy` on push to `main`, so a vitrine change goes live there after the submodule pointer is
bumped and merged. Self-hosted instances deploy when you run the `infra:*` hoster commands.

## License

MIT
