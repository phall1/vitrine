// Pure, dependency-free hosting contract. Every hoster — the built-in Alchemy
// stages, an external org stack importing this file, or a hand-written script —
// builds the same Access policy, Worker environment and identity configuration
// from these functions. Nothing here imports Alchemy, Effect or Cloudflare, so
// another org can vendor or import it at any dependency version.

/**
 * Paths open to everyone under the app host: bearer clients, sandboxed artifact content, and what an
 * agent reads before it has access. The Worker does its own authorization on all of them.
 */
export const DEFAULT_ACCESS_BYPASS: readonly string[] = [
  "/api/*",
  "/mcp",
  "/a/*",
  "/llms.txt",
  "/AGENTS.md",
  "/skill.md",
  "/robots.txt",
  "/cli/*",
  "/.well-known/*",
];

/**
 * Paths where people sign in. `/` is deliberately absent: Access can't open only the root of a host it
 * protects as a whole, and an agent that knows just the hostname starts there. The Worker shows `/` to a
 * signed-in browser as the app, and to anyone else as a page saying how to sign in or get access.
 */
export const DEFAULT_ACCESS_PEOPLE: readonly string[] = [
  "/app",
  "/app/*",
  "/v/*",
  "/connect",
  "/connect/*",
  "/explore",
  "/publish",
  "/login",
  "/logout",
];

