# Hosting vitrine: hosters, identity, storage, and composition

Vitrine is one server (`packages/server`, a Workers-runtime Hono app) with a small deployment contract.
Anything that can run the Worker with a D1-compatible database binding and an R2-compatible blob binding
can host it. The Alchemy stack in `infra/` ships three hosters and is built so another org can add its
own without forking the server:

| hoster | what it provisions | use |
| --- | --- | --- |
| `local` (`--stage local`) | bundled Worker under Miniflare/workerd on this Mac, launchd job `dev.vitrine.server`, persisted local D1/R2 in `~/.local/share/vitrine`, `tailscale serve` HTTPS listener (tailnet-only, never funnel) | development and personal tailnet hosting |
| `cloudflare` (`--stage cloudflare`) | Worker, D1 database (migrations applied), R2 bucket, custom domain(s), optional Cloudflare Access login federation | one-shot production on any Cloudflare account/domain |
| `portable` (`--stage portable`) | self-contained directory in `dist-vitrine/`: bundled Worker, Miniflare runner, `vitrine.env` (0600, incl. bootstrap token), Dockerfile, README; state persists in `./state` | laptops, VMs, containers, NAS, air-gapped hosts — no hosted service required |

Select a hoster with `--stage <name>` or override independently with `VITRINE_HOSTER=<name>`.

```sh
# local Mac + tailnet
bun run infra:local
bun run --cwd infra token:local

# Cloudflare (see README for all env knobs)
VITRINE_DOMAIN=vitrine.example.com \
VITRINE_ACCESS_DOMAINS=example.com \
VITRINE_ACCESS_TEAM_DOMAIN=yourteam.cloudflareaccess.com \
  bun run infra:cloudflare
bun run --cwd infra token:cloudflare

# portable kit (runnable on any machine or container with Bun)
bun run --cwd infra deploy:portable
cd dist-vitrine && bun install && bun --env-file=vitrine.env serve.ts
bun run --cwd infra token:portable
```

`dist-vitrine/` contains a bootstrap secret (`vitrine.env`) and user state (`state/`): never commit it,
back up `state/`, and put its directory in your deploy artifact store or volume.

## The hoster contract

`infra/src/hosting.ts` defines the whole seam:

```ts
interface HostInput {
  stage: string;              // Alchemy stage name
  serverEntry: string;        // absolute path to packages/server/src/index.ts
  migrationsDir: string;      // absolute path to packages/server/migrations
  compatibility: { date: string; flags: readonly string[] };
  infraDir: string;           // absolute path to infra/
}

interface HostDeployment {
  hoster: string;
  url: unknown;               // string or Alchemy Output; resolved when the stack prints outputs
  [key: string]: unknown;     // anything useful: origins, database/bucket names, token hint, dashboard URLs
}

interface Hoster {
  name: string;
  description: string;
  env?: readonly string[];    // env vars this hoster reads (documented + introspectable)
  deploy(input: HostInput): Effect.Effect<HostDeployment, unknown, unknown>;
}

const hoster = defineHoster({ name, description, env, deploy });
```

A hoster is an **Effect** that yields resources (Alchemy resources, Cloudflare resources, or your own
`Resource` implementations) and returns the flat output record. It owns only compute placement, storage
bindings, URL/domain wiring, and login federation. The server, HTTP API, CLI, MCP, front end, and storage
contract are unchanged.

Built-in hosters live under `infra/src/hosters/`:

- `local.ts` — `WorkerBundle`, `LaunchdService`, `TailscaleServe`
- `cloudflare.ts` — `Cloudflare.D1.Database`, `Cloudflare.R2.Bucket`, `Cloudflare.Worker`,
  `Cloudflare.Access.Application` (allow + bypass)
- `portable.ts` — `WorkerBundle` + `SelfHostKit` (writes the runnable kit around the bundle)

