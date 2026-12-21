// Hoster contract: vitrine deploys through a small composable interface so the
// same server can be placed on Cloudflare, on this Mac, in a portable
// self-host bundle, or on a hoster written by another org. A hoster owns only
// compute, storage bindings, URL/domain and login federation; it returns an
// output record that the CLI prints. Hosters are selected by `--stage <name>`
// or `VITRINE_HOSTER=<name>` (the latter lets one stage use another hoster).
import type * as Effect from "effect/Effect";

export interface Compatibility {
  date: string;
  flags: readonly string[];
}

export interface HostInput {
  /** Stage passed to Alchemy (`--stage`), e.g. local, cloudflare, portable. */
  stage: string;
  /** Absolute path to the Worker entry module (packages/server/src/index.ts). */
  serverEntry: string;
  /** Absolute path to the D1 migrations directory. */
  migrationsDir: string;
  /** Workerd compatibility date/flags from the server wrangler config. */
  compatibility: Compatibility;
  /** Absolute path to the infra directory (for relative template paths). */
  infraDir: string;
}

/**
 * Every hoster returns a flat record; at least `hoster` and `url` are present.
 * Values may be plain data or Alchemy Outputs (resource attributes) — the stack
 * resolves them when it prints the deployment summary.
 */
export interface HostDeployment {
  hoster: string;
  url: unknown;
  [key: string]: unknown;
}

export interface Hoster {
  name: string;
  description: string;
  /** Environment variables this hoster reads (documentation + `hosters` output). */
  env?: readonly string[];
  deploy(input: HostInput): Effect.Effect<HostDeployment, any, any>;
}

export const defineHoster = <H extends Hoster>(hoster: H): H => hoster;

export class UnknownHosterError extends Error {
  constructor(name: string, available: readonly string[]) {
    super(`unknown hoster "${name}". Available hosters: ${available.join(", ")}.`);
    this.name = "UnknownHosterError";
  }
}

/** Pick the hoster for this run: `VITRINE_HOSTER` overrides the Alchemy stage name. */
export const hosterNameFor = (stage: string, env: Record<string, string | undefined> = process.env): string =>
  env.VITRINE_HOSTER?.trim() || stage;

export const resolveHoster = (
  requested: string,
  registry: Record<string, Hoster>,
): Hoster => {
  const hoster = registry[requested];
  if (!hoster) throw new UnknownHosterError(requested, Object.keys(registry).sort());
  return hoster;
};
