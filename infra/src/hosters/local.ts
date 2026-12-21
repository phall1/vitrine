// local hoster: the same Worker under Miniflare/workerd on this Mac, kept alive
// by launchd and exposed tailnet-only through `tailscale serve`. State persists
// in ~/.local/share/vitrine. Tailscale identity is trusted because the runner
// binds loopback only.
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import * as Output from "alchemy/Output";
import * as Effect from "effect/Effect";
import { bootstrapToken } from "../bootstrap.ts";
import { defineHoster, type HostInput } from "../hosting.ts";
import { LaunchdService } from "../LaunchdService.ts";
import { TailscaleServe, dnsName } from "../TailscaleServe.ts";
import { WorkerBundle, hashTree } from "../WorkerBundle.ts";

const LABEL = "dev.vitrine.server";

/** State and logs hold the D1/R2 data, signing key and request logs: owner-only. */
const privateDir = (dir: string) => {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  return dir;
};

const nodeBinary = (): string => {
  if (process.env.VITRINE_NODE) return process.env.VITRINE_NODE;
  const viaMise = spawnSync("mise", ["which", "node"], { encoding: "utf8" });
  if (viaMise.status === 0 && viaMise.stdout.trim()) return viaMise.stdout.trim();
  const viaWhich = spawnSync("/usr/bin/which", ["node"], { encoding: "utf8" });
  if (viaWhich.status === 0 && viaWhich.stdout.trim()) return realpathSync(viaWhich.stdout.trim());
  throw new Error("node not found; set VITRINE_NODE to an absolute node binary");
};

export const localHoster = defineHoster({
  name: "local",
  description: "Run the Worker on this Mac under launchd (Miniflare state), tailnet-only via tailscale serve.",
  env: ["VITRINE_LOCAL_PORT", "VITRINE_TAILNET_PORT", "VITRINE_TAILNET_HOST", "VITRINE_DATA_DIR", "VITRINE_NODE"],
  deploy: (input: HostInput) =>
    Effect.gen(function* () {
      const port = Number(process.env.VITRINE_LOCAL_PORT ?? 8790);
      const httpsPort = Number(process.env.VITRINE_TAILNET_PORT ?? 8446);
      const dataDir = process.env.VITRINE_DATA_DIR ?? join(homedir(), ".local/share/vitrine");
      const logDir = join(homedir(), "Library/Logs/vitrine");
      privateDir(dataDir);
      privateDir(logDir);
      const host = process.env.VITRINE_TAILNET_HOST ?? (yield* Effect.orDie(dnsName()));
      const appOrigin = `https://${host}:${httpsPort}`;
      const runtimeDir = join(input.infraDir, "runtime");
      const serverDir = resolve(dirname(input.serverEntry), "..");

      const token = yield* bootstrapToken;

      const bundle = yield* WorkerBundle("ServerBundle", {
        entry: input.serverEntry,
        outDir: join(dataDir, "app"),
        sourceHash: hashTree(dirname(input.serverEntry), serverDir),
      });

      const service = yield* LaunchdService("Server", {
        label: LABEL,
        programArguments: [nodeBinary(), join(runtimeDir, "serve.mjs")],
        workingDirectory: input.infraDir,
        environment: {
          PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
          VITRINE_SCRIPT: bundle.scriptPath,
          VITRINE_BUNDLE_HASH: bundle.hash,
          // the runner runs from the repo, so its changes must restart the job too
          VITRINE_RUNNER_HASH: hashTree(runtimeDir),
          VITRINE_STATE_DIR: join(dataDir, "state"),
          VITRINE_HOST: "127.0.0.1",
          VITRINE_PORT: String(port),
          VITRINE_COMPAT_DATE: input.compatibility.date,
          VITRINE_COMPAT_FLAGS: input.compatibility.flags.join(","),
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
        hoster: "local",
        url: serve.url,
        localUrl: `http://127.0.0.1:${port}`,
        launchdLabel: service.label,
        plist: service.plistPath,
        logs: logDir,
        bootstrapToken: `bun run --cwd infra token:local   # or: plutil -extract EnvironmentVariables.WORKER_VAR_BOOTSTRAP_TOKEN raw ${join(homedir(), "Library/LaunchAgents", `${LABEL}.plist`)}`,
      };
    }),
});
