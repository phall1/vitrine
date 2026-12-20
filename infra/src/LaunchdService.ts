/**
 * LaunchdService — a per-user launchd agent (~/Library/LaunchAgents/<label>.plist)
 * managed with `launchctl bootstrap/bootout gui/$UID`.
 *
 * Reconcile is idempotent: the plist is rendered from props and the job is only
 * restarted when the rendered plist differs from what is on disk or the job is
 * not loaded. Changing any prop (including an environment value such as a
 * bundle hash) therefore restarts the service. Delete boots the job out and
 * removes the plist; logs and any state the program writes are left alone.
 */
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { CommandError, run, runOk } from "./exec.ts";

export interface LaunchdServiceProps {
  /** launchd label, also the plist file name. e.g. `dev.vitrine.server` */
  label: string;
  /** argv; the first entry must be an absolute path. */
  programArguments: string[];
  /** Environment for the job. Redacted values are written in clear to the 0600 plist. */
  environment?: Record<string, string | Redacted.Redacted<string>>;
  workingDirectory?: string;
  stdoutPath?: string;
  stderrPath?: string;
  /** @default true */
  keepAlive?: boolean;
  /** @default true */
  runAtLoad?: boolean;
  /**
   * TCP port the job listens on. Before (re)starting, the port must be free;
   * a port held by another process fails the deploy (the owner is reported,
   * never signalled).
   */
  port?: number;
  /** URL polled after (re)start until it answers with any HTTP status. */
  healthCheckUrl?: string;
}

export interface LaunchdServiceAttributes {
  label: string;
  plistPath: string;
  serviceTarget: string;
  pid: number | undefined;
}

export type LaunchdService = Resource<
  "Vitrine.LaunchdService",
  LaunchdServiceProps,
  LaunchdServiceAttributes
>;

export const LaunchdService = Resource<LaunchdService>("Vitrine.LaunchdService");

const LAUNCHCTL = "/bin/launchctl";
const LSOF = "/usr/sbin/lsof";

const domain = () => `gui/${userInfo().uid}`;
const plistPathFor = (label: string) => join(homedir(), "Library", "LaunchAgents", `${label}.plist`);

const xmlEscape = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const plistString = (s: string) => `<string>${xmlEscape(s)}</string>`;

export const renderPlist = (p: LaunchdServiceProps): string => {
  const lines: string[] = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">`,
    `<plist version="1.0">`,
    `<dict>`,
    `  <key>Label</key>`,
    `  ${plistString(p.label)}`,
    `  <key>ProgramArguments</key>`,
    `  <array>`,
    ...p.programArguments.map((a) => `    ${plistString(a)}`),
    `  </array>`,
  ];
  const env = Object.entries(p.environment ?? {}).sort(([a], [b]) => a.localeCompare(b));
  if (env.length > 0) {
    lines.push(`  <key>EnvironmentVariables</key>`, `  <dict>`);
    for (const [k, v] of env) {
      const value = Redacted.isRedacted(v) ? Redacted.value(v) : v;
      lines.push(`    <key>${xmlEscape(k)}</key>`, `    ${plistString(value)}`);
    }
    lines.push(`  </dict>`);
  }
  if (p.workingDirectory) {
    lines.push(`  <key>WorkingDirectory</key>`, `  ${plistString(p.workingDirectory)}`);
  }
  if (p.stdoutPath) lines.push(`  <key>StandardOutPath</key>`, `  ${plistString(p.stdoutPath)}`);
  if (p.stderrPath) lines.push(`  <key>StandardErrorPath</key>`, `  ${plistString(p.stderrPath)}`);
  lines.push(
    `  <key>KeepAlive</key>`,
    `  <${p.keepAlive ?? true}/>`,
    `  <key>RunAtLoad</key>`,
    `  <${p.runAtLoad ?? true}/>`,
    // "Standard": Background jobs get throttled CPU/IO, which stalls workerd startup.
    `  <key>ProcessType</key>`,
    `  <string>Standard</string>`,
    `  <key>ThrottleInterval</key>`,
    `  <integer>5</integer>`,
    `</dict>`,
    `</plist>`,
    ``,
  );
  return lines.join("\n");
};

/** `launchctl print` output when the job is loaded, else undefined. */
const printJob = (target: string) =>
  run(LAUNCHCTL, ["print", target]).pipe(
    Effect.map((r) => (r.code === 0 ? r.stdout : undefined)),
  );

const pidOf = (printed: string | undefined) => {
  const m = printed?.match(/^\s*pid = (\d+)/m);
  return m ? Number(m[1]) : undefined;
};