They are composed (not forked) from shared, dependency-free descriptors in
[`packages/shared/src/hosting.ts`](../packages/shared/src/hosting.ts): `vitrineAccessApps`,
`vitrineWorkerEnv`, `accessIncludeRules`, `parseList`, `originFromDomain`, `defaultAdmins`. That file
imports no Alchemy/Effect/Cloudflare packages, so an external org stack can import or vendor it at any
dependency version and still build identical Access policies, Worker env, and bypass paths.

### Writing a custom hoster

Add one file under `infra/src/hosters/` (or your own repo), register it in the `hosters` map in
`infra/alchemy.run.ts`, and wire its providers into the stack's `providers` layer:

```ts
// infra/src/hosters/fly.ts (sketch)
import * as Effect from "effect/Effect";
import { defineHoster } from "../hosting.ts";
import { vitrineWorkerEnv, originFromDomain, parseList } from "../../../packages/shared/src/hosting.ts";
import { bootstrapToken } from "../bootstrap.ts";

export const flyHoster = defineHoster({
  name: "fly",
  description: "Worker container + Postgres/Blob-compatible bindings on Fly.io.",
  env: ["VITRINE_DOMAIN", "VITRINE_ADMINS", "VITRINE_TRUST_IDENTITY_HEADER"],
  deploy: (input) => Effect.gen(function* () {
    const token = yield* bootstrapToken;            // minted once per stage, kept in Alchemy state
    const appOrigin = originFromDomain(process.env.VITRINE_DOMAIN);
    const env = vitrineWorkerEnv({
      appOrigin,
      admins: parseList(process.env.VITRINE_ADMINS),
      trustIdentityHeader: process.env.VITRINE_TRUST_IDENTITY_HEADER,
    });
    // yield* your compute/storage resources, passing env + BOOTSTRAP_TOKEN + DB/BLOBS bindings
    return { hoster: "fly", url: "https://vitrine.fly.dev", appOrigin };
  }),
});
```

```ts
// infra/alchemy.run.ts
export const hosters: Record<string, Hoster> = { local, cloudflare, portable, fly: flyHoster };
const allProviders = Layer.mergeAll(Cloudflare.providers(), vitrineProviders(), flyProviders());
```

Then `VITRINE_HOSTER=fly bun run --cwd infra deploy:portable`-style commands (or a new `--stage`/script)
pick it. Any new resource needs an Alchemy provider layer, as the custom local resources show in
`infra/src/{LaunchdService,TailscaleServe,WorkerBundle,SelfHostKit}.ts`.

## Identity federation

The server resolves a principal in this order (`packages/server/src/auth.ts`):

1. `Authorization: Bearer …` (always; an invalid bearer is `401`, `/mcp` is bearer-only): `vt_…` tokens,
   or `vta_…` tokens an agent got by a person's approval (see [API.md](API.md#agent-access))
2. `vitrine_token` cookie (browser login with a pasted token; `POST /login` mints a revocable `ses_…`)
3. `Tailscale-User-Login` when `TRUST_TAILSCALE_HEADERS=1`
4. the configured reverse-proxy identity header when `TRUST_IDENTITY_HEADER` is set
5. Cloudflare Access JWT (`Cf-Access-Jwt-Assertion` header, or `CF_Authorization` cookie on
   Access-bypassed paths) when `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` are set

Proxy identities (3–5) must look like `user@domain`; `admin` and principals without `@` stay reserved for
tokens. All proxy identities are **ambient** credentials: non-GET requests carrying them must come from
the app origin (`Origin` = `APP_ORIGIN`, or `Sec-Fetch-Site: same-origin`), so a cross-site page cannot
drive writes. Identity headers are honored only on `APP_ORIGIN`'s exact host, so a worker reached under
another name cannot be forged into trusting one.

Ways to plug in your org's login:

