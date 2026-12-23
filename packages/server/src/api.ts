// /api/v1 routes — the source of truth. CLI and MCP are thin clients over these.
import { Hono, type Context } from "hono";
import { listAgents, revokeAgent } from "./agents";
import { requireAdmin, requireAuth } from "./auth";
import { SANDBOX, appOrigin, artifactUrls, contentOrigin, mintBridgeNonce, signSegment } from "./content";
import type { AppEnv } from "./env";
import { AGENTS_MD, GUIDE_MD } from "./generated/assets";
import { htmlTitle } from "../../shared/src/html-title";
import { placeWorld } from "./holorune";
import { openapi } from "./openapi";
import { registerStorageRoutes, viewerInfo } from "./storage";
import {
  type ArtifactRow,
  type FileMap,
  type InputFile,
  type Version,
  type VersionRow,
  commitVersion,
  createArtifact,
  getVersion,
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
  jsonBody,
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
    return { path: String(path), bytes, content_type: parseContentType(content_type, i) };
  });
}

// RFC 9110 media type: token "/" token *( OWS ";" OWS token "=" ( token / quoted-string ) ). No CR/LF.
const TOKEN = "[!#$%&'*+.^_`|~0-9A-Za-z-]+";
const MEDIA_TYPE_RE = new RegExp(String.raw`^${TOKEN}/${TOKEN}(?:[ \t]*;[ \t]*${TOKEN}=(?:${TOKEN}|"(?:[\t !#-\[\]-~]|\\[\t !-~])*"))*$`);

/** Optional per-file content type: a strict media type or 400 invalid_content_type. */
export function parseContentType(v: unknown, index: number): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string" || v.length > 255 || !MEDIA_TYPE_RE.test(v)) {
    throw new ApiError(400, "invalid_content_type", `files[${index}].content_type must be a media type like "text/plain; charset=utf-8"`, {
      index,
    });
  }
  return v;
}

const META_FIELDS = new Set(["title", "icon", "label", "visibility", "base_version", "mode", "remove", "files", "file"]);

interface PublishBody {
  body: Record<string, unknown>;
  files: InputFile[];
  /** The only HTML file sent as "file", still under its filename; see placePage. */
  page?: InputFile;
}

/** Multipart: metadata as plain fields, files as file parts (`curl -F file=@page.html -F img/a.png=@a.png`). */
async function multipartBody(c: Context<AppEnv>): Promise<PublishBody> {
  const form = await c.req.formData();
  const body: Record<string, unknown> = {};
  const files: InputFile[] = [];
  const remove: string[] = [];
  const pages: InputFile[] = [];
  for (const [name, value] of form.entries()) {
    if (typeof value === "string") {
      if (name === "remove") remove.push(value);
      else if (META_FIELDS.has(name)) body[name] = value;
      continue;
    }
    const file = value as File;
    const input = { path: META_FIELDS.has(name) ? file.name : name, bytes: new Uint8Array(await file.arrayBuffer()) };
    files.push(input);
    if (name === "file" && /\.html?$/i.test(input.path)) pages.push(input);
  }
  if (remove.length) body.remove = remove;
  const page = pages.length === 1 && !files.some((f) => f.path === "index.html") ? pages[0] : undefined;
  return { body, files, page };
}

/** One HTML page sent as "file" is the entry point, whatever it is called, unless it updates a file of that name. */
function placePage({ page }: PublishBody, existing: FileMap = {}): void {
  if (page && !existing[page.path]) page.path = "index.html";
}

/** A world has no title of its own, so its file's name stands in. */
const fileTitle = (path: string) => path.split("/").pop()!.replace(/\.[^.]*$/, "").slice(0, LIMITS.maxTitleLength) || undefined;

