/**
 * vitrine infrastructure. One program, two stages:
 *
 *   --stage local       the Worker on this Mac: bundled, run by Miniflare/workerd
 *                       under launchd (dev.vitrine.server), state in
 *                       ~/.local/share/vitrine, exposed tailnet-only via
 *                       `tailscale serve` on a dedicated HTTPS port.
 *   --stage cloudflare  Worker + D1 + R2 (+ custom domains) on Cloudflare.
 *
 * Config (env):
 *   VITRINE_LOCAL_PORT      loopback port for the local Worker      (default 8790)
 *   VITRINE_TAILNET_PORT    tailnet HTTPS port for tailscale serve  (default 8446)
 *   VITRINE_TAILNET_HOST    MagicDNS name override (default: `tailscale status`)
 *   VITRINE_DATA_DIR        local state root      (default ~/.local/share/vitrine)
 *   VITRINE_NODE            node binary for the launchd job (default: `mise which node`)
 *   VITRINE_SERVER_ENTRY    Worker entry override (default ../packages/server/src/index.ts)
 *   VITRINE_DOMAIN          cloudflare: app hostname (APP_ORIGIN)
 *   VITRINE_CONTENT_DOMAIN  cloudflare: optional isolated content hostname (CONTENT_ORIGIN)
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import * as Output from "alchemy/Output";
import * as Provider from "alchemy/Provider";
import { Random } from "alchemy/Random";
import { Stack } from "alchemy/Stack";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { LaunchdService, LaunchdServiceProvider } from "./src/LaunchdService.ts";
import { TailscaleServe, TailscaleServeProvider, dnsName } from "./src/TailscaleServe.ts";
import { WorkerBundle, WorkerBundleProvider, hashTree } from "./src/WorkerBundle.ts";

const INFRA_DIR = import.meta.dirname;
const SERVER_DIR = resolve(INFRA_DIR, "../packages/server");
const SERVER_ENTRY = process.env.VITRINE_SERVER_ENTRY ?? join(SERVER_DIR, "src/index.ts");
const MIGRATIONS_DIR = join(SERVER_DIR, "migrations");
const LABEL = "dev.vitrine.server";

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
    Provider.collection([LaunchdService, TailscaleServe, WorkerBundle]),
  ).pipe(
    Layer.provide(
      Layer.mergeAll(LaunchdServiceProvider(), TailscaleServeProvider(), WorkerBundleProvider()),
    ),
  );

const nodeBinary = () => {
  if (process.env.VITRINE_NODE) return process.env.VITRINE_NODE;
  const viaMise = spawnSync("mise", ["which", "node"], { encoding: "utf8" });
  if (viaMise.status === 0 && viaMise.stdout.trim()) return viaMise.stdout.trim();
  const viaWhich = spawnSync("/usr/bin/which", ["node"], { encoding: "utf8" });
  if (viaWhich.status === 0 && viaWhich.stdout.trim()) return realpathSync(viaWhich.stdout.trim());
  throw new Error("node not found; set VITRINE_NODE to an absolute node binary");
};

/** State and logs hold the D1/R2 data, signing key and request logs: owner-only (also tightens existing dirs). */
const privateDir = (dir: string) => {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  return dir;
};

/** Admin bearer token, minted once and kept in alchemy state (vt_ like API tokens). */
const bootstrapToken = Random("BootstrapToken", { bytes: 32 }).pipe(
  Effect.map((r) => r.text.pipe(Output.map((t) => Redacted.make(`vt_${Redacted.value(t)}`)))),
);

