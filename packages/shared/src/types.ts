// Types mirroring SPEC.md "Data model" and "HTTP API" (all under /api/v1).
// Response shapes the spec leaves open are typed loosely; clients should use the
// helpers in ./normalize.ts rather than assuming one envelope.

export type Visibility = "private" | "unlisted" | "public";
export const VISIBILITIES: readonly Visibility[] = ["private", "unlisted", "public"];

export type Encoding = "utf8" | "base64";

export interface Urls {
  viewer?: string;
  raw?: string;
  [k: string]: string | undefined;
}

export interface Artifact {
  id: string;
  title: string;
  icon?: string | null;
  owner?: string;
  visibility: Visibility;
  live_version: string;
  created_at?: string;
  updated_at?: string;
  deleted_at?: string | null;
  urls?: Urls;
}

export interface FileMeta {
  sha256: string;
  size: number;
  content_type: string;
}

export interface Version {
  id: string;
  artifact_id?: string;
  parent_version?: string | null;
  label?: string | null;
  created_at?: string;
  files?: Record<string, FileMeta>;
}

export interface FileInput {
  path: string;
  content: string;
  encoding?: Encoding;
}

export interface CreateArtifactBody {
  title: string;
  icon?: string;
  files: FileInput[];
  label?: string;
}

export type PublishMode = "patch" | "replace";

export interface PublishVersionBody {
  base_version: string;
  files: FileInput[];
  mode: PublishMode;
  remove?: string[];
  title?: string;
  label?: string;
}

export interface TextEdit {
  old_text: string;
  new_text: string;
}

export interface EditBody {
  base_version: string;
  path?: string;
  edits: TextEdit[];
  label?: string;
}

export interface PatchArtifactBody {
  base_version: string;
  visibility?: Visibility;
  title?: string;
  icon?: string;
}

export interface RollbackBody {
  version: string;
  base_version: string;
  label?: string;
}

/** Response of create / publish / edit / rollback. Spec: "Returns artifact + version + urls". */
export interface PublishResponse {
  artifact?: Artifact;
  version?: Version;
  urls?: Urls;
  [k: string]: unknown;
}

export interface ListArtifactsQuery {
  query?: string;
  cursor?: string;
  limit?: number;
  scope?: "public";
}

export interface ApiErrorBody {
  error: string;
  message?: string;
  live_version?: string;
  [k: string]: unknown;
}

export const LIMITS = {
  maxFileBytes: 32 * 1024 * 1024,
  maxVersionBytes: 64 * 1024 * 1024,
  maxFiles: 256,
  maxKvValueBytes: 64 * 1024,
} as const;