async function readPublishBody(c: Context<AppEnv>, required: boolean): Promise<PublishBody> {
  const ct = c.req.header("content-type") ?? "";
  if (ct.startsWith("multipart/form-data")) return multipartBody(c);
  const body = await jsonBody(c, " (to upload a file as it is, use multipart: curl -F file=@page.html)");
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

const truthy = (v: string | undefined) => v === "1" || v === "true" || v === "yes";

/** Compact version for write responses; the full file manifest only with ?verbose=1. */
export function versionSummary(v: Version) {
  return {
    id: v.id,
    parent_version: v.parent_version,
    label: v.label,
    created_at: v.created_at,
    created_by: v.created_by,
    file_count: Object.keys(v.files).length,
    total_size: v.total_size,
  };
}

/** `{artifact, version, urls}`; urls appear once, at the top level. */
async function publishResult(c: Context<AppEnv>, r: { artifact: ArtifactRow; version: Version }, status: 200 | 201 = 200) {
  const { urls, ...artifact } = await artifactJson(c, r.artifact);
  const version = truthy(c.req.query("verbose")) ? r.version : versionSummary(r.version);
  return c.json({ artifact, version, urls }, status);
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

api.get("/openapi.json", (c) => c.json(openapi(appOrigin(c))));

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

/** The short agent page (with {{ORIGIN}} unfilled), every topic ("all"), or one section by slug (prefix match allowed). */
export function guideText(topic?: string | null): string {
  if (!topic) return AGENTS_MD;
  if (topic === "all") return GUIDE_MD;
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
  const text = guideText(c.req.query("topic")).replaceAll("{{ORIGIN}}", appOrigin(c));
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
  return c.json({ tokens: results, agents: await listAgents(c.env) });
});

api.delete("/tokens/:tid", async (c) => {
  requireAdmin(c);
  const r = await c.env.DB.prepare("UPDATE tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL")
    .bind(nowIso(), c.req.param("tid"))
    .run();
  if (!r.meta.changes && !(await revokeAgent(c.env, c.req.param("tid")))) throw notFound("token");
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
    let cur: unknown;
    try {
      cur = JSON.parse(new TextDecoder().decode(b64urlDecode(cursor)));
    } catch {
      throw bad("invalid cursor");
    }
    if (!Array.isArray(cur) || cur.length !== 2 || cur.some((x) => typeof x !== "string")) throw bad("invalid cursor");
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
  const sent = await readPublishBody(c, true);
  placePage(sent);
  const { body, files } = sent;
  const world = files[0]?.path;
  const isWorld = placeWorld(files);
  const r = await createArtifact(c.env, {
    owner: auth.principal,
    title: validateTitle(body.title) ?? (isWorld ? fileTitle(world!) : undefined) ?? htmlTitle(files.find((f) => f.path === "index.html")?.bytes, LIMITS.maxTitleLength) ?? "Untitled",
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

// Everything the /app viewer needs to frame one artifact version: the (signed, when private)
// content URL, a fresh storage-bridge nonce, viewer identity for the bridge, and the version list.
api.get("/artifacts/:id/viewer", async (c) => {
  const auth = c.get("auth");
  const a = await loadViewable(c.env, c.req.param("id"), auth);
  const vid = c.req.query("version") || a.live_version;
  const v = vid ? await getVersion(c.env, a.id, vid) : null;
  if (!v) throw new ApiError(404, "not_found", "that version does not belong to this artifact");
  const seg = a.visibility === "private" ? await signSegment(c.env, a.id, v.id) : v.id;
  const src = `${contentOrigin(c)}/a/${a.id}/${seg}/`;
  const { results: versions } = await c.env.DB.prepare(
    "SELECT id, label, created_at FROM versions WHERE artifact_id = ? ORDER BY rowid DESC LIMIT 100",
  )
    .bind(a.id)
    .all<{ id: string; label: string | null; created_at: string }>();
  return c.json({
    artifact: {
      id: a.id,
      title: a.title,
      icon: a.icon,
      owner: a.owner,
      visibility: a.visibility,
      live_version: a.live_version,
      created_at: a.created_at,
      updated_at: a.updated_at,
    },
    version: { id: v.id, label: v.label, created_at: v.created_at },
    versions,
    src,
    sandbox: SANDBOX,
    viewer: viewerInfo(a, auth),
    vn: await mintBridgeNonce(c.env, a.id, v.id),
    urls: { viewer: `${appOrigin(c)}/v/${a.id}`, raw: src },
  });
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
  const sent = await readPublishBody(c, false);
  const { body, files } = sent;
  const base = requireBase(a, body.base_version);
  const mode = body.mode ?? "patch";
  if (mode !== "patch" && mode !== "replace") throw bad('mode must be "patch" or "replace"');
  const remove = strList(body.remove, "remove").map(validatePath);
  if (!files.length && !remove.length && mode === "patch") throw bad("nothing to publish: give files and/or remove");
  const baseVersion = await resolveVersion(c.env, a, base);
  const existing = mode === "patch" ? baseVersion.files : {};
  placePage(sent, existing);
  // A world replaces world.json and its page, so removing either in the same call is already done.
  const kept = Object.fromEntries(Object.entries(existing).filter(([path]) => !remove.includes(path)));
  const isWorld = placeWorld(files, kept);
  const hashed = await hashFiles(files);
  const r = await commitVersion(c.env, {
    artifact: a,
    base,
    map: mergeFiles(baseVersion.files, hashed, mode, isWorld ? remove.filter((path) => !files.some((f) => f.path === path)) : remove),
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
  // base_version is advisory here: checked when given; otherwise the current live version is the base.
  const base = body.base_version == null ? a.live_version! : requireBase(a, body.base_version);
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

// ---- storage (KV) ----

registerStorageRoutes(api);

api.all("*", () => {
  throw new ApiError(404, "not_found", "no such API route; GET /api/v1 explains how to use this server, /api/v1/openapi.json lists every route");
});

