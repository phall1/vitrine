// Artifact runtime storage (window.vitrine.storage, /api/v1/artifacts/:id/kv, MCP kv_*, CLI kv).
// Two scopes per artifact:
//   shared — one namespace every viewer reads; owner and identified viewers write.
//   user   — one namespace per identified viewer (keyed by principal); anonymous viewers have none.
import type { Context, Hono } from "hono";
import type { AppEnv, Principal } from "./env";
import { type ArtifactRow, isOwner, loadViewable } from "./store";
import { ApiError, LIMITS, bad, jsonBody, nowIso } from "./util";

export type Scope = "shared" | "user";
export const SCOPES: Scope[] = ["shared", "user"];
/** Default scope everywhere (API, MCP, CLI, bridge): shared, so multi-visitor pages just work. */
export const DEFAULT_SCOPE: Scope = "shared";

export interface ViewerInfo {
  id: string | null;
  isOwner: boolean;
  canWrite: boolean;
}

/** What the storage bridge tells a page about its viewer. Any identified viewer may write. */
export function viewerInfo(a: ArtifactRow, auth: Principal | null): ViewerInfo {
  return { id: auth?.principal ?? null, isOwner: isOwner(a, auth), canWrite: !!auth };
}

export function parseScope(v: unknown): Scope {
  if (v === undefined || v === null || v === "") return DEFAULT_SCOPE;
  if (!SCOPES.includes(v as Scope)) throw bad('scope must be "shared" or "user"');
  return v as Scope;
}

function validateKey(k: string): string {
  if (!k || k.length > LIMITS.maxKvKeyLength || /[\u0000-\u001f]/.test(k)) {
    throw bad(`key must be 1..${LIMITS.maxKvKeyLength} chars without control characters`);
  }
  return k;
}

interface Namespace {
  artifact: ArtifactRow;
  scope: Scope;
  /** '' for shared, the viewer's principal for user scope. */
  ns: string;
}

/** Resolves the namespace a request addresses, enforcing view and write permission. */
async function namespace(c: Context<AppEnv>, write: boolean): Promise<Namespace> {
  const auth = c.get("auth");
  const artifact = await loadViewable(c.env, c.req.param("id")!, auth);
  const scope = parseScope(c.req.query("scope"));
  if (scope === "user") {
    if (!auth) {
      throw new ApiError(401, "unauthorized", "user-scoped storage needs an identified viewer (token, login, Tailscale or Access)");
    }
    return { artifact, scope, ns: auth.principal };
  }
  if (write && !auth) {
    throw new ApiError(403, "read_only", "anonymous viewers can read shared storage but not write it; sign in or send a bearer token");
  }
  return { artifact, scope, ns: "" };
}

async function assertRoomForKey(c: Context<AppEnv>, n: Namespace, key: string): Promise<void> {
  const count = await c.env.DB.prepare("SELECT count(*) AS n FROM storage WHERE artifact_id = ? AND principal = ? AND key != ?")
    .bind(n.artifact.id, n.ns, key)
    .first<{ n: number }>();
  if ((count?.n ?? 0) >= LIMITS.maxKvKeysPerArtifact) {
    throw new ApiError(413, "payload_too_large", `this ${n.scope} namespace already has ${LIMITS.maxKvKeysPerArtifact} keys`, {
      limits: LIMITS,
    });
  }
}

function parseDelta(v: unknown): number {
  if (v === undefined) return 1;
  if (typeof v !== "number" || !Number.isFinite(v)) throw bad("delta must be a finite number");
  return v;
}