- **Cloudflare Access** (`cloudflare` hoster): set `VITRINE_ACCESS_EMAILS` or `VITRINE_ACCESS_DOMAINS`
  plus `VITRINE_ACCESS_TEAM_DOMAIN`. The hoster creates two Access self-hosted apps: an allow app on
  the paths where people sign in (`DEFAULT_ACCESS_PEOPLE`: the app, the viewer, `/connect`) and a bypass
  app on the paths open to everyone (`DEFAULT_ACCESS_BYPASS`: the API, `/mcp`, sandboxed content, and
  what an agent reads before it has access). `/` is in neither, because Access can't open only the root of
  a host it protects as a whole: the Worker shows it as the app to a signed-in browser and as
  instructions to anyone else. The Worker authorizes every request itself on all of these paths,
  including the browser's `CF_Authorization` JWT. If a wildcard Access app such as `*.example.com` also
  covers the host, it still asks for a login on `/`; agents can start at `/llms.txt` or `/api` instead.
  Set `VITRINE_ACCESS_BYPASS` to protect the whole host except your own list. Both policies are inline,
  so the deploy token only needs Access Apps and Policies Edit.
- **Authenticating proxy** (any hoster, including portable): put oauth2-proxy, Pomerium, Authelia, or
  your gateway in front, make it authenticate humans and inject an email header, and set
  `TRUST_IDENTITY_HEADER=X-Auth-Request-Email` (or `X-Forwarded-Email`, …). Keep the backend reachable
  only through that proxy; `/api/*` and `/mcp` can stay bearer-only if the proxy passes them through.
- **Tailscale**: `local` hoster binds loopback only behind `tailscale serve` and enables
  `TRUST_TAILSCALE_HEADERS=1`; the runner refuses to trust Tailscale headers on a non-loopback bind.
- **Your own verifier**: add a principal branch to `resolvePrincipal` (return `make(env, email, "…",
  true)` after validating the credential) and an `AuthVia` value in `packages/server/src/env.ts` +
  `openapi.ts`. That is the only server change a new federation protocol needs.

For a **managed instantiation in another org's stack** (e.g. the phux ops stack), you do not have to use
the vitrine Alchemy stack at all: import `vitrineAccessApps` / `vitrineWorkerEnv` from the shared file,
declare the org's own D1/R2 bindings, point a Worker at `vitrine/packages/server/src/index.ts`, and create
the two Access apps with the same names/destinations. Migrations run at runtime (`ensureMigrated`), so a
raw D1 binding is enough; the deploy token for that Worker needs only Workers Scripts Edit, zone Workers
Routes Edit (custom domain), and Access Apps/Policies Edit.

## Storage bindings

The Worker reads exactly two bindings: `DB` (Cloudflare `D1Database` API: `prepare().bind().first/all/run`,
`batch`, `exec`) and `BLOBS` (Cloudflare `R2Bucket` API: `get/put/delete/list`). On Cloudflare these are
D1 and R2. On Miniflare/workerd (`local` and `portable`) they are persisted local D1/R2 implementations
with the same interfaces. Any hoster must provide bindings with those APIs; the schema is created and
upgraded by the Worker on first request (`d1_migrations`), so no separate migration step is required.
`CONTENT_ORIGIN` / `VITRINE_CONTENT_DOMAIN` optionally splits artifact content onto another registrable
domain; otherwise content is served from the app origin under `CSP: sandbox`.

## Front end swap (including Rune / WASM)

The live server embeds the app portion of one static file tree and serves the shell at `/` and `/app/*`.
Set `VITRINE_WEB_DIST` to a prebuilt directory before running the server build (`bun run --cwd
packages/server gen`) to replace the default `packages/web/dist` front end wholesale — for example with a
Rune/WASM build. The contract is `packages/web/contract.ts`: `index.html` and `app/index.html` must exist
and be non-empty; `app/index.html` is the app shell, while `index.html`, `landing.*` and `demo/**` are
static-demo-only and excluded from the server bundle. Every other file is embedded and served as a static
asset on the app origin (binary files such as `.wasm`, `.png`, `.woff2` are base64-embedded by `gen.ts`
and served as bytes with the right content type). The shell CSP allows `'wasm-unsafe-eval'`. `bun run
--cwd packages/web verify [dir]` validates a tree. See [docs/FRONTEND.md](FRONTEND.md) for the full
contract and data flow.
