import type { Context, MiddlewareHandler } from "hono";
import { getCookie } from "hono/cookie";
import { AGENT_TOKEN_PREFIX, agentForToken } from "./agents";
import type { AppEnv, Env, Principal } from "./env";
import { ApiError, b64urlDecode, nowIso, safeEqual, sha256Hex, truthy } from "./util";

export const SESSION_COOKIE = "vitrine_token";
/** Cloudflare Access session cookie; present on bypassed paths where Access omits its header. */
export const ACCESS_COOKIE = "CF_Authorization";
/** Login sessions are revocable tokens with this id prefix, minted by POST /login. */
export const SESSION_PREFIX = "ses_";

function isAdmin(env: Env, principal: string): boolean {
  if (principal === "admin") return true;
  return (env.ADMINS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .includes(principal);
}

export interface TokenMatch {
  principal: string;
  bootstrap: boolean;
  /** Token row id (`tok_…`/`ses_…`), or `bootstrapId`. */
  id: string;
  /** For login sessions: the token the session was minted from. */
  parent: string | null;
}

/** Stands in for a row id where the bootstrap token is a parent. It changes with the token, so what an old one started ends. */
const bootstrapId = async (env: Env): Promise<string | null> => (env.BOOTSTRAP_TOKEN ? `bootstrap:${await sha256Hex(env.BOOTSTRAP_TOKEN)}` : null);

/**
 * Resolves a bearer/cookie token to a principal, or null if unknown, revoked or expired. Agent tokens
 * are not accepted here (see resolvePrincipal), so POST /login can't turn one into a browser session.
 * A login session also dies with the token it was minted from.
 */
export async function principalForToken(env: Env, token: string): Promise<TokenMatch | null> {
  const bootstrap = await bootstrapId(env);
  if (bootstrap && safeEqual(token, env.BOOTSTRAP_TOKEN!)) {
    return { principal: "admin", bootstrap: true, id: bootstrap, parent: null };
  }
  if (!token.startsWith("vt_")) return null;
  const hash = await sha256Hex(token);
  const row = await env.DB.prepare(
    `SELECT t.id, t.principal, s.parent_id FROM tokens t
       LEFT JOIN token_sessions s ON s.token_id = t.id LEFT JOIN tokens p ON p.id = s.parent_id
     WHERE t.secret_hash = ? AND t.revoked_at IS NULL
       AND (s.token_id IS NULL OR (s.expires_at > ? AND (s.parent_id = ? OR (p.id IS NOT NULL AND p.revoked_at IS NULL))))`,
  )
    .bind(hash, nowIso(), bootstrap)
    .first<{ id: string; principal: string; parent_id: string | null }>();
  return row ? { principal: row.principal, bootstrap: false, id: row.id, parent: row.parent_id } : null;
}

// ---- hosts ----

const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]"]);
const isLoopback = (hostname: string) => LOOPBACK_HOSTNAMES.has(hostname);

/**
 * Host allowlist (DNS rebinding / Host spoofing). Enforced whenever APP_ORIGIN is set or Tailscale
 * headers are trusted: only APP_ORIGIN's and CONTENT_ORIGIN's hosts are served, plus loopback names
 * (dev on localhost, and agents calling the local target on 127.0.0.1 — where ambient Tailscale
 * identity is never honored, see `trustsTailscale`).
 */
export function hostAllowed(env: Env, url: URL): boolean {
  const trust = truthy(env.TRUST_TAILSCALE_HEADERS);
  if (!env.APP_ORIGIN && !trust) return true;
  const hosts = [env.APP_ORIGIN, env.CONTENT_ORIGIN].filter((o): o is string => !!o).map((o) => new URL(o).host);
  if (hosts.includes(url.host)) return true;
  if (!isLoopback(url.hostname)) return false;
  return trust || !env.APP_ORIGIN || isLoopback(new URL(env.APP_ORIGIN).hostname);
}

/** Proxy identity headers count only on APP_ORIGIN's exact host (the name `tailscale serve` forwards). */
function onAppHost(env: Env, url: URL): boolean {
  return !!env.APP_ORIGIN && new URL(env.APP_ORIGIN).host === url.host;
}

function trustsTailscale(env: Env, url: URL): boolean {
  return truthy(env.TRUST_TAILSCALE_HEADERS) && onAppHost(env, url);
}

