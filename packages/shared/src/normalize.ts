// Tolerant readers for response envelopes. The spec fixes field names but not
// every envelope (e.g. list endpoints may return a bare array or {items}).
import type { Artifact, Urls, Version } from "./types";

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

/** Extract an array from `[...]`, `{<key>: [...]}`, `{items: [...]}` or `{data: [...]}`. */
export function listOf<T>(res: unknown, key: string): T[] {
  if (Array.isArray(res)) return res as T[];
  if (!isObj(res)) return [];
  for (const k of [key, "items", "data", "results"]) {
    if (Array.isArray(res[k])) return res[k] as T[];
  }
  return [];
}

export function nextCursor(res: unknown): string | undefined {
  if (!isObj(res)) return undefined;
  const c = res.next_cursor ?? res.cursor ?? res.next;
  return typeof c === "string" && c ? c : undefined;
}

/** The artifact inside a response that is either `{artifact, ...}` or the artifact itself. */
export function artifactOf(res: unknown): Artifact | undefined {
  if (!isObj(res)) return undefined;
  if (isObj(res.artifact)) return res.artifact as unknown as Artifact;
  if (typeof res.id === "string") return res as unknown as Artifact;
  return undefined;
}

/** The version id a write produced (or the artifact's live version). */
export function versionIdOf(res: unknown): string | undefined {
  if (!isObj(res)) return undefined;
  const v = res.version;
  if (isObj(v) && typeof v.id === "string") return v.id;
  if (typeof v === "string") return v;
  if (typeof res.version_id === "string") return res.version_id;
  if (typeof res.live_version === "string") return res.live_version;
  return artifactOf(res)?.live_version;
}

export function versionOf(res: unknown): Version | undefined {
  if (isObj(res) && isObj(res.version)) return res.version as unknown as Version;
  return undefined;
}

/**
 * Server-provided URLs: top-level `urls` (write responses) or the artifact's own `urls` (GET).
 * Never synthesized: the server's public origin may differ from the API URL the client called.
 */
export function urlsOf(res: unknown): Urls {
  if (!isObj(res)) return {};
  if (isObj(res.urls)) return res.urls as Urls;
  const art = artifactOf(res);
  return isObj(art?.urls) ? (art.urls as Urls) : {};
}
