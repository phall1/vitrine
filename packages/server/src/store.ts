// Data access for artifacts, versions and blobs. All writes go through here.
import type { Env, Principal } from "./env";
import { ApiError, LIMITS, bad, contentTypeFor, newVersionId, notFound, nowIso, sha256Hex, validatePath } from "./util";

export type Visibility = "private" | "unlisted" | "public";
export const VISIBILITIES: Visibility[] = ["private", "unlisted", "public"];

export type FileEntry = { sha256: string; size: number; content_type: string };
export type FileMap = Record<string, FileEntry>;

export interface ArtifactRow {
  id: string;
  title: string;
  icon: string;
  owner: string;
  visibility: Visibility;
  live_version: string | null;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

export interface VersionRow {
  id: string;
  artifact_id: string;
  parent_version: string | null;
  label: string | null;
  created_at: string;
  created_by: string;
  files: string;
  total_size: number;
}

export interface Version {
  id: string;
  artifact_id: string;
  parent_version: string | null;
  label: string | null;
  created_at: string;
  created_by: string;
  total_size: number;
  files: FileMap;
}

export const toVersion = (r: VersionRow): Version => ({ ...r, files: JSON.parse(r.files) as FileMap });

export async function getArtifact(env: Env, id: string): Promise<ArtifactRow | null> {
  return env.DB.prepare("SELECT * FROM artifacts WHERE id = ? AND deleted_at IS NULL").bind(id).first<ArtifactRow>();
}

export async function getVersion(env: Env, artifactId: string, versionId: string): Promise<Version | null> {
  const row = await env.DB.prepare("SELECT * FROM versions WHERE id = ? AND artifact_id = ?")
    .bind(versionId, artifactId)
    .first<VersionRow>();
  return row ? toVersion(row) : null;
}

export function canView(a: ArtifactRow, auth: Principal | null): boolean {
  return a.visibility !== "private" || isOwner(a, auth);
}

export function isOwner(a: ArtifactRow, auth: Principal | null): boolean {
  return !!auth && (auth.principal === a.owner || auth.admin);
}

/** Loads an artifact the caller may view; private artifacts are indistinguishable from missing. */
export async function loadViewable(env: Env, id: string, auth: Principal | null): Promise<ArtifactRow> {
  const a = await getArtifact(env, id);
  if (!a || !canView(a, auth)) throw notFound();
  return a;
}

/** Loads an artifact the caller owns (or admin). */
export async function loadOwned(env: Env, id: string, auth: Principal): Promise<ArtifactRow> {
  const a = await getArtifact(env, id);
  if (!a || !canView(a, auth)) throw notFound();
  if (!isOwner(a, auth)) throw new ApiError(403, "forbidden", "only the owner can modify this artifact");
  return a;
}

/** Resolves "live" or a version id for an artifact. */
export async function resolveVersion(env: Env, a: ArtifactRow, version: string | undefined | null): Promise<Version> {
  const vid = !version || version === "live" ? a.live_version : version;
  const v = vid ? await getVersion(env, a.id, vid) : null;
  if (!v) throw notFound("version");
  return v;
}

export async function readBlob(env: Env, sha: string): Promise<R2ObjectBody> {
  const obj = await env.BLOBS.get(`blobs/${sha}`);
  if (!obj) throw new ApiError(500, "internal", `blob ${sha} missing from storage`);
  return obj;
}

export async function readText(env: Env, v: Version, path: string): Promise<string> {
  const f = v.files[path];
  if (!f) throw new ApiError(404, "not_found", `file ${path} not found in version ${v.id}`, { path });
  return (await readBlob(env, f.sha256)).text();
}

// ---- incoming files ----

export type InputFile = { path: string; bytes: Uint8Array; content_type?: string };
export type HashedFile = InputFile & { entry: FileEntry };

export async function hashFiles(files: InputFile[]): Promise<HashedFile[]> {
  if (files.length > LIMITS.maxFiles) throw tooLarge(`too many files (${files.length} > ${LIMITS.maxFiles})`);
  const seen = new Set<string>();
  const out: HashedFile[] = [];
  for (const f of files) {
    const path = validatePath(f.path);
    if (seen.has(path)) throw bad(`duplicate file path: ${path}`, { path });
    seen.add(path);
    if (f.bytes.byteLength > LIMITS.maxFileBytes) {
      throw tooLarge(`file ${path} is ${f.bytes.byteLength} bytes; limit is ${LIMITS.maxFileBytes}`, { path });
    }
    const entry = { sha256: await sha256Hex(f.bytes), size: f.bytes.byteLength, content_type: f.content_type ?? contentTypeFor(path) };
    out.push({ ...f, path, entry });
  }
  return out;
}

const tooLarge = (message: string, extra?: Record<string, unknown>) =>
  new ApiError(413, "payload_too_large", message, { limits: LIMITS, ...extra });

/** Checks whole-version invariants: index.html present, file count and total size limits. */
export function validateFileMap(files: FileMap): number {
  const paths = Object.keys(files);
  if (!files["index.html"]) throw new ApiError(400, "missing_index", "a version needs index.html at its root (only a HoloRune world sent alone does without): send one page as -F file=@page.html, or name it with -F index.html=@home.html (in JSON, path \"index.html\")");
  if (paths.length > LIMITS.maxFiles) throw tooLarge(`too many files (${paths.length} > ${LIMITS.maxFiles})`);
  const total = paths.reduce((n, p) => n + files[p].size, 0);
  if (total > LIMITS.maxVersionBytes) throw tooLarge(`version is ${total} bytes; limit is ${LIMITS.maxVersionBytes}`);
  return total;
}

/** Uploads blobs not already present. Content-addressed, so re-uploads are idempotent. */
export async function storeBlobs(env: Env, files: HashedFile[]): Promise<void> {
  await Promise.all(
    files.map(async (f) => {
      const key = `blobs/${f.entry.sha256}`;
      if (await env.BLOBS.head(key)) return;
      await env.BLOBS.put(key, f.bytes, { httpMetadata: { contentType: f.entry.content_type } });
    }),
  );
}

export function mergeFiles(base: FileMap, incoming: HashedFile[], mode: "patch" | "replace", remove: string[]): FileMap {
  const out: FileMap = mode === "patch" ? { ...base } : {};
  for (const f of incoming) out[f.path] = f.entry;
  for (const p of remove) {
    const path = validatePath(p);
    if (mode === "patch" && !base[path]) throw bad(`cannot remove ${path}: not in base version`, { path });
    delete out[path];
  }
  return out;
}

// ---- commits ----

export function validateTitle(t: unknown): string | undefined {
  if (t === undefined || t === null) return undefined;
  if (typeof t !== "string" || !t.trim()) throw bad("title must be a non-empty string");
  if (t.length > LIMITS.maxTitleLength) throw bad(`title too long (max ${LIMITS.maxTitleLength})`);
  return t.trim();
}

export function validateIcon(i: unknown): string | undefined {
  if (i === undefined || i === null) return undefined;
  if (typeof i !== "string" || !/^[a-z0-9][a-z0-9-]{0,31}$/i.test(i)) {
    throw bad("icon must be one short word (letters, digits, dashes; max 32 chars)");
  }
  return i.toLowerCase();
}

export function validateLabel(l: unknown): string | null {
  if (l === undefined || l === null) return null;
  if (typeof l !== "string" || l.length > LIMITS.maxLabelLength) throw bad(`label must be a string ≤ ${LIMITS.maxLabelLength} chars`);
  return l;
}

export function validateVisibility(v: unknown): Visibility | undefined {
  if (v === undefined || v === null) return undefined;
  if (!VISIBILITIES.includes(v as Visibility)) throw bad(`visibility must be one of ${VISIBILITIES.join(", ")}`);
  return v as Visibility;
}

export async function createArtifact(
  env: Env,
  p: { owner: string; title: string; icon: string; visibility: Visibility; files: HashedFile[]; label: string | null },
): Promise<{ artifact: ArtifactRow; version: Version }> {
  const map = mergeFiles({}, p.files, "replace", []);
  const total = validateFileMap(map);
  await storeBlobs(env, p.files);
  const id = crypto.randomUUID();
  const vid = newVersionId();
  const now = nowIso();
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO artifacts (id, title, icon, owner, visibility, live_version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).bind(id, p.title, p.icon, p.owner, p.visibility, vid, now, now),
    env.DB.prepare(
      "INSERT INTO versions (id, artifact_id, parent_version, label, created_at, created_by, files, total_size) VALUES (?, ?, NULL, ?, ?, ?, ?, ?)",
    ).bind(vid, id, p.label, now, p.owner, JSON.stringify(map), total),
  ]);
  const artifact = (await getArtifact(env, id))!;
  const version = (await getVersion(env, id, vid))!;
  return { artifact, version };
}