/** Normalized reverse-proxy identity header name, or undefined when unset/invalid. */
function identityHeaderName(env: Env): string | undefined {
  const name = env.TRUST_IDENTITY_HEADER?.trim();
  return name && /^[a-z0-9-]+$/i.test(name) ? name.toLowerCase() : undefined;
}

/** The configured proxy identity header is trusted only on APP_ORIGIN's exact host. */
function trustsIdentityHeader(env: Env, url: URL): boolean {
  return !!identityHeaderName(env) && onAppHost(env, url);
}

/**
 * Identities from a proxy (Tailscale login, Access email) are emails. `admin` and every principal
 * without `@` are reserved for tokens, so a proxy identity can never become the bootstrap admin
 * or a token-only principal.
 */
export function isProxyIdentity(login: string): boolean {
  return login.length <= 256 && /^[^@\s\u0000-\u001f\u007f]+@[^@\s\u0000-\u001f\u007f]+$/.test(login);
}

function make(env: Env, principal: string, via: Principal["via"], ambient: boolean): Principal {
  return { principal, via, ambient, admin: isAdmin(env, principal) };
}

/** The caller an Authorization header names; anything that isn't a working bearer token is a 401. */
async function bearerPrincipal(env: Env, authz: string): Promise<Principal> {
  const m = /^Bearer\s+(.+)$/i.exec(authz.trim());
  if (!m) throw new ApiError(401, "unauthorized", "Authorization header must be 'Bearer <token>'");
  const token = m[1].trim();
  if (token.startsWith(AGENT_TOKEN_PREFIX)) {
    const agent = await agentForToken(env, token, await bootstrapId(env));
    if (!agent) throw new ApiError(401, "unauthorized", "invalid, expired or revoked token");
    // Never admin, whoever approved it.
    return { principal: agent.principal, via: "agent", ambient: false, admin: false };
  }
  const found = await principalForToken(env, token);
  if (!found) throw new ApiError(401, "unauthorized", "invalid or revoked token");
  return make(env, found.principal, found.bootstrap ? "bootstrap" : "token", false);
}

/**
 * Resolves who is calling. Order: Authorization bearer (an invalid bearer is a hard 401),
 * session cookie, Tailscale-User-Login (only if TRUST_TAILSCALE_HEADERS),
 * reverse-proxy identity header (only if TRUST_IDENTITY_HEADER), Cloudflare Access JWT.
 */
export async function resolvePrincipal(c: Context<AppEnv>, opts: { bearerOnly?: boolean } = {}): Promise<Principal | null> {
  const env = c.env;
  const authz = c.req.header("authorization");
  if (authz) return bearerPrincipal(env, authz);
  if (opts.bearerOnly) return null;

  const cookie = getCookie(c, SESSION_COOKIE);
  if (cookie) {
    const found = await principalForToken(env, cookie);
    if (found) return { ...make(env, found.principal, "cookie", true), parent: found.parent ?? found.id };
  }

  const url = new URL(c.req.url);
  if (trustsTailscale(env, url)) {
    const login = c.req.header("tailscale-user-login");
    if (login && isProxyIdentity(login)) return make(env, login, "tailscale", true);
  }

  if (trustsIdentityHeader(env, url)) {
    const login = c.req.header(identityHeaderName(env)!)?.trim();
    if (login && isProxyIdentity(login)) return make(env, login, "header", true);
  }

  const jwt = accessJwt(c);
  if (jwt && env.ACCESS_TEAM_DOMAIN && env.ACCESS_AUD) {
    const email = await verifyAccessJwt(env, jwt);
    if (email && isProxyIdentity(email)) return make(env, email, "access", true);
  }
  return null;
}

/**
 * The Access JWT for this request: the header Access injects on protected paths, or the
 * `CF_Authorization` cookie the browser still carries on paths Access is configured to bypass
 * (e.g. `/api/*` and `/mcp`, so bearer clients reach the API while people stay logged in).
 * Same-origin enforcement below still applies to every state-changing request carrying it.
 */
export function accessJwt(c: Context<AppEnv>): string | undefined {
  const header = c.req.header("cf-access-jwt-assertion");
  if (header) return header;
  return getCookie(c, ACCESS_COOKIE) || undefined;
}

