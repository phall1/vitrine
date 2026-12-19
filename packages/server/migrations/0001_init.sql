-- vitrine initial schema. Statements are idempotent so the worker can self-apply
-- them on startup (local target) and alchemy/wrangler can apply them too; both
-- record progress in the standard d1_migrations table.
CREATE TABLE IF NOT EXISTS artifacts (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  icon TEXT NOT NULL DEFAULT 'page',
  owner TEXT NOT NULL,
  visibility TEXT NOT NULL DEFAULT 'private' CHECK (visibility IN ('private', 'unlisted', 'public')),
  live_version TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT
);
CREATE INDEX IF NOT EXISTS artifacts_owner_updated ON artifacts (owner, updated_at DESC);
CREATE INDEX IF NOT EXISTS artifacts_visibility_updated ON artifacts (visibility, updated_at DESC);

CREATE TABLE IF NOT EXISTS versions (
  id TEXT PRIMARY KEY,
  artifact_id TEXT NOT NULL,
  parent_version TEXT,
  label TEXT,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  files TEXT NOT NULL,
  total_size INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS versions_artifact ON versions (artifact_id);

CREATE TABLE IF NOT EXISTS tokens (
  id TEXT PRIMARY KEY,
  secret_hash TEXT NOT NULL UNIQUE,
  principal TEXT NOT NULL,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  revoked_at TEXT
);

CREATE TABLE IF NOT EXISTS kv (
  artifact_id TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (artifact_id, key)
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
