/**
 * vitrine infrastructure: one stack, composable hosters.
 *
 *   --stage local       this Mac: launchd + tailscale serve (Miniflare/workerd)
 *   --stage cloudflare  Cloudflare: Worker + D1 + R2 + custom domain + Access
 *   --stage portable    self-contained deploy kit in dist-vitrine/ (runs anywhere)
 *   VITRINE_HOSTER=<name>  pick a hoster independently of the stage name
 *
 * Hosters implement the small contract in src/hosting.ts (an Effect returning
 * a flat deployment record). To add one — another cloud, Kubernetes, a
 * NAS, systemd — export a Hoster from src/hosters/ and register it in the
 * `hosters` map below; the server, front end and storage contract stay the same.
 *
 * Cloudflare hoster config (env):
 *   VITRINE_DOMAIN              app hostname (APP_ORIGIN), bare host like vitrine.example.com
 *   VITRINE_CONTENT_DOMAIN      optional isolated content hostname (CONTENT_ORIGIN)
 *   VITRINE_ACCESS_EMAILS       optional comma-separated emails allowed by Cloudflare Access
 *   VITRINE_ACCESS_DOMAINS      optional comma-separated email domains allowed by Access
 *   VITRINE_ACCESS_TEAM_DOMAIN  Zero Trust team domain (e.g. acme.cloudflareaccess.com)
 *   VITRINE_ACCESS_BYPASS       your own list of paths open without a login (default: see docs/HOSTING.md)
 *   VITRINE_ADMINS              admin principals (default: VITRINE_ACCESS_EMAILS)
 *   VITRINE_TRUST_IDENTITY_HEADER  reverse-proxy identity header to trust (any hoster)
 *
 * Local hoster config: VITRINE_LOCAL_PORT, VITRINE_TAILNET_PORT, VITRINE_TAILNET_HOST,
 *   VITRINE_DATA_DIR, VITRINE_NODE.
 * Portable hoster config: VITRINE_BUNDLE_DIR, VITRINE_PORT, VITRINE_HOST,
 *   VITRINE_DOMAIN / VITRINE_APP_ORIGIN, VITRINE_ADMINS, VITRINE_TRUST_IDENTITY_HEADER.
 */
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import * as Provider from "alchemy/Provider";
import { Stack } from "alchemy/Stack";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { hosterNameFor, resolveHoster, type Hoster } from "./src/hosting.ts";
import { cloudflareHoster } from "./src/hosters/cloudflare.ts";
import { localHoster } from "./src/hosters/local.ts";
import { portableHoster } from "./src/hosters/portable.ts";
import { LaunchdService, LaunchdServiceProvider } from "./src/LaunchdService.ts";
import { SelfHostKit, SelfHostKitProvider } from "./src/SelfHostKit.ts";
import { TailscaleServe, TailscaleServeProvider } from "./src/TailscaleServe.ts";
import { WorkerBundle, WorkerBundleProvider, hashTree } from "./src/WorkerBundle.ts";

const INFRA_DIR = import.meta.dirname;
const SERVER_DIR = resolve(INFRA_DIR, "../packages/server");
const SERVER_ENTRY = process.env.VITRINE_SERVER_ENTRY ?? join(SERVER_DIR, "src/index.ts");
const MIGRATIONS_DIR = join(SERVER_DIR, "migrations");

/** Built-in hosters. Add your own here: `{ ...hosters, fly: flyHoster }`. */
export const hosters: Record<string, Hoster> = {
  local: localHoster,
  cloudflare: cloudflareHoster,
  portable: portableHoster,
};

/** compatibility date/flags: the server's wrangler config wins when present. */
const compatibility = (() => {
  const fallback = { date: "2025-09-15", flags: ["nodejs_compat"] };
  for (const name of ["wrangler.jsonc", "wrangler.json"]) {
    const p = join(SERVER_DIR, name);
    if (!existsSync(p)) continue;
    const text = readFileSync(p, "utf8")
      .replace(/("(?:[^"\\]|\\.)*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (_m, s) => s ?? "")
      .replace(/,(\s*[}\]])/g, "$1");
    const cfg = JSON.parse(text);
    return {
      date: cfg.compatibility_date ?? fallback.date,
      flags: cfg.compatibility_flags ?? fallback.flags,
    };
  }
  return fallback;
})();

class VitrineProviders extends Provider.ProviderCollection<VitrineProviders>()("Vitrine") {}

const vitrineProviders = () =>
  Layer.effect(
    VitrineProviders,
    Provider.collection([LaunchdService, TailscaleServe, WorkerBundle, SelfHostKit]),
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        LaunchdServiceProvider(),
        TailscaleServeProvider(),
        WorkerBundleProvider(),
        SelfHostKitProvider(),
      ),
    ),
  );

export default Alchemy.Stack(
  "vitrine",
  {
    providers: Layer.mergeAll(Cloudflare.providers(), vitrineProviders()),
    state: Alchemy.localState(),
  },
  Effect.gen(function* () {
    const { stage } = yield* Stack;
    const requested = hosterNameFor(stage);
    let hoster: Hoster;
    try {
      hoster = resolveHoster(requested, hosters);
    } catch (e) {
      return yield* Effect.die(e);
    }
    return yield* hoster.deploy({
      stage,
      serverEntry: SERVER_ENTRY,
      migrationsDir: MIGRATIONS_DIR,
      compatibility,
      infraDir: INFRA_DIR,
    });
  }),
);

export { hashTree };
