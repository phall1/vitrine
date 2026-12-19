// /api/v1 routes — the source of truth. CLI and MCP are thin clients over these.
import { Hono, type Context } from "hono";
import { requireAdmin, requireAuth } from "./auth";
import { artifactUrls } from "./content";
import type { AppEnv } from "./env";
import { GUIDE_MD } from "./generated/assets";
import { openapi } from "./openapi";
import {
  type ArtifactRow,
  type InputFile,
  type Version,
  type VersionRow,
  commitVersion,
  createArtifact,
  hashFiles,
  isOwner,
  loadOwned,
  loadViewable,
  mergeFiles,
  readBlob,
  readText,
  requireBase,
  resolveVersion,
  validateIcon,
  validateLabel,
  validateTitle,
  validateVisibility,
  conflict,
} from "./store";
import {
  ApiError,
  LIMITS,
  applyEdits,
  b64Decode,
  bad,
  b64urlDecode,
  b64urlEncode,
  notFound,
  nowIso,
  randomToken,
  sha256Hex,
  ulid,
  validatePath,
  type Edit,
} from "./util";

export const SERVER_VERSION = "0.1.0";

export const api = new Hono<AppEnv>();

// ---- helpers ----

async function jsonBody(c: Context<AppEnv>): Promise<Record<string, unknown>> {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    throw bad("request body must be valid JSON");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw bad("request body must be a JSON object");
  return body as Record<string, unknown>;
}

function parseJsonFiles(files: unknown, required: boolean): InputFile[] {
  if (files === undefined && !required) return [];
  if (!Array.isArray(files)) throw bad("files must be an array of {path, content, encoding?}");
  return files.map((f, i) => {
    if (!f || typeof f !== "object") throw bad(`files[${i}] must be an object`);
    const { path, content, encoding = "utf8", content_type } = f as Record<string, unknown>;
    if (typeof content !== "string") throw bad(`files[${i}].content must be a string`, { index: i });
    if (encoding !== "utf8" && encoding !== "base64") throw bad(`files[${i}].encoding must be "utf8" or "base64"`);
    let bytes: Uint8Array;
    try {
      bytes = encoding === "base64" ? b64Decode(content) : new TextEncoder().encode(content);
    } catch {
      throw bad(`files[${i}].content is not valid base64`, { index: i });
    }
    return { path: String(path), bytes, content_type: typeof content_type === "string" ? content_type : undefined };
  });
}

const META_FIELDS = new Set(["title", "icon", "label", "visibility", "base_version", "mode", "remove", "files", "file"]);

/** Multipart: metadata as plain fields; each file part's path is its field name, or its filename for fields "files"/"file". */
async function multipartBody(c: Context<AppEnv>): Promise<{ body: Record<string, unknown>; files: InputFile[] }> {
  const form = await c.req.formData();
  const body: Record<string, unknown> = {};
  const files: InputFile[] = [];
  const remove: string[] = [];
  for (const [name, value] of form.entries()) {
    if (typeof value === "string") {
      if (name === "remove") remove.push(value);
      else if (META_FIELDS.has(name)) body[name] = value;
      continue;
    }
    const file = value as File;
    const path = META_FIELDS.has(name) ? file.name : name;
    files.push({ path, bytes: new Uint8Array(await file.arrayBuffer()) });
  }
  if (remove.length) body.remove = remove;
  return { body, files };
}

async function readPublishBody(c: Context<AppEnv>, required: boolean) {
  const ct = c.req.header("content-type") ?? "";
  if (ct.startsWith("multipart/form-data")) return multipartBody(c);
  const body = await jsonBody(c);
  return { body, files: parseJsonFiles(body.files, required) };
}

async function artifactJson(c: Context<AppEnv>, a: ArtifactRow) {
  const auth = c.get("auth");
  return {
    id: a.id,
    title: a.title,
    icon: a.icon,
    owner: a.owner,
    visibility: a.visibility,
    live_version: a.live_version,
    created_at: a.created_at,
    updated_at: a.updated_at,
    urls: await artifactUrls(c, a, { sign: isOwner(a, auth) }),
  };
}

async function publishResult(c: Context<AppEnv>, r: { artifact: ArtifactRow; version: Version }, status: 200 | 201 = 200) {
  const artifact = await artifactJson(c, r.artifact);
  return c.json({ artifact, version: r.version, urls: artifact.urls }, status);
}

