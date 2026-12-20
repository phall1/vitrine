/**
 * WorkerBundle — bundles a Worker entry into a single ESM file (rolldown, the
 * same bundler Alchemy uses for Cloudflare Workers), so a long-running local
 * service runs a frozen build rather than whatever is in the working tree.
 *
 * `sourceHash` is computed at plan time from the source tree; when it changes
 * the plan shows an update and reconcile rebuilds.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { builtinModules } from "node:module";
import { join, relative } from "node:path";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { CommandError } from "./exec.ts";

export interface WorkerBundleProps {
  /** Absolute path to the Worker entry module. */
  entry: string;
  /** Absolute output directory (replaced on every build). */
  outDir: string;
  /** Hash of the inputs; changes trigger a rebuild. */
  sourceHash: string;
}

export interface WorkerBundleAttributes {
  scriptPath: string;
  /** sha256 of the built output. */
  hash: string;
}

export type WorkerBundle = Resource<"Vitrine.WorkerBundle", WorkerBundleProps, WorkerBundleAttributes>;
export const WorkerBundle = Resource<WorkerBundle>("Vitrine.WorkerBundle");

const SKIP = new Set(["node_modules", ".wrangler", ".alchemy", "dist", ".mf", ".git"]);

const walk = (dir: string, out: string[] = []): string[] => {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir).sort()) {
    if (SKIP.has(name)) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
};

/** Deterministic hash of every file under `roots` (skipping build/vendor dirs). */
export const hashTree = (...roots: string[]) => {
  const h = createHash("sha256");
  for (const root of roots) {
    for (const file of walk(root)) {
      h.update(relative(root, file)).update("\0").update(readFileSync(file)).update("\0");
    }
  }
  return h.digest("hex");
};

const nodeBuiltins = new Set(builtinModules.flatMap((m) => [m, `node:${m}`]));

const build = (props: WorkerBundleProps) =>
  Effect.tryPromise({
    try: async () => {
      const { build } = await import("rolldown");
      rmSync(props.outDir, { recursive: true, force: true });
      mkdirSync(props.outDir, { recursive: true });
      await build({
        input: props.entry,
        platform: "browser",
        resolve: { conditionNames: ["workerd", "worker", "browser", "import", "module", "default"] },
        external: (id) => nodeBuiltins.has(id) || id.startsWith("node:") || id.startsWith("cloudflare:"),
        transform: { define: { "process.env.NODE_ENV": JSON.stringify("production") } },
        logLevel: "warn",
        output: {
          file: join(props.outDir, "worker.mjs"),
          format: "esm",
          codeSplitting: false,
          sourcemap: true,
        },
      });
      const scriptPath = join(props.outDir, "worker.mjs");
      const hash = hashTree(props.outDir);
      return { scriptPath, hash };
    },
    catch: (e) => new CommandError({ message: `bundling ${props.entry} failed: ${e instanceof Error ? e.message : e}` }),
  });

export const WorkerBundleProvider = () =>
  Provider.succeed(WorkerBundle, {
    read: ({ output }) =>
      Effect.sync(() => (output && existsSync(output.scriptPath) ? output : undefined)),
    reconcile: ({ news }) => build(news),
    delete: ({ output }) =>
      Effect.sync(() => {
        const dir = join(output.scriptPath, "..");
        rmSync(dir, { recursive: true, force: true });
      }),
  });
