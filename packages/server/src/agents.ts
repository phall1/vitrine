// Agent access: requests a person approves, and the tokens agents get from them. No HTTP here;
// oauth.ts is the machine side (request, poll, exchange) and connect.ts is the person's side.
//
// An agent token acts as the person who approved it, never as an admin. It expires, it can be
// revoked on its own, and it cannot sign in to the browser or approve another agent.
import type { Env } from "./env";
import { ApiError, nowIso, randomToken, sha256Hex, ulid } from "./util";

export const AGENT_TOKEN_PREFIX = "vta_";
export const AGENT_TOKEN_DAYS = 90;
export const AGENT_TOKEN_SECONDS = AGENT_TOKEN_DAYS * 86400;
/** How long a request waits for a person, and then for the agent to collect its token. */
export const DEVICE_SECONDS = 600;
export const AUTH_CODE_SECONDS = 60;
export const POLL_SECONDS = 5;

const after = (seconds: number) => new Date(Date.now() + seconds * 1000).toISOString();

export interface Grant {
  id: string;
  kind: "device" | "code";
  status: "pending" | "approved" | "denied" | "used";
  client_id: string | null;
  client_name: string;
  user_code: string | null;
  code_challenge: string | null;
  redirect_uri: string | null;
  state: string | null;
  principal: string | null;
  requester: string | null;
  created_at: string;
  expires_at: string;
}

const GRANT_COLUMNS =
  "id, kind, status, client_id, client_name, user_code, code_challenge, redirect_uri, state, principal, requester, created_at, expires_at";

// ---- names and codes ----

/** The name an agent gives itself, made safe to show: no control, bidi or zero-width characters. */
export function cleanName(raw: unknown): string {
  const name = typeof raw === "string" ? raw.replace(/\p{C}/gu, "").replace(/\s+/g, " ").trim() : "";
  return Array.from(name).slice(0, 80).join("") || "Unnamed agent";
}

// No vowels (no words), nothing that looks alike. 20^8 ≈ 2^34 codes, valid for ten minutes, and
// only a signed-in person can look one up (rate limited).
const CODE_ALPHABET = "BCDFGHJKLMNPQRSTVWXZ";

function newUserCode(): string {
  let code = "";
  while (code.length < 8) {
    const [byte] = crypto.getRandomValues(new Uint8Array(1));
    if (byte < 240) code += CODE_ALPHABET[byte % 20]; // 240 = 12 * 20: unbiased
  }
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

/** What a person typed, in canonical form; null when it cannot be a code. */
export function normalizeUserCode(raw: string): string | null {
  const s = raw.toUpperCase().replace(/[^A-Z]/g, "");
  return s.length === 8 ? `${s.slice(0, 4)}-${s.slice(4)}` : null;
}

// ---- rate limits ----

/** Counts one hit in a fixed window; throws 429 when `key` is over `limit`. A refused hit writes nothing. */
export async function rateLimit(env: Env, key: string, limit: number, windowSeconds: number): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  const start = now - (now % windowSeconds);
  const row = await env.DB.prepare(
    "INSERT INTO rate_counters (key, window_start, count) VALUES (?, ?, 1) ON CONFLICT (key, window_start) DO UPDATE SET count = count + 1 WHERE count < ? RETURNING count",
  )
    .bind(key, start, limit)
    .first<{ count: number }>();
  if (!row) {
    const retry_after = start + windowSeconds - now;
    throw new ApiError(429, "rate_limited", `too many requests; try again in ${retry_after} seconds`, { retry_after });
  }
}

/**
 * The network a request came from, and the block around it that one customer may hold. IPv4: the address
 * for both. IPv6: a /64 (one connection) inside a /48 (the most a site usually gets).
 */
export function networksOf(ip: string): { network: string; block: string } {
  if (!ip.includes(":")) return { network: ip, block: ip };
  const [head, tail] = ip.toLowerCase().split("::") as [string, string | undefined];
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const gap = tail === undefined ? 0 : Math.max(0, 8 - left.length - right.length);
  const groups = [...left, ...Array<string>(gap).fill("0"), ...right];
  const prefix = (n: number) => groups.slice(0, n).map((g) => g.replace(/^0+(?=.)/, "")).join(":");
  return { network: `${prefix(4)}::/64`, block: `${prefix(3)}::/48` };
}

// ---- requests ----

