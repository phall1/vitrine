// portable hoster: builds a self-contained deployment kit (bundled Worker,
// Miniflare runner, persisted local D1/R2, env file with bootstrap token,
// Dockerfile) into dist-vitrine/. Run it on any machine/container; no hosted
// service required. Optional login federation uses TRUST_IDENTITY_HEADER.
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import * as Output from "alchemy/Output";
import * as Effect from "effect/Effect";
import { originFromDomain, parseList, vitrineWorkerEnv } from "../../../packages/shared/src/hosting.ts";
import { bootstrapToken } from "../bootstrap.ts";
import { defineHoster, type HostInput } from "../hosting.ts";
import { SelfHostKit } from "../SelfHostKit.ts";
import { WorkerBundle } from "../WorkerBundle.ts";

export const PORTABLE_ENV = [
  "VITRINE_BUNDLE_DIR",
  "VITRINE_PORT",
  "VITRINE_HOST",
  "VITRINE_DOMAIN",
  "VITRINE_APP_ORIGIN",
  "VITRINE_ADMINS",
  "VITRINE_TRUST_IDENTITY_HEADER",
] as const;

const miniflareVersion = (): string => {
  try {
    const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as {
      dependencies?: Record<string, string>;
    };
    return pkg.dependencies?.miniflare ?? "^5.20261216.0";
  } catch {
    return "^5.20261216.0";
  }
};

export const portableHoster = defineHoster({
  name: "portable",
  description: "Build a self-contained deploy kit (Worker + Miniflare + state + Dockerfile) runnable anywhere.",
  env: PORTABLE_ENV,
  deploy: (input: HostInput) =>
    Effect.gen(function* () {
      const port = Number(process.env.VITRINE_PORT ?? 8790);
      const host = process.env.VITRINE_HOST?.trim() || "127.0.0.1";
      const bundleDir = resolve(process.env.VITRINE_BUNDLE_DIR?.trim() || join(input.infraDir, "../dist-vitrine"));
      const appOrigin =
        originFromDomain(process.env.VITRINE_APP_ORIGIN) ??
        originFromDomain(process.env.VITRINE_DOMAIN) ??
        `http://localhost:${port}`;
      const admins = parseList(process.env.VITRINE_ADMINS);
      const trustIdentityHeader = process.env.VITRINE_TRUST_IDENTITY_HEADER?.trim() || undefined;

      // The token is a secret Output; SelfHostKit receives it through evaluated props
      // and writes it only into the 0600 env file.
      const token = yield* bootstrapToken;
      const workerVars = vitrineWorkerEnv({
        appOrigin,
        admins,
        trustIdentityHeader,
        trustTailscaleHeaders: false,
      });

      const worker = yield* WorkerBundle("ServerBundle", {
        entry: input.serverEntry,
        outDir: join(bundleDir, "worker"),
        // Rebuild the bundle on every portable deploy: the source tree is small and
        // stale embedded assets are worse than a few seconds of bundling.
        sourceHash: `${input.compatibility.date}:${Date.now()}`,
      });

      const kit = yield* SelfHostKit("Kit", {
        dir: bundleDir,
        runnerSource: join(input.infraDir, "runtime/serve.mjs"),
        miniflareVersion: miniflareVersion(),
        compatibility: { date: input.compatibility.date, flags: input.compatibility.flags },
        port,
        host,
        appOrigin,
        bootstrapToken: token,
        workerVars,
      });

      // Resource attributes are Outputs resolved at deploy time; compose derived strings
      // with Output.interpolate instead of coercing them here.
      return {
        hoster: "portable",
        url: kit.dir,
        appOrigin,
        bundle: kit.dir,
        worker: worker.scriptPath,
        envFile: kit.envFile,
        readme: kit.readme,
        dockerfile: kit.dockerfile,
        run: Output.interpolate`cd ${kit.dir} && npm install && node --env-file=vitrine.env serve.mjs`,
        tokenHint: Output.interpolate`bun run --cwd infra token:portable   # or read WORKER_VAR_BOOTSTRAP_TOKEN from ${kit.envFile}`,
        note: "dist-vitrine/ contains a bootstrap secret (vitrine.env, 0600): never commit it; back up its ./state directory.",
      };
    }),
});
