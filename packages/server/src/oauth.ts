// The machine side of agent access, under /api/v1/oauth. Two standard ways to the same approval page:
//  - device authorization (RFC 8628) for any agent that can make HTTP requests, and the CLI;
//  - authorization code + PKCE with dynamic client registration, which is what the MCP authorization
//    spec (2026-07-28) has MCP clients do by themselves after a 401.
// These routes read no credentials, so they are mounted ahead of the auth middleware.
import { Hono, type Context } from "hono";
import {
  AGENT_TOKEN_SECONDS,
  DEVICE_SECONDS,
  POLL_SECONDS,
  type IssuedToken,
  cleanName,
  grantByCode,
  networksOf,
  rateLimit,
  redeemCode,
  redeemDevice,
  requestDevice,
} from "./agents";
import { appOrigin, contentOrigin, mac } from "./content";
import type { AppEnv, Env } from "./env";
import { ApiError, b64urlDecode, b64urlEncode, jsonBody, safeEqual, truthy } from "./util";

export const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
/** The one scope: use the artifact API as the person who approved. */
export const SCOPE = "artifacts";

export const endpoints = (origin: string) => ({
  device: `${origin}/api/v1/oauth/device`,
  token: `${origin}/api/v1/oauth/token`,
  register: `${origin}/api/v1/oauth/register`,
  authorize: `${origin}/connect/authorize`,
  connect: `${origin}/connect`,
});

const NO_STORE = { "Cache-Control": "no-store" };

/** OAuth error shape, plus `message` so vitrine clients read it like any other API error. */
function oauthError(c: Context<AppEnv>, error: string, description: string, status: 400 | 401 = 400) {
  return c.json({ error, error_description: description, message: description }, status, NO_STORE);
}

const formBody = (c: Context<AppEnv>) =>
  c.req.parseBody().catch(() => {
    throw new ApiError(400, "invalid_request", "the body is not a valid form");
  });

/** Request fields from a form (what OAuth specifies) or a JSON object (what agents tend to send). */
async function fields(c: Context<AppEnv>): Promise<(name: string) => string | null> {
  const type = c.req.header("content-type") ?? "";
  const body: Record<string, unknown> = type.includes("json") ? await jsonBody(c) : type ? await formBody(c) : {};
  return (name) => {
    const v = body[name];
    return typeof v === "string" && v ? v : null;
  };
}

/** RFC 8707: a token is only ever for this server. */
export function resourceAllowed(origin: string, resource: string | null): boolean {
  return resource === null || [origin, `${origin}/`, `${origin}/mcp`].includes(resource);
}

// ---- registered clients ----
// A registration is not stored: the client id is the registration, signed. Nothing to fill up or clean.

export interface Client {
  name: string;
  redirect_uris: string[];
}

const CLIENT_PREFIX = "vcl_";

async function sealClient(env: Env, client: Client): Promise<string> {
  const payload = b64urlEncode(new TextEncoder().encode(JSON.stringify([client.name, client.redirect_uris])));
  return `${CLIENT_PREFIX}${payload}.${await mac(env, `oauth-client/${payload}`)}`;
}

