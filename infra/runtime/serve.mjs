#!/usr/bin/env node
// Runs the bundled vitrine Worker under Miniflare (workerd) with persisted local
// D1/R2 state. Shared by the `local` (launchd + tailscale serve) hoster and the
// portable self-host kit (bare process / container). The Worker applies its own
// D1 migrations (d1_migrations table), so this runner only hosts it. Config comes
// from the environment:
//
//   VITRINE_SCRIPT          bundled ESM worker (absolute, or relative to this file)
//   VITRINE_STATE_DIR       persisted state root (d1/, r2/, cache/ under it; relative to this file)
//   VITRINE_HOST/PORT       listen address (loopback by default)
//   VITRINE_COMPAT_DATE     workerd compatibility date
//   VITRINE_COMPAT_FLAGS    comma-separated compatibility flags
//   VITRINE_D1_BINDING      D1 binding name (default DB)
//   VITRINE_R2_BINDING      R2 binding name (default BLOBS)
//   WORKER_VAR_<NAME>       becomes env.<NAME> in the Worker
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { convertV4MiniflareOptions, Log, LogLevel, Miniflare } from "miniflare";

const here = dirname(fileURLToPath(import.meta.url));
const env = process.env;
const required = (k) => {
  const v = env[k];
  if (!v) throw new Error(`missing ${k}`);
  return v;
};
const resolveFromHere = (p) => (isAbsolute(p) ? p : resolve(here, p));

// Trust boundary: the Worker honors Tailscale-User-Login only for Host = APP_ORIGIN's host (what
// `tailscale serve` forwards) and rejects foreign Hosts (DNS rebinding), so browsers cannot forge an
// identity. Local processes can (any user on this Mac can connect to loopback and set both headers).
// The real fix, `tailscale serve unix:<0700 socket>` with this TCP port token-only, is not used because
// tailscaled only serves Unix sockets for root or a sudo-capable operator, which an unattended
// `alchemy deploy` is not. See SPEC.md "Local trust boundary".
const trustTailscale = ["1", "true", "yes"].includes(env.WORKER_VAR_TRUST_TAILSCALE_HEADERS ?? "");
const host = env.VITRINE_HOST ?? "127.0.0.1";
const loopback = host === "127.0.0.1" || host === "::1" || host === "localhost";
if (!loopback && trustTailscale) {
  // TRUST_TAILSCALE_HEADERS is only safe when nothing but tailscale serve can reach us.
  throw new Error(`refusing to bind ${host} while trusting Tailscale headers: the local target must listen on loopback only`);
}
const port = Number(required("VITRINE_PORT"));
const scriptPath = resolveFromHere(required("VITRINE_SCRIPT"));
const stateDir = resolveFromHere(required("VITRINE_STATE_DIR"));
const d1Binding = env.VITRINE_D1_BINDING ?? "DB";
const r2Binding = env.VITRINE_R2_BINDING ?? "BLOBS";

const bindings = Object.fromEntries(
  Object.entries(env)
    .filter(([k]) => k.startsWith("WORKER_VAR_"))
    .map(([k, v]) => [k.slice("WORKER_VAR_".length), v ?? ""]),
);

// Miniflare 5's native options are internal-ish and churn; the documented v4
// shape is converted with the exported adapter.
const mf = new Miniflare(
  convertV4MiniflareOptions({
    host,
    port,
    cf: false,
    log: new Log(LogLevel.INFO),
    name: "vitrine",
    modules: true,
    scriptPath,
    modulesRoot: dirname(scriptPath),
    compatibilityDate: required("VITRINE_COMPAT_DATE"),
    compatibilityFlags: (env.VITRINE_COMPAT_FLAGS ?? "").split(",").filter(Boolean),
    d1Databases: { [d1Binding]: "vitrine" },
    r2Buckets: { [r2Binding]: "vitrine" },
    // Miniflare 5 persists every resource under <root>/<plugin> (d1/, r2/, ...);
    // the v4 per-plugin *Persist options are silently ignored, so use this.
    resourcePersistencePath: stateDir,
    bindings,
  }),
);

// Miniflare tears workerd down itself on SIGTERM/SIGINT (launchctl bootout).
const url = await mf.ready;

console.log(`[vitrine] serving ${url.href} (state ${stateDir}, pid ${process.pid})`);