function strList(v: unknown, name: string): string[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) throw bad(`${name} must be an array of strings`);
  return v as string[];
}

// ---- meta ----

api.get("/health", (c) => c.json({ ok: true, version: SERVER_VERSION }));

api.get("/whoami", (c) => {
  const auth = requireAuth(c);
  return c.json({ principal: auth.principal, via: auth.via, admin: auth.admin });
});

api.get("/openapi.json", (c) => c.json(openapi(new URL(c.req.url).origin)));

export type GuideTopic = { slug: string; title: string; body: string };

export function guideTopics(): GuideTopic[] {
  return GUIDE_MD.split(/^## /m)
    .slice(1)
    .map((chunk) => {
      const title = chunk.slice(0, chunk.indexOf("\n")).trim();
      const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
      return { slug, title, body: `## ${chunk.trim()}\n` };
    });
}

/** Full guide, or a single section by slug (prefix match allowed). */
export function guideText(topic?: string | null): string {
  if (!topic) return GUIDE_MD;
  const t = topic.toLowerCase();
  const found = guideTopics().find((s) => s.slug === t) ?? guideTopics().find((s) => s.slug.startsWith(t));
  if (!found) {
    throw new ApiError(404, "unknown_topic", `unknown guide topic ${JSON.stringify(topic)}`, {
      topics: guideTopics().map((s) => s.slug),
    });
  }
  return found.body;
}

api.get("/guide", (c) => {
  const text = guideText(c.req.query("topic"));
  if (c.req.query("format") === "json") return c.json({ topics: guideTopics().map((s) => s.slug), text });
  return c.body(text, 200, { "Content-Type": "text/markdown; charset=utf-8" });
});

// ---- tokens (admin) ----

api.post("/tokens", async (c) => {
  const auth = requireAdmin(c);
  const body = await jsonBody(c);
  const name = body.name;
  if (typeof name !== "string" || !name.trim() || name.length > 100) throw bad("name is required (≤100 chars)");
  const principal = body.principal ?? auth.principal;
  if (typeof principal !== "string" || !/^[\w.@+-]{1,128}$/.test(principal)) throw bad("principal must match [\\w.@+-]{1,128}");
  const secret = randomToken("vt_");
  const id = `tok_${ulid()}`;
  const created_at = nowIso();
  await c.env.DB.prepare("INSERT INTO tokens (id, secret_hash, principal, name, created_at) VALUES (?, ?, ?, ?, ?)")
    .bind(id, await sha256Hex(secret), principal, name.trim(), created_at)
    .run();
  return c.json({ id, token: secret, principal, name: name.trim(), created_at }, 201);
});

api.get("/tokens", async (c) => {
  requireAdmin(c);
  const { results } = await c.env.DB.prepare(
    "SELECT id, principal, name, created_at, revoked_at FROM tokens ORDER BY created_at DESC",
  ).all();
  return c.json({ tokens: results });
});

api.delete("/tokens/:tid", async (c) => {
  requireAdmin(c);
  const r = await c.env.DB.prepare("UPDATE tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL")
    .bind(nowIso(), c.req.param("tid"))
    .run();
  if (!r.meta.changes) throw notFound("token");
  return c.json({ revoked: true, id: c.req.param("tid") });
});

// ---- artifacts ----

api.get("/artifacts", async (c) => {
  const scope = c.req.query("scope") ?? "mine";
  if (scope !== "mine" && scope !== "public") throw bad('scope must be "mine" or "public"');
  const limit = Math.min(Math.max(Number(c.req.query("limit") ?? 50) || 50, 1), 200);
  const query = c.req.query("query")?.trim();
  const where: string[] = ["deleted_at IS NULL"];
  const binds: unknown[] = [];
  if (scope === "mine") {
    where.push("owner = ?");
    binds.push(requireAuth(c).principal);
  } else {
    where.push("visibility = 'public'");
  }
  if (query) {
    where.push("title LIKE ? ESCAPE '\\'");
    binds.push(`%${query.replace(/[\\%_]/g, (m) => `\\${m}`)}%`);
  }
  const cursor = c.req.query("cursor");
  if (cursor) {
    let cur: [string, string];
    try {
      cur = JSON.parse(new TextDecoder().decode(b64urlDecode(cursor)));
    } catch {
      throw bad("invalid cursor");
    }
    where.push("(updated_at < ? OR (updated_at = ? AND id < ?))");
    binds.push(cur[0], cur[0], cur[1]);
  }
  const { results } = await c.env.DB.prepare(
    `SELECT * FROM artifacts WHERE ${where.join(" AND ")} ORDER BY updated_at DESC, id DESC LIMIT ?`,
  )
    .bind(...binds, limit + 1)
    .all<ArtifactRow>();
  const page = results.slice(0, limit);
  const last = page[page.length - 1];
  const next_cursor =
    results.length > limit && last ? b64urlEncode(new TextEncoder().encode(JSON.stringify([last.updated_at, last.id]))) : null;
  return c.json({ artifacts: await Promise.all(page.map((a) => artifactJson(c, a))), next_cursor });
});

api.post("/artifacts", async (c) => {
  const auth = requireAuth(c);
  const { body, files } = await readPublishBody(c, true);
  const r = await createArtifact(c.env, {
    owner: auth.principal,
    title: validateTitle(body.title) ?? "Untitled",
    icon: validateIcon(body.icon) ?? "page",
    visibility: validateVisibility(body.visibility) ?? "private",
    label: validateLabel(body.label),
    files: await hashFiles(files),
  });
  return publishResult(c, r, 201);
});

api.get("/artifacts/:id", async (c) => {
  const a = await loadViewable(c.env, c.req.param("id"), c.get("auth"));
  return c.json(await artifactJson(c, a));
});

api.patch("/artifacts/:id", async (c) => {
  const auth = requireAuth(c);
  const a = await loadOwned(c.env, c.req.param("id"), auth);
  const body = await jsonBody(c);
  // base_version is optional for metadata-only changes; when given it is checked like a publish.
  const base = body.base_version ?? null;
  if (base !== null && base !== a.live_version) throw conflict(a.live_version);
  const title = validateTitle(body.title);
  const icon = validateIcon(body.icon);
  const visibility = validateVisibility(body.visibility);
  const r = await c.env.DB.prepare(
    "UPDATE artifacts SET title = COALESCE(?, title), icon = COALESCE(?, icon), visibility = COALESCE(?, visibility), updated_at = ? WHERE id = ? AND (? IS NULL OR live_version = ?) AND deleted_at IS NULL",
  )
    .bind(title ?? null, icon ?? null, visibility ?? null, nowIso(), a.id, base, base)
    .run();
  if (!r.meta.changes) throw conflict((await loadViewable(c.env, a.id, auth)).live_version);
  return c.json(await artifactJson(c, await loadViewable(c.env, a.id, auth)));
});

api.delete("/artifacts/:id", async (c) => {
  const auth = requireAuth(c);
  const a = await loadOwned(c.env, c.req.param("id"), auth);
  const now = nowIso();
  await c.env.DB.prepare("UPDATE artifacts SET deleted_at = ?, updated_at = ? WHERE id = ?").bind(now, now, a.id).run();
  return c.json({ deleted: true, id: a.id });
});

// ---- files ----

api.get("/artifacts/:id/files", async (c) => {
  const a = await loadViewable(c.env, c.req.param("id"), c.get("auth"));
  const v = await resolveVersion(c.env, a, c.req.query("version"));
  return c.json({ artifact_id: a.id, version: v.id, files: v.files });
});

api.get("/artifacts/:id/files/*", async (c) => {
  const a = await loadViewable(c.env, c.req.param("id"), c.get("auth"));
  const v = await resolveVersion(c.env, a, c.req.query("version"));
  const prefix = `/api/v1/artifacts/${a.id}/files/`;
  const rawPath = new URL(c.req.url).pathname.slice(prefix.length);
  const path = validatePath(rawPath.split("/").map(decodeURIComponent).join("/"));
  const f = v.files[path];
  if (!f) throw new ApiError(404, "not_found", `file ${path} not found in version ${v.id}`, { path });
  const obj = await readBlob(c.env, f.sha256);
  return new Response(obj.body, {
    headers: {
      "Content-Type": f.content_type,
      "Content-Length": String(f.size),
      "X-Vitrine-Version": v.id,
      ETag: `"${f.sha256}"`,
      // Raw agent content on the app origin: never let a browser render it actively.
      "Content-Security-Policy": "sandbox; default-src 'none'",
      "X-Content-Type-Options": "nosniff",
      "Content-Disposition": "attachment",
    },
  });
});

// ---- versions ----

api.get("/artifacts/:id/versions", async (c) => {
  const a = await loadViewable(c.env, c.req.param("id"), c.get("auth"));
  const { results } = await c.env.DB.prepare(
    "SELECT id, artifact_id, parent_version, label, created_at, created_by, total_size, files FROM versions WHERE artifact_id = ? ORDER BY rowid DESC",
  )
    .bind(a.id)
    .all<VersionRow>();
  const versions = results.map(({ files, ...r }) => ({ ...r, file_count: Object.keys(JSON.parse(files)).length }));
  return c.json({ artifact_id: a.id, live_version: a.live_version, versions });
});

api.get("/artifacts/:id/versions/:vid", async (c) => {
  const a = await loadViewable(c.env, c.req.param("id"), c.get("auth"));
  return c.json(await resolveVersion(c.env, a, c.req.param("vid")));
});

api.post("/artifacts/:id/versions", async (c) => {
  const auth = requireAuth(c);
  const a = await loadOwned(c.env, c.req.param("id"), auth);
  const { body, files } = await readPublishBody(c, false);
  const base = requireBase(a, body.base_version);
  const mode = body.mode ?? "patch";
  if (mode !== "patch" && mode !== "replace") throw bad('mode must be "patch" or "replace"');
  const remove = strList(body.remove, "remove");
  if (!files.length && !remove.length && mode === "patch") throw bad("nothing to publish: give files and/or remove");
  const baseVersion = await resolveVersion(c.env, a, base);
  const hashed = await hashFiles(files);
  const r = await commitVersion(c.env, {
    artifact: a,
    base,
    map: mergeFiles(baseVersion.files, hashed, mode, remove),
    blobs: hashed,
    label: validateLabel(body.label),
    principal: auth.principal,
    title: validateTitle(body.title),
  });
  return publishResult(c, r, 201);
});

api.post("/artifacts/:id/edits", async (c) => {
  const auth = requireAuth(c);
  const a = await loadOwned(c.env, c.req.param("id"), auth);
  const body = await jsonBody(c);
  const base = requireBase(a, body.base_version);
  const path = validatePath(body.path ?? "index.html");
  const edits = body.edits;
  if (!Array.isArray(edits) || edits.length === 0) throw bad("edits must be a non-empty array of {old_text, new_text}");
  if (edits.length > LIMITS.maxEditsPerRequest) throw bad(`at most ${LIMITS.maxEditsPerRequest} edits per request`);
  edits.forEach((e, i) => {
    if (!e || typeof e.old_text !== "string" || typeof e.new_text !== "string" || e.old_text === "") {
      throw bad(`edits[${i}] must be {old_text: non-empty string, new_text: string}`, { index: i });
    }
  });
  const baseVersion = await resolveVersion(c.env, a, base);
  const result = applyEdits(await readText(c.env, baseVersion, path), edits as Edit[]);
  if (!result.ok) {
    const what = result.reason === "not_found" ? "matched nothing" : `matched ${result.matches} times`;
    throw new ApiError(
      422,
      "edit_failed",
      `edit ${result.index} old_text ${what} in ${path} (each old_text must match exactly once, after earlier edits apply); nothing was changed`,
      { index: result.index, reason: result.reason, matches: result.matches, path },
    );
  }
  const hashed = await hashFiles([{ path, bytes: new TextEncoder().encode(result.text), content_type: baseVersion.files[path].content_type }]);
  const r = await commitVersion(c.env, {
    artifact: a,
    base,
    map: mergeFiles(baseVersion.files, hashed, "patch", []),
    blobs: hashed,
    label: validateLabel(body.label),
    principal: auth.principal,
  });
  return publishResult(c, r, 201);
});

api.post("/artifacts/:id/rollback", async (c) => {
  const auth = requireAuth(c);
  const a = await loadOwned(c.env, c.req.param("id"), auth);
  const body = await jsonBody(c);
  const base = requireBase(a, body.base_version);
  if (typeof body.version !== "string") throw bad("version is required");
  const target = await resolveVersion(c.env, a, body.version);
  const r = await commitVersion(c.env, {
    artifact: a,
    base,
    map: target.files,
    blobs: [],
    label: validateLabel(body.label) ?? `rollback to ${target.id}`,
    principal: auth.principal,
  });
  return publishResult(c, r, 201);
});

// ---- KV ----

function validateKey(k: string): string {
  if (!k || k.length > LIMITS.maxKvKeyLength || /[\u0000-\u001f]/.test(k)) {
    throw bad(`key must be 1..${LIMITS.maxKvKeyLength} chars without control characters`);
  }
  return k;
}

async function kvOwned(c: Context<AppEnv>): Promise<ArtifactRow> {
  const auth = c.get("auth");
  const a = await loadViewable(c.env, c.req.param("id")!, auth);
  if (!auth) throw new ApiError(401, "unauthorized", "writing KV requires authentication as the artifact owner");
  if (!isOwner(a, auth)) throw new ApiError(403, "forbidden", "KV is read-only for non-owners");
  return a;
}

api.get("/artifacts/:id/kv", async (c) => {
  const a = await loadViewable(c.env, c.req.param("id"), c.get("auth"));
  const prefix = c.req.query("prefix") ?? "";
  const { results } = await c.env.DB.prepare(
    "SELECT key, length(value) AS size, updated_at FROM kv WHERE artifact_id = ? AND substr(key, 1, ?) = ? ORDER BY key LIMIT ?",
  )
    .bind(a.id, prefix.length, prefix, LIMITS.maxKvKeysPerArtifact)
    .all();
  return c.json({ artifact_id: a.id, keys: results });
});

api.get("/artifacts/:id/kv/:key{.+}", async (c) => {
  const a = await loadViewable(c.env, c.req.param("id"), c.get("auth"));
  const key = validateKey(c.req.param("key"));
  const row = await c.env.DB.prepare("SELECT value, updated_at FROM kv WHERE artifact_id = ? AND key = ?")
    .bind(a.id, key)
    .first<{ value: string; updated_at: string }>();
  if (!row) {
    // ?optional=1 lets browsers probe without a logged 404 (the storage bridge uses it).
    if (c.req.query("optional")) return c.json({ key, value: null, updated_at: null, found: false });
    throw new ApiError(404, "not_found", `key ${key} not found`, { key });
  }
  return c.json({ key, value: JSON.parse(row.value), updated_at: row.updated_at, found: true });
});

api.put("/artifacts/:id/kv/:key{.+}", async (c) => {
  const a = await kvOwned(c);
  const key = validateKey(c.req.param("key"));
  const body = await jsonBody(c);
  if (!("value" in body)) throw bad('body must be {"value": <any JSON>}');
  const value = JSON.stringify(body.value);
  if (new TextEncoder().encode(value).byteLength > LIMITS.maxKvValueBytes) {
    throw new ApiError(413, "payload_too_large", `value exceeds ${LIMITS.maxKvValueBytes} bytes`, { limits: LIMITS });
  }
  const count = await c.env.DB.prepare("SELECT count(*) AS n FROM kv WHERE artifact_id = ? AND key != ?")
    .bind(a.id, key)
    .first<{ n: number }>();
  if ((count?.n ?? 0) >= LIMITS.maxKvKeysPerArtifact) {
    throw new ApiError(413, "payload_too_large", `artifact already has ${LIMITS.maxKvKeysPerArtifact} keys`);
  }
  const updated_at = nowIso();
  await c.env.DB.prepare(
    "INSERT INTO kv (artifact_id, key, value, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (artifact_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
  )
    .bind(a.id, key, value, updated_at)
    .run();
  return c.json({ key, value: body.value, updated_at });
});

api.delete("/artifacts/:id/kv/:key{.+}", async (c) => {
  const a = await kvOwned(c);
  const key = validateKey(c.req.param("key"));
  const r = await c.env.DB.prepare("DELETE FROM kv WHERE artifact_id = ? AND key = ?").bind(a.id, key).run();
  return c.json({ deleted: r.meta.changes > 0, key });
});

api.all("*", () => {
  throw new ApiError(404, "not_found", "no such API route; see /api/v1/openapi.json");
});

