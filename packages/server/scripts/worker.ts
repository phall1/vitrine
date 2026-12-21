// Bun-native local runtime for the server Worker: bundle src/index.ts with Bun.build and host it
// under Miniflare (workerd) with persisted D1/R2. Used by `bun run dev` and the e2e harness instead
// of `wrangler dev`, whose request proxy does not work under Bun (oven-sh/bun#39247). Bindings and
// compatibility come from wrangler.jsonc, which Alchemy also reads; the Worker applies its own D1
// migrations, so this only hosts it.
import { builtinModules } from "node:module";
import { dirname, join } from "node:path";
import { convertV4MiniflareOptions, Log, LogLevel, Miniflare } from "miniflare";

export const root = join(import.meta.dir, "..");

interface WranglerConfig {
  compatibility_date: string;
  compatibility_flags?: string[];
  d1_databases?: { binding: string; database_name: string }[];
  r2_buckets?: { binding: string; bucket_name: string }[];
  vars?: Record<string, string>;
}

const config = Bun.JSONC.parse(await Bun.file(join(root, "wrangler.jsonc")).text()) as WranglerConfig;

const nodeBuiltins = builtinModules.flatMap((m) => [m, `node:${m}`]);

/** Bundles the Worker to `<outDir>/worker.mjs` and returns its path. */
export async function bundle(outDir: string): Promise<string> {
  const result = await Bun.build({
    entrypoints: [join(root, "src/index.ts")],
    outdir: outDir,
    naming: "worker.mjs",
    target: "browser",
    format: "esm",
    conditions: ["workerd", "worker", "browser"],
    external: [...nodeBuiltins, "cloudflare:*"],
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    sourcemap: "linked",
  });
  if (!result.success) throw new AggregateError(result.logs, "bundling the worker failed");
  return join(outDir, "worker.mjs");
}

export interface WorkerOptions {
  port: number;
  host?: string;
  /** Persisted state root (d1/, r2/, ... under it). */
  persist: string;
  /** Extra vars on top of wrangler.jsonc's. */
  vars?: Record<string, string | undefined>;
  logLevel?: LogLevel;
}

/** Miniflare 5's native options churn; use the documented v4 shape through its exported adapter, as infra/runtime/serve.ts does. */
export function miniflareOptions(scriptPath: string, opts: WorkerOptions) {
  const vars = Object.fromEntries(
    Object.entries({ ...config.vars, ...opts.vars }).filter((e): e is [string, string] => e[1] !== undefined),
  );
  return convertV4MiniflareOptions({
    host: opts.host ?? "127.0.0.1",
    port: opts.port,
    cf: false,
    log: new Log(opts.logLevel ?? LogLevel.WARN),
    name: "vitrine",
    modules: true,
    scriptPath,
    modulesRoot: dirname(scriptPath),
    compatibilityDate: config.compatibility_date,
    compatibilityFlags: config.compatibility_flags ?? [],
    d1Databases: Object.fromEntries((config.d1_databases ?? []).map((d) => [d.binding, d.database_name])),
    r2Buckets: Object.fromEntries((config.r2_buckets ?? []).map((r) => [r.binding, r.bucket_name])),
    resourcePersistencePath: opts.persist,
    bindings: vars,
  });
}

/** Bundles into `buildDir` and starts the Worker; resolves once it is listening. */
export async function startWorker(opts: WorkerOptions & { buildDir: string }) {
  const scriptPath = await bundle(opts.buildDir);
  const mf = new Miniflare(miniflareOptions(scriptPath, opts));
  const url = await mf.ready;
  return { mf, url, scriptPath };
}
