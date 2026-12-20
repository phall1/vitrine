/**
 * TailscaleServe — one `tailscale serve` HTTPS listener on a dedicated port,
 * proxying `/` to a local HTTP target. Tailnet-only: this resource never calls
 * `tailscale funnel`, and refuses to proceed if funnel is enabled on its port.
 *
 * Only the configured HTTPS port is touched. If that port is already served
 * with a different target (not created by this resource), the deploy fails
 * instead of clobbering it. Delete turns the port off only if it still points
 * at our target, leaving every other serve entry alone.
 */
import { existsSync } from "node:fs";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { CommandError, runOk } from "./exec.ts";

export interface TailscaleServeProps {
  /** Tailnet HTTPS port to listen on (dedicated to this service). */
  httpsPort: number;
  /** Local target, e.g. `http://127.0.0.1:8790`. */
  target: string;
}

export interface TailscaleServeAttributes {
  httpsPort: number;
  target: string;
  /** MagicDNS name of this node, e.g. `host.tailnet.ts.net`. */
  dnsName: string;
  url: string;
}

export type TailscaleServe = Resource<
  "Vitrine.TailscaleServe",
  TailscaleServeProps,
  TailscaleServeAttributes
>;

export const TailscaleServe = Resource<TailscaleServe>("Vitrine.TailscaleServe");

/** Absolute path, so a shell function or alias named `tailscale` is never involved. */
export const tailscaleBin = () =>
  [
    process.env.TAILSCALE_BIN,
    "/opt/homebrew/bin/tailscale",
    "/usr/local/bin/tailscale",
    "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
  ].find((p): p is string => !!p && existsSync(p)) ?? "tailscale";

interface ServeConfig {
  TCP?: Record<string, { HTTPS?: boolean; HTTP?: boolean; TCPForward?: string }>;
  Web?: Record<string, { Handlers?: Record<string, { Proxy?: string; Path?: string; Text?: string }> }>;
  AllowFunnel?: Record<string, boolean>;
}

const tailscale = (args: string[]) => runOk(tailscaleBin(), args);

export const dnsName = () =>
  tailscale(["status", "--self", "--json"]).pipe(
    Effect.map((r) => String(JSON.parse(r.stdout).Self.DNSName).replace(/\.$/, "")),
  );

const serveStatus = () =>
  tailscale(["serve", "status", "--json"]).pipe(
    Effect.map((r) => (r.stdout.trim() ? (JSON.parse(r.stdout) as ServeConfig) : ({} as ServeConfig))),
  );

/** What our port currently serves: undefined if unused. */
const observe = (cfg: ServeConfig, host: string, port: number) => {
  const tcp = cfg.TCP?.[String(port)];
  if (!tcp) return undefined;
  const handlers = cfg.Web?.[`${host}:${port}`]?.Handlers ?? {};
  return {
    https: tcp.HTTPS === true,
    rootProxy: handlers["/"]?.Proxy,
    otherPaths: Object.keys(handlers).filter((p) => p !== "/"),
    funnel: cfg.AllowFunnel?.[`${host}:${port}`] === true,
  };
};

const sameTarget = (a: string | undefined, b: string) =>
  !!a && a.replace(/\/$/, "") === b.replace(/\/$/, "");

export const TailscaleServeProvider = () =>
  Provider.succeed(TailscaleServe, {
    read: ({ olds, output }) =>
      Effect.gen(function* () {
        const host = yield* dnsName();
        const port = output?.httpsPort ?? olds.httpsPort;
        const live = observe(yield* serveStatus(), host, port);
        if (!live || !sameTarget(live.rootProxy, olds.target)) return undefined;
        return { httpsPort: port, target: olds.target, dnsName: host, url: `https://${host}:${port}` };
      }),

    reconcile: ({ news, output, session }) =>
      Effect.gen(function* () {
        const host = yield* dnsName();

        // Port moved: release the old one if it is still ours.
        if (output && output.httpsPort !== news.httpsPort) {
          const old = observe(yield* serveStatus(), host, output.httpsPort);
          if (old && sameTarget(old.rootProxy, output.target)) {
            yield* tailscale(["serve", `--https=${output.httpsPort}`, "off"]);
          }
        }

        const live = observe(yield* serveStatus(), host, news.httpsPort);
        if (live?.funnel) {
          return yield* Effect.fail(
            new CommandError({ message: `funnel is enabled on :${news.httpsPort}; refusing to manage a public listener` }),
          );
        }
        const ours = output !== undefined && sameTarget(live?.rootProxy, output.target);
        if (live && !ours && !sameTarget(live.rootProxy, news.target)) {
          return yield* Effect.fail(
            new CommandError({
              message:
                `tailscale serve :${news.httpsPort} is already in use (/ -> ${live.rootProxy ?? "?"}` +
                `${live.otherPaths.length ? `, also ${live.otherPaths.join(", ")}` : ""}); ` +
                `pick another VITRINE_TAILNET_PORT instead of clobbering it`,
            }),
          );
        }
        if (!live || !live.https || !sameTarget(live.rootProxy, news.target)) {
          yield* session.note(`tailscale serve --https=${news.httpsPort} ${news.target}`);
          yield* tailscale(["serve", "--bg", "--yes", `--https=${news.httpsPort}`, news.target]);
        }
        const after = observe(yield* serveStatus(), host, news.httpsPort);
        if (!after || !sameTarget(after.rootProxy, news.target) || after.funnel) {
          return yield* Effect.fail(
            new CommandError({ message: `tailscale serve :${news.httpsPort} did not converge: ${JSON.stringify(after)}` }),
          );
        }
        return {
          httpsPort: news.httpsPort,
          target: news.target,
          dnsName: host,
          url: `https://${host}:${news.httpsPort}`,
        };
      }),

    delete: ({ output }) =>
      Effect.gen(function* () {
        const live = observe(yield* serveStatus(), output.dnsName, output.httpsPort);
        if (live && sameTarget(live.rootProxy, output.target) && live.otherPaths.length === 0) {
          yield* tailscale(["serve", `--https=${output.httpsPort}`, "off"]);
        }
      }),
  });