/**
 * Ambient credentials (cookie, Tailscale header, Access JWT) are attached without the page's
 * consent, so state-changing requests carrying them must come from the app origin itself.
 * Artifact content runs in an opaque origin and sends `Origin: null` / cross-site fetch metadata.
 */
export function assertSameOriginForAmbient(c: Context<AppEnv>, auth: Principal | null): void {
  if (!auth?.ambient) return;
  const method = c.req.method;
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return;
  assertSameOrigin(c, "cross-origin request with ambient credentials rejected; use a bearer token");
}

/**
 * The request must come from a page on the app origin: `Origin` equal to APP_ORIGIN (never the
 * request URL, whose Host a rebinding attacker controls), or, when a browser sends no Origin,
 * `Sec-Fetch-Site: same-origin`. Without APP_ORIGIN the request origin is the only reference;
 * the host allowlist then keeps Tailscale identity off (see `trustsTailscale`).
 */
export function assertSameOrigin(c: Context<AppEnv>, message = "cross-origin request rejected"): void {
  const expected = c.env.APP_ORIGIN ? new URL(c.env.APP_ORIGIN).origin : new URL(c.req.url).origin;
  const origin = c.req.header("origin");
  if (origin ? origin === expected : c.req.header("sec-fetch-site") === "same-origin") return;
  throw new ApiError(403, "forbidden", message);
}

/** Middleware: resolves principal into c.var.auth (null when anonymous). */
export const authMiddleware: MiddlewareHandler<AppEnv> = async (c, next) => {
  const auth = await resolvePrincipal(c);
  assertSameOriginForAmbient(c, auth);
  c.set("auth", auth);
  await next();
};

export function requireAuth(c: Context<AppEnv>): Principal {
  const auth = c.get("auth");
  if (!auth) throw new ApiError(401, "unauthorized", "authentication required: send Authorization: Bearer <token>; `login` says how to get one");
  return auth;
}

export function requireAdmin(c: Context<AppEnv>): Principal {
  const auth = requireAuth(c);
  if (!auth.admin) throw new ApiError(403, "forbidden", "admin only");
  return auth;
}

// ---- Cloudflare Access ----

export type Jwk = JsonWebKey & { kid?: string };
let jwksCache: { at: number; keys: Jwk[] } | null = null;

async function accessKeys(env: Env): Promise<Jwk[]> {
  if (jwksCache && Date.now() - jwksCache.at < 10 * 60_000) return jwksCache.keys;
  const res = await fetch(`https://${env.ACCESS_TEAM_DOMAIN}/cdn-cgi/access/certs`);
  if (!res.ok) return [];
  const body = (await res.json()) as { keys: Jwk[] };
  jwksCache = { at: Date.now(), keys: body.keys };
  return body.keys;
}

/** Claims an Access JWT must carry: our AUD, our team's issuer, a numeric exp in the future, nbf (if any) passed. */
function accessClaimsValid(env: Env, payload: Record<string, unknown>, now = Date.now() / 1000): boolean {
  const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!aud.includes(env.ACCESS_AUD)) return false;
  if (payload.iss !== `https://${env.ACCESS_TEAM_DOMAIN}`) return false;
  if (typeof payload.exp !== "number" || payload.exp <= now) return false;
  if (payload.nbf !== undefined && (typeof payload.nbf !== "number" || payload.nbf > now)) return false;
  return true;
}

/** Verifies a Cloudflare Access JWT and returns its email. `keys` overrides the team JWKS (tests). */
export async function verifyAccessJwt(env: Env, token: string, keys?: Jwk[]): Promise<string | null> {
  try {
    const [h, p, s] = token.split(".");
    const header = JSON.parse(new TextDecoder().decode(b64urlDecode(h)));
    const payload = JSON.parse(new TextDecoder().decode(b64urlDecode(p)));
    const jwk = (keys ?? (await accessKeys(env))).find((k) => k.kid === header.kid);
    if (!jwk || header.alg !== "RS256") return null;
    const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64urlDecode(s), new TextEncoder().encode(`${h}.${p}`));
    if (!ok || !payload || typeof payload !== "object" || !accessClaimsValid(env, payload)) return null;
    return typeof payload.email === "string" ? payload.email : null;
  } catch {
    return null;
  }
}