const waitUntil = <E, R>(
  check: Effect.Effect<boolean, E, R>,
  timeoutMs: number,
  intervalMs = 250,
): Effect.Effect<boolean, E, R> =>
  Effect.gen(function* () {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (yield* check) return true;
      yield* Effect.sleep(intervalMs);
    }
    return yield* check;
  });

const bootout = (target: string) =>
  Effect.gen(function* () {
    if ((yield* printJob(target)) === undefined) return;
    yield* run(LAUNCHCTL, ["bootout", target]);
    const gone = yield* waitUntil(
      printJob(target).pipe(Effect.map((p) => p === undefined)),
      15_000,
    );
    if (!gone) {
      return yield* Effect.fail(new CommandError({ message: `launchctl bootout ${target} did not unload the job` }));
    }
  });

/** Listening PIDs on a TCP port (any address). */
const listeners = (port: number) =>
  run(LSOF, ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"]).pipe(
    Effect.map((r) =>
      r.stdout
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean)
        .map(Number),
    ),
  );

const assertPortFree = (port: number) =>
  Effect.gen(function* () {
    const free = yield* waitUntil(listeners(port).pipe(Effect.map((p) => p.length === 0)), 10_000);
    if (free) return;
    const owner = yield* run(LSOF, ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN"]);
    return yield* Effect.fail(
      new CommandError({
        message:
          `port ${port} is in use by another process; refusing to start (not killing it). ` +
          `Pick another port (VITRINE_LOCAL_PORT).\n${owner.stdout.trim()}`,
      }),
    );
  });

const healthy = (url: string) =>
  Effect.tryPromise(() => fetch(url, { redirect: "manual", signal: AbortSignal.timeout(30_000) })).pipe(
    Effect.map(() => true),
    Effect.catch(() => Effect.succeed(false)),
  );

const tail = (path: string | undefined, n = 30) => {
  if (!path || !existsSync(path)) return "";
  return readFileSync(path, "utf8").split("\n").slice(-n).join("\n");
};

export const LaunchdServiceProvider = () =>
  Provider.succeed(LaunchdService, {
    read: ({ olds, output }) =>
      Effect.gen(function* () {
        const label = output?.label ?? olds.label;
        const plistPath = plistPathFor(label);
        const target = `${domain()}/${label}`;
        if (!existsSync(plistPath)) return undefined;
        const printed = yield* printJob(target);
        return { label, plistPath, serviceTarget: target, pid: pidOf(printed) };
      }),

    reconcile: ({ news, output, session }) =>
      Effect.gen(function* () {
        const plistPath = plistPathFor(news.label);
        const target = `${domain()}/${news.label}`;

        // A renamed label leaves an old job behind: remove it first.
        if (output && output.label !== news.label) {
          yield* bootout(output.serviceTarget);
          rmSync(output.plistPath, { force: true });
        }

        // Logs can carry request details: owner-only, created before launchd opens them; existing ones tightened.
        for (const p of [news.stdoutPath, news.stderrPath]) {
          if (!p) continue;
          mkdirSync(dirname(p), { recursive: true, mode: 0o700 });
          closeSync(openSync(p, "a", 0o600));
          chmodSync(p, 0o600);
        }

        const desired = renderPlist(news);
        const current = existsSync(plistPath) ? readFileSync(plistPath, "utf8") : undefined;
        const loaded = (yield* printJob(target)) !== undefined;

        if (current !== desired || !loaded) {
          yield* session.note(loaded ? `restarting ${target}` : `starting ${target}`);
          yield* bootout(target);
          if (news.port !== undefined) yield* assertPortFree(news.port);
          if (news.workingDirectory) mkdirSync(news.workingDirectory, { recursive: true });
          mkdirSync(dirname(plistPath), { recursive: true });
          writeFileSync(plistPath, desired, { mode: 0o600 });
          chmodSync(plistPath, 0o600);
          yield* runOk(LAUNCHCTL, ["bootstrap", domain(), plistPath]);
        }

        if (news.healthCheckUrl) {
          const ok = yield* waitUntil(healthy(news.healthCheckUrl), 60_000, 500);
          if (!ok) {
            return yield* Effect.fail(
              new CommandError({
                message: `${news.label} did not answer ${news.healthCheckUrl} within 60s.\n${tail(news.stderrPath)}`,
              }),
            );
          }
        }

        const printed = yield* printJob(target);
        return { label: news.label, plistPath, serviceTarget: target, pid: pidOf(printed) };
      }),

    delete: ({ output }) =>
      Effect.gen(function* () {
        yield* bootout(output.serviceTarget);
        rmSync(output.plistPath, { force: true });
      }),
  });