export function registerStorageRoutes(api: Hono<AppEnv>): void {
  api.get("/artifacts/:id/kv", async (c) => {
    const n = await namespace(c, false);
    const prefix = c.req.query("prefix") ?? "";
    const { results } = await c.env.DB.prepare(
      "SELECT key, length(value) AS size, updated_at FROM storage WHERE artifact_id = ? AND principal = ? AND substr(key, 1, ?) = ? ORDER BY key LIMIT ?",
    )
      .bind(n.artifact.id, n.ns, prefix.length, prefix, LIMITS.maxKvKeysPerArtifact)
      .all();
    return c.json({ artifact_id: n.artifact.id, scope: n.scope, keys: results });
  });

  api.get("/artifacts/:id/kv/:key{.+}", async (c) => {
    const n = await namespace(c, false);
    const key = validateKey(c.req.param("key"));
    const row = await c.env.DB.prepare("SELECT value, updated_at FROM storage WHERE artifact_id = ? AND principal = ? AND key = ?")
      .bind(n.artifact.id, n.ns, key)
      .first<{ value: string; updated_at: string }>();
    if (!row) {
      // ?optional=1 lets browsers probe without a logged 404 (the storage bridge uses it).
      if (c.req.query("optional")) return c.json({ key, scope: n.scope, value: null, updated_at: null, found: false });
      throw new ApiError(404, "not_found", `key ${key} not found in ${n.scope} scope`, { key, scope: n.scope });
    }
    return c.json({ key, scope: n.scope, value: JSON.parse(row.value), updated_at: row.updated_at, found: true });
  });

  api.put("/artifacts/:id/kv/:key{.+}", async (c) => {
    const n = await namespace(c, true);
    const key = validateKey(c.req.param("key"));
    const body = await jsonBody(c);
    if (!("value" in body)) throw bad('body must be {"value": <any JSON>}');
    const value = JSON.stringify(body.value);
    if (new TextEncoder().encode(value).byteLength > LIMITS.maxKvValueBytes) {
      throw new ApiError(413, "payload_too_large", `value exceeds ${LIMITS.maxKvValueBytes} bytes`, { limits: LIMITS });
    }
    await assertRoomForKey(c, n, key);
    const updated_at = nowIso();
    await c.env.DB.prepare(
      "INSERT INTO storage (artifact_id, principal, key, value, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (artifact_id, principal, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
    )
      .bind(n.artifact.id, n.ns, key, value, updated_at)
      .run();
    return c.json({ key, scope: n.scope, value: body.value, updated_at });
  });

  // Atomic counter: one upsert; a missing key starts at 0. Body {"op": "incr", "delta"?: number}.
  api.post("/artifacts/:id/kv/:key{.+}", async (c) => {
    const n = await namespace(c, true);
    const key = validateKey(c.req.param("key"));
    const body = await jsonBody(c);
    if (body.op !== "incr") throw bad('body must be {"op": "incr", "delta"?: number}');
    const delta = parseDelta(body.delta);
    await assertRoomForKey(c, n, key);
    const updated_at = nowIso();
    const row = await c.env.DB.prepare(
      `INSERT INTO storage (artifact_id, principal, key, value, updated_at) VALUES (?1, ?2, ?3, ?4, ?5)
       ON CONFLICT (artifact_id, principal, key) DO UPDATE SET value = storage.value + ?6, updated_at = excluded.updated_at
       WHERE json_valid(storage.value) AND json_type(storage.value) IN ('integer', 'real')
       RETURNING value`,
    )
      .bind(n.artifact.id, n.ns, key, JSON.stringify(delta), updated_at, delta)
      .first<{ value: string | number }>();
    if (!row) throw new ApiError(409, "not_a_number", `key ${key} holds a non-number; incr needs a number or a missing key`, { key });
    return c.json({ key, scope: n.scope, value: Number(row.value), updated_at });
  });

  api.delete("/artifacts/:id/kv/:key{.+}", async (c) => {
    const n = await namespace(c, true);
    const key = validateKey(c.req.param("key"));
    const r = await c.env.DB.prepare("DELETE FROM storage WHERE artifact_id = ? AND principal = ? AND key = ?")
      .bind(n.artifact.id, n.ns, key)
      .run();
    return c.json({ deleted: r.meta.changes > 0, key, scope: n.scope });
  });
}