async function insertGrant(
  env: Env,
  g: Pick<Grant, "kind" | "client_name"> & Partial<Grant> & { device_hash?: string },
): Promise<Grant> {
  const now = Date.now();
  const id = `grt_${ulid()}`;
  // Expired requests and old counters are only ever useful for a few minutes.
  const [, , inserted] = await env.DB.batch<Grant>([
    env.DB.prepare("DELETE FROM agent_grants WHERE expires_at < ?").bind(new Date(now - 3600_000).toISOString()),
    env.DB.prepare("DELETE FROM rate_counters WHERE window_start < ?").bind(Math.floor(now / 1000) - 3600),
    env.DB.prepare(
      `INSERT INTO agent_grants (id, kind, client_id, client_name, device_hash, user_code, code_challenge, redirect_uri, state, principal, requester, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING ${GRANT_COLUMNS}`,
    ).bind(
      id,
      g.kind,
      g.client_id ?? null,
      g.client_name,
      g.device_hash ?? null,
      g.user_code ?? null,
      g.code_challenge ?? null,
      g.redirect_uri ?? null,
      g.state ?? null,
      g.principal ?? null,
      g.requester ?? null,
      new Date(now).toISOString(),
      after(DEVICE_SECONDS),
    ),
  ]);
  return inserted.results[0];
}

/** An agent asks for access. Returns the secret it polls with and the code the person checks. */
export async function requestDevice(env: Env, r: { client_id: string | null; client_name: string; requester: string | null }) {
  const device_code = randomToken("vtd_");
  const user_code = newUserCode();
  await insertGrant(env, { kind: "device", ...r, user_code, device_hash: await sha256Hex(device_code) });
  return { device_code, user_code };
}

/** An OAuth client sent the person here; only that person may answer the request. */
export const requestCode = (
  env: Env,
  r: { client_id: string; client_name: string; redirect_uri: string; code_challenge: string; state: string | null; principal: string },
): Promise<Grant> => insertGrant(env, { kind: "code", ...r });

export const grantByUserCode = (env: Env, code: string): Promise<Grant | null> =>
  env.DB.prepare(`SELECT ${GRANT_COLUMNS} FROM agent_grants WHERE user_code = ? AND status = 'pending' AND expires_at > ?`)
    .bind(code, nowIso())
    .first<Grant>();

/**
 * A person's answer. It counts once: only a pending, unexpired request can change. Returns the
 * request, plus the authorization code when an OAuth client is waiting for one; null if it was too late.
 */
export async function decideGrant(
  env: Env,
  id: string,
  who: { principal: string; parent: string | null },
  approve: boolean,
): Promise<{ grant: Grant; code: string | null } | null> {
  const code = approve ? randomToken("vtc_") : null;
  const hash = code ? await sha256Hex(code) : null;
  const grant = await env.DB.prepare(
    `UPDATE agent_grants SET status = ?1, principal = ?2, parent_id = ?3,
       code_hash = CASE kind WHEN 'code' THEN ?4 END,
       expires_at = CASE kind WHEN 'code' THEN ?5 ELSE ?6 END
     WHERE id = ?7 AND status = 'pending' AND expires_at > ?8 AND (principal IS NULL OR principal = ?2)
     RETURNING ${GRANT_COLUMNS}`,
  )
    .bind(approve ? "approved" : "denied", who.principal, who.parent, hash, after(AUTH_CODE_SECONDS), after(DEVICE_SECONDS), id, nowIso())
    .first<Grant>();
  return grant && { grant, code: grant.kind === "code" ? code : null };
}

// ---- collecting a token ----

export interface IssuedToken {
  token: string;
  principal: string;
  name: string;
}

/** A token is named after its request, so ending one by either id ends both. */
const tokenIdOf = (grantId: string) => `agt_${grantId.slice(4)}`;

/** Turns an approved request into a token, exactly once even when two calls race. */
async function issue(env: Env, grantId: string): Promise<IssuedToken | null> {
  const token = randomToken(AGENT_TOKEN_PREFIX);
  const now = nowIso();
  const [inserted] = await env.DB.batch<{ principal: string; name: string }>([
    env.DB.prepare(
      `INSERT INTO agent_tokens (id, secret_hash, principal, name, parent_id, created_at, expires_at)
       SELECT ?, ?, principal, client_name, parent_id, ?, ? FROM agent_grants WHERE id = ? AND status = 'approved' AND expires_at > ?
       RETURNING principal, name`,
    ).bind(tokenIdOf(grantId), await sha256Hex(token), now, after(AGENT_TOKEN_SECONDS), grantId, now),
    env.DB.prepare("UPDATE agent_grants SET status = 'used' WHERE id = ? AND status = 'approved'").bind(grantId),
  ]);
  const row = inserted.results[0];
  return row ? { token, ...row } : null;
}

export type DeviceResult = IssuedToken | "authorization_pending" | "slow_down" | "access_denied" | "expired_token" | "invalid_grant";