const local = Effect.gen(function* () {
  const port = Number(process.env.VITRINE_LOCAL_PORT ?? 8790);
  const httpsPort = Number(process.env.VITRINE_TAILNET_PORT ?? 8446);
  const dataDir = process.env.VITRINE_DATA_DIR ?? join(homedir(), ".local/share/vitrine");
  const logDir = join(homedir(), "Library/Logs/vitrine");
  privateDir(dataDir);
  privateDir(logDir);
  const host = process.env.VITRINE_TAILNET_HOST ?? (yield* Effect.orDie(dnsName()));
  const appOrigin = `https://${host}:${httpsPort}`;

  const token = yield* bootstrapToken;

  const bundle = yield* WorkerBundle("ServerBundle", {
    entry: SERVER_ENTRY,
    outDir: join(dataDir, "app"),
    sourceHash: hashTree(dirname(SERVER_ENTRY), SERVER_DIR),
  });

  const service = yield* LaunchdService("Server", {
    label: LABEL,
    programArguments: [nodeBinary(), join(INFRA_DIR, "local/serve.mjs")],
    workingDirectory: INFRA_DIR,
    environment: {
      PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
      VITRINE_SCRIPT: bundle.scriptPath,
      VITRINE_BUNDLE_HASH: bundle.hash,
      // the runner runs from the repo, so its changes must restart the job too
      VITRINE_RUNNER_HASH: hashTree(join(INFRA_DIR, "local")),
      VITRINE_STATE_DIR: join(dataDir, "state"),
      VITRINE_HOST: "127.0.0.1",
      VITRINE_PORT: String(port),
      VITRINE_COMPAT_DATE: compatibility.date,
      VITRINE_COMPAT_FLAGS: compatibility.flags.join(","),
      WORKER_VAR_APP_ORIGIN: appOrigin,
      WORKER_VAR_TRUST_TAILSCALE_HEADERS: "1",
      WORKER_VAR_BOOTSTRAP_TOKEN: token,
    },
    stdoutPath: join(logDir, "server.log"),
    stderrPath: join(logDir, "server.err.log"),
    keepAlive: true,
    runAtLoad: true,
    port,
    healthCheckUrl: `http://127.0.0.1:${port}/`,
  });

  const serve = yield* TailscaleServe("Tailnet", {
    httpsPort,
    // depend on the service so the proxy is only pointed at a live listener
    target: service.label.pipe(Output.map(() => `http://127.0.0.1:${port}`)),
  });

  return {
    url: serve.url,
    localUrl: `http://127.0.0.1:${port}`,
    launchdLabel: service.label,
    plist: service.plistPath,
    logs: logDir,
    bootstrapToken: `bun run --cwd infra token:local   # or: plutil -extract EnvironmentVariables.WORKER_VAR_BOOTSTRAP_TOKEN raw ${join(homedir(), "Library/LaunchAgents", `${LABEL}.plist`)}`,
  };
});

const cloudflare = Effect.gen(function* () {
  const appDomain = process.env.VITRINE_DOMAIN;
  const contentDomain = process.env.VITRINE_CONTENT_DOMAIN;

  const db = yield* Cloudflare.D1.Database("DB", {
    migrations: existsSync(MIGRATIONS_DIR) ? { dir: MIGRATIONS_DIR } : undefined,
  });
  const blobs = yield* Cloudflare.R2.Bucket("Blobs");
  const token = yield* bootstrapToken;

  const worker = yield* Cloudflare.Worker("Server", {
    main: SERVER_ENTRY,
    compatibility,
    env: {
      DB: db,
      BLOBS: blobs,
      TRUST_TAILSCALE_HEADERS: "0",
      BOOTSTRAP_TOKEN: token,
      ...(appDomain ? { APP_ORIGIN: `https://${appDomain}` } : {}),
      ...(contentDomain ? { CONTENT_ORIGIN: `https://${contentDomain}` } : {}),
    },
    ...(appDomain
      ? { domain: { name: appDomain, ...(contentDomain ? { aliases: [contentDomain] } : {}) } }
      : {}),
  });

  return {
    url: worker.url,
    appOrigin: appDomain ? `https://${appDomain}` : "(workers.dev; set VITRINE_DOMAIN)",
    contentOrigin: contentDomain ? `https://${contentDomain}` : "(none; sandboxed same-origin)",
    database: db.databaseName,
    bucket: blobs.bucketName,
  };
});

export default Alchemy.Stack(
  "vitrine",
  {
    providers: Layer.mergeAll(Cloudflare.providers(), vitrineProviders()),
    state: Alchemy.localState(),
  },
  Effect.gen(function* () {
    const { stage } = yield* Stack;
    if (stage === "local") return yield* local;
    if (stage === "cloudflare") return yield* cloudflare;
    return yield* Effect.die(new Error(`unknown stage "${stage}": use --stage local or --stage cloudflare`));
  }),
);

