export interface Env {
  DB: D1Database;
  BLOBS: R2Bucket;
  /** Public origin of the app (UI + API), e.g. https://vitrine.example. Defaults to the request origin. */
  APP_ORIGIN?: string;
  /** Separate origin that serves artifact content only. When unset, content is served from APP_ORIGIN under CSP sandbox. */
  CONTENT_ORIGIN?: string;
  /** "1"/"true": trust Tailscale-User-Login as the principal. Only set when bound to loopback behind tailscale serve. */
  TRUST_TAILSCALE_HEADERS?: string;
  /** Secret. When set, this bearer token authenticates as principal "admin". */
  BOOTSTRAP_TOKEN?: string;
  /** Optional HMAC key for signed content URLs; otherwise generated and stored in D1. */
  SIGNING_KEY?: string;
  /** Optional comma-separated principals with admin rights (in addition to "admin"). */
  ADMINS?: string;
  /** Optional Cloudflare Access: team domain (e.g. myteam.cloudflareaccess.com) and application AUD tag. */
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
  /** "1" when every request comes through Cloudflare, so its client address header can be trusted. Implied by ACCESS_TEAM_DOMAIN. */
  BEHIND_CLOUDFLARE?: string;
  /**
   * Optional reverse-proxy identity header, e.g. `X-Auth-Request-Email` (oauth2-proxy), `X-Forwarded-Email`
   * (Pomerium) or any authenticating gateway. Honored only on APP_ORIGIN's exact host, must be an email
   * (`user@domain`), and treated as an ambient credential (same-origin required on writes). Enable only when
   * the server is reachable exclusively through that proxy.
   */
  TRUST_IDENTITY_HEADER?: string;
}

export type AuthVia = "token" | "bootstrap" | "cookie" | "tailscale" | "access" | "header" | "agent";

export interface Principal {
  principal: string;
  via: AuthVia;
  /** True when the credential is attached by the browser/proxy automatically (CSRF-relevant). */
  ambient: boolean;
  admin: boolean;
  /** For a browser login session: the token it was made from, so what the session approves dies with it. */
  parent?: string;
}

export type AppEnv = {
  Bindings: Env;
  Variables: { auth: Principal | null };
};
