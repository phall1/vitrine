// Types mirroring SPEC.md "Data model" and "HTTP API" (all under /api/v1).
// Response shapes the spec leaves open are typed loosely; clients should use the
// helpers in ./normalize.ts rather than assuming one envelope.

export type Visibility = "private" | "unlisted" | "public";
export const VISIBILITIES: readonly Visibility[] = ["private", "unlisted", "public"];

export type Encoding = "utf8" | "base64";

/** Server-provided URLs. They use the server's public origin, which may differ from the API URL called. */
export interface Urls {
  /** The page to give the user. */
  viewer?: string;
  /** Raw content of the live version (404 for private artifacts: use preview). */
  live?: string;
  /** Raw content pinned to the live version. */
  version?: string;
  /** Signed raw content URL (owner, private artifacts, 12h). */
  preview?: string;
  api?: string;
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
  /** Compact write responses carry file_count; verbose ones (and GET version) carry files. */
  file_count?: number;
  total_size?: number;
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
  visibility?: Visibility;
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
  /** Optional (advisory): checked against live_version when given. */
  base_version?: string;
  visibility?: Visibility;
  title?: string;
  icon?: string;
}

export interface RollbackBody {
  version: string;
  /** Optional (advisory): checked against live_version when given. */
  base_version?: string;
  label?: string;
}

/** Response of create / publish / edit / rollback: `{artifact, version, urls}`, urls at the top level only. */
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

/** Storage scope: shared (one namespace per artifact) or user (the caller's own namespace). */
export type StorageScope = "shared" | "user";
export const STORAGE_SCOPES: readonly StorageScope[] = ["shared", "user"];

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

/** A request for access, waiting for a person (RFC 8628). */
export interface AccessRequest {
  device_code: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete: string;
  expires_in: number;
  interval: number;
}

export interface AccessGranted {
  access_token: string;
  expires_in: number;
  principal: string;
  name: string;
}