export async function openClient(env: Env, id: string | null): Promise<Client | null> {
  if (!id?.startsWith(CLIENT_PREFIX)) return null;
  const [payload, sig, extra] = id.slice(CLIENT_PREFIX.length).split(".");
  if (!payload || !sig || extra !== undefined || !safeEqual(sig, await mac(env, `oauth-client/${payload}`))) return null;
  const [name, redirect_uris] = JSON.parse(new TextDecoder().decode(b64urlDecode(payload))) as [string, string[]];
  return { name, redirect_uris };
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
export const isLoopbackRedirect = (u: URL) => u.protocol === "http:" && LOOPBACK.has(u.hostname);

/** An https URL, or http on this computer (native apps, RFC 8252). */
export function parseRedirectUri(raw: unknown): URL | null {
  if (typeof raw !== "string" || raw.length > 500 || !URL.canParse(raw)) return null;
  const u = new URL(raw);
  if (raw.includes("#") || u.username || u.password) return null;
  return u.protocol === "https:" || isLoopbackRedirect(u) ? u : null;
}

const bareHost = (u: URL) => u.hostname.replace(/\.+$/, "");

/**
 * Whether a redirect would land on this server, where anyone who can publish could read the code out of
 * the address from a page of their own. A server reached over a proxy also answers on some loopback port,
 * so there the artifact path itself is refused.
 */
export function redirectsHere(u: URL, ownOrigins: string[]): boolean {
  if (LOOPBACK.has(bareHost(u))) {
    let path = u.pathname;
    try {
      path = decodeURIComponent(path);
    } catch {
      return true;
    }
    return /\/a\//.test(path) || ownOrigins.some((o) => new URL(o).port === u.port && LOOPBACK.has(new URL(o).hostname));
  }
  return ownOrigins.some((o) => bareHost(new URL(o)) === bareHost(u));
}

/** A redirect URI codes may be sent to: well-formed, and not a page on this server. */
export function usableRedirect(c: Context<AppEnv>, raw: unknown): boolean {
  const u = parseRedirectUri(raw);
  return !!u && !redirectsHere(u, [appOrigin(c), contentOrigin(c)]);
}

/** Exact match with a registered URI; a loopback one may use any port (RFC 8252 section 7.3). */
export function redirectRegistered(client: Client, raw: string): boolean {
  if (client.redirect_uris.includes(raw)) return true;
  const u = parseRedirectUri(raw);
  if (!u || !isLoopbackRedirect(u)) return false;
  return client.redirect_uris.some((r) => {
    const known = new URL(r);
    return isLoopbackRedirect(known) && known.hostname === u.hostname && known.pathname === u.pathname && known.search === u.search;
  });
}

// ---- routes ----

export const oauth = new Hono<AppEnv>();

/** Where a request came from, shown to the person deciding. Unknown unless Cloudflare is in front: anyone else could make the header up. */
export const requesterIp = (c: Context<AppEnv>) =>
  c.env.ACCESS_TEAM_DOMAIN || truthy(c.env.BEHIND_CLOUDFLARE) ? c.req.header("cf-connecting-ip") : undefined;

/** Widest known network first, so a refused request writes nothing however its sender varies the address. */
async function limitRequests(env: Env, ip: string | undefined): Promise<void> {
  if (ip) {
    const { network, block } = networksOf(ip);
    if (block !== network) await rateLimit(env, `device/${block}`, 50, 600);
    await rateLimit(env, `device/${network}`, 10, 600);
  }
  await rateLimit(env, "device", 5000, 600);
}

oauth.post("/device", async (c) => {
  const get = await fields(c);
  const ip = requesterIp(c);
  await limitRequests(c.env, ip);
  const client_id = get("client_id");
  const client = await openClient(c.env, client_id);
  const { device_code, user_code } = await requestDevice(c.env, {
    client_id: client_id?.slice(0, 4096) ?? null,
    client_name: cleanName(get("client_name") ?? client?.name ?? client_id),
    requester: ip ? JSON.stringify([ip, c.req.header("cf-ipcountry") ?? null]) : null,
  });
  const { connect } = endpoints(appOrigin(c));
  return c.json(
    {
      device_code,
      user_code,
      verification_uri: connect,
      verification_uri_complete: `${connect}?code=${user_code}`,
      expires_in: DEVICE_SECONDS,
      interval: POLL_SECONDS,
    },
    200,
    NO_STORE,
  );
});

oauth.post("/register", async (c) => {
  const body = await jsonBody(c);
  const uris = body.redirect_uris;
  if (!Array.isArray(uris) || !uris.length || uris.length > 5 || uris.some((u) => !usableRedirect(c, u))) {
    return oauthError(c, "invalid_redirect_uri", "redirect_uris must be 1 to 5 URLs, each https:// or http://localhost, and not on this server");
  }
  const client: Client = { name: cleanName(body.client_name), redirect_uris: uris as string[] };
  return c.json(
    {
      client_id: await sealClient(c.env, client),
      client_id_issued_at: Math.floor(Date.now() / 1000),
      client_name: client.name,
      redirect_uris: client.redirect_uris,
      grant_types: ["authorization_code"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    },
    201,
    NO_STORE,
  );
});

const DEVICE_ERRORS: Record<string, string> = {
  authorization_pending: `not approved yet; ask again in ${POLL_SECONDS} seconds`,
  slow_down: `asking too often; wait ${POLL_SECONDS} seconds between requests`,
  access_denied: "the request was declined",
  expired_token: "the request expired; start again",
  invalid_grant: "unknown or already used device_code",
};

const tokenResponse = (c: Context<AppEnv>, t: IssuedToken) =>
  c.json({ access_token: t.token, token_type: "Bearer", expires_in: AGENT_TOKEN_SECONDS, scope: SCOPE, principal: t.principal, name: t.name }, 200, NO_STORE);

async function exchangeCode(c: Context<AppEnv>, get: (name: string) => string | null) {
  const code = get("code");
  const verifier = get("code_verifier");
  if (!code || !verifier) return oauthError(c, "invalid_request", "code and code_verifier are required");
  const grant = await grantByCode(c.env, code);
  const challenge = b64urlEncode(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
  // OAuth 2.1 dropped redirect_uri here (PKCE covers it), but a client that sends one must send the right one.
  const redirect = get("redirect_uri");
  const matches =
    grant &&
    grant.client_id === get("client_id") &&
    (redirect === null || redirect === grant.redirect_uri) &&
    safeEqual(grant.code_challenge ?? "", challenge);
  const issued = matches ? await redeemCode(c.env, grant) : null;
  return issued ? tokenResponse(c, issued) : oauthError(c, "invalid_grant", "the code is wrong, expired, already used, or was issued to another client");
}

oauth.post("/token", async (c) => {
  const get = await fields(c);
  if (!resourceAllowed(appOrigin(c), get("resource"))) return oauthError(c, "invalid_target", "resource must be this server");
  const grantType = get("grant_type");
  if (grantType === "authorization_code") return exchangeCode(c, get);
  if (grantType !== DEVICE_GRANT) return oauthError(c, "unsupported_grant_type", `grant_type must be authorization_code or ${DEVICE_GRANT}`);
  const deviceCode = get("device_code");
  if (!deviceCode) return oauthError(c, "invalid_request", "device_code is required");
  const result = await redeemDevice(c.env, deviceCode, get("client_id"));
  return typeof result === "string" ? oauthError(c, result, DEVICE_ERRORS[result]) : tokenResponse(c, result);
});

// ---- discovery documents ----

export const authorizationServerMetadata = (origin: string) => {
  const e = endpoints(origin);
  return {
    issuer: origin,
    authorization_endpoint: e.authorize,
    token_endpoint: e.token,
    registration_endpoint: e.register,
    device_authorization_endpoint: e.device,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", DEVICE_GRANT],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    scopes_supported: [SCOPE],
    authorization_response_iss_parameter_supported: true,
    service_documentation: `${origin}/llms.txt`,
  };
};

export const protectedResourceMetadata = (origin: string, resource: string) => ({
  resource,
  authorization_servers: [origin],
  scopes_supported: [SCOPE],
  bearer_methods_supported: ["header"],
  resource_name: "vitrine",
  resource_documentation: `${origin}/llms.txt`,
});

/** What every 401 carries: the standard challenge, and the same thing in words. */
export function loginHelp(origin: string, path: string, invalidToken: boolean) {
  const e = endpoints(origin);
  const metadata = `${origin}/.well-known/oauth-protected-resource${path === "/mcp" ? "/mcp" : ""}`;
  return {
    header: `Bearer realm="vitrine", ${invalidToken ? 'error="invalid_token", ' : ""}scope="${SCOPE}", resource_metadata="${metadata}"`,
    login: {
      how: "POST client_name=<your name> to `request`, show the person `verification_uri_complete`, then poll `token` with the device_code until they approve.",
      request: e.device,
      token: e.token,
      grant_type: DEVICE_GRANT,
      docs: `${origin}/llms.txt`,
    },
  };
}