export async function redeemDevice(env: Env, deviceCode: string, clientId: string | null): Promise<DeviceResult> {
  const g = await env.DB.prepare(`SELECT ${GRANT_COLUMNS} FROM agent_grants WHERE device_hash = ? AND kind = 'device'`)
    .bind(await sha256Hex(deviceCode))
    .first<Grant>();
  if (!g || g.status === "used" || (clientId && g.client_id && clientId !== g.client_id)) return "invalid_grant";
  if (g.status === "denied") return "access_denied";
  if (g.expires_at <= nowIso()) return "expired_token";
  if (g.status === "approved") return (await issue(env, g.id)) ?? "invalid_grant";
  // Allow a second of jitter below the advertised interval.
  const now = Date.now();
  const polled = await env.DB.prepare("UPDATE agent_grants SET last_poll_ms = ? WHERE id = ? AND (last_poll_ms IS NULL OR last_poll_ms <= ?)")
    .bind(now, g.id, now - (POLL_SECONDS - 1) * 1000)
    .run();
  return polled.meta.changes ? "authorization_pending" : "slow_down";
}

/** The approved request behind an authorization code, for the caller to check before `redeemCode`. */
export const grantByCode = async (env: Env, code: string): Promise<Grant | null> =>
  env.DB.prepare(`SELECT ${GRANT_COLUMNS} FROM agent_grants WHERE code_hash = ? AND kind = 'code' AND status = 'approved' AND expires_at > ?`)
    .bind(await sha256Hex(code), nowIso())
    .first<Grant>();

export const redeemCode = (env: Env, g: Grant): Promise<IssuedToken | null> => issue(env, g.id);

// ---- tokens ----

export interface AgentToken {
  id: string;
  principal: string;
  name: string;
  created_at: string;
  expires_at: string;
  revoked_at: string | null;
}

/**
 * An agent token also dies with the token whose browser session approved it (see `Principal.parent`).
 * `bootstrap` is the current bootstrap token's id, so replacing that token ends what it approved.
 */
export const agentForToken = async (env: Env, token: string, bootstrap: string | null): Promise<AgentToken | null> =>
  env.DB.prepare(
    `SELECT a.id, a.principal, a.name, a.created_at, a.expires_at, a.revoked_at FROM agent_tokens a LEFT JOIN tokens p ON p.id = a.parent_id
     WHERE a.secret_hash = ? AND a.revoked_at IS NULL AND a.expires_at > ?
       AND (a.parent_id IS NULL OR a.parent_id = ? OR (p.id IS NOT NULL AND p.revoked_at IS NULL))`,
  )
    .bind(await sha256Hex(token), nowIso(), bootstrap)
    .first<AgentToken>();

/** Agent tokens, newest first: everyone's, or one person's working ones. */
export async function listAgents(env: Env, principal?: string): Promise<AgentToken[]> {
  const columns = "SELECT id, principal, name, created_at, expires_at, revoked_at FROM agent_tokens";
  const stmt =
    principal === undefined
      ? env.DB.prepare(`${columns} ORDER BY created_at DESC`)
      : env.DB.prepare(`${columns} WHERE principal = ? AND revoked_at IS NULL AND expires_at > ? ORDER BY created_at DESC`).bind(principal, nowIso());
  return (await stmt.all<AgentToken>()).results;
}

/** Approved requests whose agent hasn't collected its token yet. */
export const listWaiting = async (env: Env, principal: string): Promise<Grant[]> =>
  (
    await env.DB.prepare(`SELECT ${GRANT_COLUMNS} FROM agent_grants WHERE principal = ? AND status = 'approved' AND expires_at > ? ORDER BY created_at DESC`)
      .bind(principal, nowIso())
      .all<Grant>()
  ).results;

/** Takes back an approval, whether or not the agent has collected its token by now. */
export async function withdrawGrant(env: Env, id: string, principal: string): Promise<void> {
  await env.DB.prepare("UPDATE agent_grants SET status = 'denied' WHERE id = ? AND principal = ? AND status = 'approved'").bind(id, principal).run();
  await revokeAgent(env, tokenIdOf(id), principal);
}

/** Revokes one agent token, limited to `principal`'s own when given. */
export async function revokeAgent(env: Env, id: string, principal?: string): Promise<boolean> {
  const r = await env.DB.prepare("UPDATE agent_tokens SET revoked_at = ?1 WHERE id = ?2 AND revoked_at IS NULL AND (?3 IS NULL OR principal = ?3)")
    .bind(nowIso(), id, principal ?? null)
    .run();
  return r.meta.changes > 0;
}
