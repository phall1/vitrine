import type { Context, MiddlewareHandler } from "hono";
import { getCookie } from "hono/cookie";
import type { AppEnv, Env, Principal } from "./env";
import { ApiError, b64urlDecode, safeEqual, sha256Hex } from "./util";

export const SESSION_COOKIE = "vitrine_token";

function isAdmin(env: Env, principal: string): boolean {
  if (principal === "admin") return true;
  return (env.ADMINS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .includes(principal);
}

const truthy = (v?: string) => v === "1" || v === "true" || v === "yes";

/** Resolves a bearer/cookie token to a principal, or null if unknown/revoked. */
export async function principalForToken(env: Env, token: string): Promise<{ principal: string; bootstrap: boolean } | null> {
  if (env.BOOTSTRAP_TOKEN && safeEqual(token, env.BOOTSTRAP_TOKEN)) return { principal: "admin", bootstrap: true };
  if (!token.startsWith("vt_")) return null;
  const hash = await sha256Hex(token);
  const row = await env.DB.prepare("SELECT principal FROM tokens WHERE secret_hash = ? AND revoked_at IS NULL")
    .bind(hash)
    .first<{ principal: string }>();
  return row ? { principal: row.principal, bootstrap: false } : null;
}

function make(env: Env, principal: string, via: Principal["via"], ambient: boolean): Principal {
  return { principal, via, ambient, admin: isAdmin(env, principal) };
}

/**
 * Resolves who is calling. Order: Authorization bearer (an invalid bearer is a hard 401),
 * session cookie, Tailscale-User-Login (only if TRUST_TAILSCALE_HEADERS), Cloudflare Access JWT.
 */
export async function resolvePrincipal(c: Context<AppEnv>, opts: { bearerOnly?: boolean } = {}): Promise<Principal | null> {
  const env = c.env;
  const authz = c.req.header("authorization");
  if (authz) {
    const m = /^Bearer\s+(.+)$/i.exec(authz.trim());
    if (!m) throw new ApiError(401, "unauthorized", "Authorization header must be 'Bearer <token>'");
    const found = await principalForToken(env, m[1].trim());
    if (!found) throw new ApiError(401, "unauthorized", "invalid or revoked token");
    return make(env, found.principal, found.bootstrap ? "bootstrap" : "token", false);
  }
  if (opts.bearerOnly) return null;

  const cookie = getCookie(c, SESSION_COOKIE);
  if (cookie) {
    const found = await principalForToken(env, cookie);
    if (found) return make(env, found.principal, "cookie", true);
  }

  if (truthy(env.TRUST_TAILSCALE_HEADERS)) {
    const login = c.req.header("tailscale-user-login");
    if (login) return make(env, login, "tailscale", true);
  }

  const jwt = c.req.header("cf-access-jwt-assertion");
  if (jwt && env.ACCESS_TEAM_DOMAIN && env.ACCESS_AUD) {
    const email = await verifyAccessJwt(env, jwt);
    if (email) return make(env, email, "access", true);
  }
  return null;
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
  const site = c.req.header("sec-fetch-site");
  const origin = c.req.header("origin");
  const allowed = new Set([new URL(c.req.url).origin]);
  if (c.env.APP_ORIGIN) allowed.add(new URL(c.env.APP_ORIGIN).origin);
  const originOk = origin ? allowed.has(origin) : false;
  if (originOk || (site === "same-origin" && origin !== "null")) return;
  throw new ApiError(403, "forbidden", "cross-origin request with ambient credentials rejected; use a bearer token");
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
  if (!auth) throw new ApiError(401, "unauthorized", "authentication required: send Authorization: Bearer vt_<token>");
  return auth;
}

export function requireAdmin(c: Context<AppEnv>): Principal {
  const auth = requireAuth(c);
  if (!auth.admin) throw new ApiError(403, "forbidden", "admin only");
  return auth;
}

// ---- Cloudflare Access ----

type Jwk = JsonWebKey & { kid?: string };
let jwksCache: { at: number; keys: Jwk[] } | null = null;

async function accessKeys(env: Env): Promise<Jwk[]> {
  if (jwksCache && Date.now() - jwksCache.at < 10 * 60_000) return jwksCache.keys;
  const res = await fetch(`https://${env.ACCESS_TEAM_DOMAIN}/cdn-cgi/access/certs`);
  if (!res.ok) return [];
  const body = (await res.json()) as { keys: Jwk[] };
  jwksCache = { at: Date.now(), keys: body.keys };
  return body.keys;
}

async function verifyAccessJwt(env: Env, token: string): Promise<string | null> {
  try {
    const [h, p, s] = token.split(".");
    const header = JSON.parse(new TextDecoder().decode(b64urlDecode(h)));
    const payload = JSON.parse(new TextDecoder().decode(b64urlDecode(p)));
    const jwk = (await accessKeys(env)).find((k) => k.kid === header.kid);
    if (!jwk || header.alg !== "RS256") return null;
    const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64urlDecode(s), new TextEncoder().encode(`${h}.${p}`));
    if (!ok) return null;
    const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (!aud.includes(env.ACCESS_AUD) || payload.exp * 1000 < Date.now()) return null;
    return typeof payload.email === "string" ? payload.email : null;
  } catch {
    return null;
  }
}