export function conflict(live: string | null): ApiError {
  return new ApiError(409, "conflict", `base_version is not the live version (live is ${live}); re-read and retry`, {
    live_version: live,
  });
}

export function requireBase(a: ArtifactRow, base: unknown): string {
  if (typeof base !== "string" || !base) {
    throw new ApiError(400, "base_version_required", `base_version is required: send base_version=${a.live_version} to build on the live version`, {
      live_version: a.live_version,
    });
  }
  if (base !== a.live_version) throw conflict(a.live_version);
  return base;
}

/**
 * Commits a new version on top of `base`, atomically checking that base is still live.
 * The guarded UPDATE runs first in a D1 transaction; the INSERT only fires if it won.
 */
export async function commitVersion(
  env: Env,
  p: {
    artifact: ArtifactRow;
    base: string;
    map: FileMap;
    blobs: HashedFile[];
    label: string | null;
    principal: string;
    title?: string;
  },
): Promise<{ artifact: ArtifactRow; version: Version }> {
  const total = validateFileMap(p.map);
  await storeBlobs(env, p.blobs);
  const vid = newVersionId();
  const now = nowIso();
  const id = p.artifact.id;
  const [upd] = await env.DB.batch([
    env.DB.prepare(
      "UPDATE artifacts SET live_version = ?, updated_at = ?, title = COALESCE(?, title) WHERE id = ? AND live_version = ? AND deleted_at IS NULL",
    ).bind(vid, now, p.title ?? null, id, p.base),
    env.DB.prepare(
      "INSERT INTO versions (id, artifact_id, parent_version, label, created_at, created_by, files, total_size) SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE (SELECT live_version FROM artifacts WHERE id = ?) = ?",
    ).bind(vid, id, p.base, p.label, now, p.principal, JSON.stringify(p.map), total, id, vid),
  ]);
  if (!upd.meta.changes) {
    const cur = await getArtifact(env, id);
    if (!cur) throw notFound();
    throw conflict(cur.live_version);
  }
  const artifact = (await getArtifact(env, id))!;
  const version = (await getVersion(env, id, vid))!;
  return { artifact, version };
}