/** Split a comma-separated env value, trimming and dropping empties. */
export const parseList = (value: string | undefined | null): string[] =>
  (value ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

/** Cloudflare Access include rules for people (emails) and whole domains. */
export const accessIncludeRules = (opts: {
  emails?: readonly string[];
  domains?: readonly string[];
}): Array<{ email: string } | { emailDomain: string }> => [
  ...(opts.emails ?? []).map((email) => ({ email })),
  ...(opts.domains ?? []).map((emailDomain) => ({ emailDomain })),
];

export interface VitrineAccessConfig {
  /** App hostname without scheme, e.g. `vitrine.example.com`. */
  hostname: string;
  /** Named humans allowed to sign in. */
  emails?: readonly string[];
  /** Whole email domains allowed to sign in (OTP per inbox). */
  domains?: readonly string[];
  /**
   * Your own list of paths that bypass Access; everything else on the host, `/` included, then needs a
   * login. Leave unset for the default: sign-in on DEFAULT_ACCESS_PEOPLE, the rest open.
   */
  bypassPaths?: readonly string[];
  /** Human-readable prefix for the Access application names. */
  name?: string;
  sessionDuration?: string;
}

export interface AccessPolicySpec {
  name: string;
  decision: "allow" | "bypass";
  include: Array<{ email: string } | { emailDomain: string } | "everyone">;
}

export interface AccessDestinationSpec {
  type: "public";
  uri: string;
}

export interface AccessAppSpec {
  name: string;
  sessionDuration: string;
  appLauncherVisible: boolean;
  autoRedirectToIdentity: boolean;
  /** What the app launcher opens; the whole of what is protected when there are no `destinations`. */
  domain?: string;
  /** The paths this application covers. */
  destinations?: AccessDestinationSpec[];
  policies: AccessPolicySpec[];
}

/** Whether the hoster should put Access in front of the app at all. */
export const accessEnabled = (opts: { emails?: readonly string[]; domains?: readonly string[] }): boolean =>
  (opts.emails?.length ?? 0) + (opts.domains?.length ?? 0) > 0;

/**
 * The two Access applications vitrine expects: one allow app on the paths people
 * sign in to, and one bypass app on the paths open to everyone (which also keeps
 * them open under a wildcard app such as `*.example.com`). People keep their
 * CF_Authorization cookie on the open paths, so the Worker still knows them there.
 * With your own `bypassPaths` the allow app covers the whole host instead. Both are self-hosted apps with inline policies, so the
 * deploying token only needs Access Apps and Policies Edit.
 */
export const vitrineAccessApps = (config: VitrineAccessConfig): {
  allow: AccessAppSpec;
  bypass?: AccessAppSpec;
} => {
  const emails = config.emails ?? [];
  const domains = config.domains ?? [];
  if (emails.length === 0 && domains.length === 0) {
    throw new Error("vitrineAccessApps: at least one email or email domain is required");
  }
  if (/^https?:\/\//i.test(config.hostname) || config.hostname.includes("/")) {
    throw new Error(`vitrineAccessApps: hostname must be a bare hostname, got ${JSON.stringify(config.hostname)}`);
  }
  const label = config.name ?? `vitrine — ${config.hostname}`;
  const sessionDuration = config.sessionDuration ?? "24h";
  const destinations = (paths: readonly string[]) => paths.map((path) => ({ type: "public" as const, uri: `${config.hostname}${path}` }));
  const allow: AccessAppSpec = {
    name: label,
    ...(config.bypassPaths
      ? { domain: config.hostname }
      : { domain: `${config.hostname}/app`, destinations: destinations(DEFAULT_ACCESS_PEOPLE) }),
    sessionDuration,
    appLauncherVisible: true,
    autoRedirectToIdentity: false,
    policies: [
      {
        name: "vitrine people",
        decision: "allow",
        include: accessIncludeRules({ emails, domains }),
      },
    ],
  };
  const bypassPaths = (config.bypassPaths ?? DEFAULT_ACCESS_BYPASS).map((p) => {
    const path = p.trim();
    if (!path.startsWith("/")) {
      throw new Error(`vitrineAccessApps: bypass path must start with "/", got ${JSON.stringify(p)}`);
    }
    return path;
  });
  if (bypassPaths.length === 0) return { allow };
  const bypass: AccessAppSpec = {
    name: `${label} (machine paths)`,
    destinations: destinations(bypassPaths),
    sessionDuration,
    appLauncherVisible: false,
    autoRedirectToIdentity: false,
    policies: [
      {
        name: "machine clients and sandboxed content",
        decision: "bypass",
        include: ["everyone"],
      },
    ],
  };
  return { allow, bypass };
};

export interface VitrineWorkerEnvInput {
  /** Public origin (UI + API), e.g. `https://vitrine.example.com`. */
  appOrigin?: string;
  /** Optional separate content origin, e.g. `https://usercontent.example.net`. */
  contentOrigin?: string;
  /** Admin principals beyond the bootstrap token. */
  admins?: readonly string[];
  /** Cloudflare Access team domain (e.g. `acme.cloudflareaccess.com`). */
  accessTeamDomain?: string;
  /** Cloudflare Access application AUD (the allow app). */
  accessAud?: string;
  /** Trust this reverse-proxy header as the signed-in email (only on APP_ORIGIN's host). */
  trustIdentityHeader?: string;
  /** Trust Tailscale-User-Login (only for loopback-bound servers behind `tailscale serve`). */
  trustTailscaleHeaders?: boolean;
}

/**
 * Plain string environment for the vitrine Worker. Storage bindings (`DB`,
 * `BLOBS`), secrets (`BOOTSTRAP_TOKEN`) and any hoster-specific values are
 * added by the hoster because their types differ (binding vs Redacted secret).
 */
export const vitrineWorkerEnv = (input: VitrineWorkerEnvInput): Record<string, string> => {
  const env: Record<string, string> = {
    TRUST_TAILSCALE_HEADERS: input.trustTailscaleHeaders ? "1" : "0",
  };
  if (input.appOrigin) env.APP_ORIGIN = input.appOrigin;
  if (input.contentOrigin) env.CONTENT_ORIGIN = input.contentOrigin;
  if (input.admins?.length) env.ADMINS = input.admins.join(",");
  if (input.accessTeamDomain) env.ACCESS_TEAM_DOMAIN = input.accessTeamDomain;
  if (input.accessAud) env.ACCESS_AUD = input.accessAud;
  if (input.trustIdentityHeader) env.TRUST_IDENTITY_HEADER = input.trustIdentityHeader;
  return env;
};

/** Admin principals default to the Access allow-list emails, as on the built-in cloudflare hoster. */
export const defaultAdmins = (admins: string | undefined, accessEmails: readonly string[]): string[] => {
  const listed = parseList(admins);
  return listed.length > 0 ? listed : [...accessEmails];
};

/**
 * Resolve a domain-style env value to an origin. Bare hostnames become HTTPS;
 * values that already carry a scheme (e.g. http://localhost:8790) are kept.
 */
export const originFromDomain = (value: string | undefined, fallback?: string): string | undefined => {
  const v = value?.trim();
  if (!v) return fallback;
  return /^https?:\/\//i.test(v) ? v.replace(/\/+$/, "") : `https://${v}`;
};
