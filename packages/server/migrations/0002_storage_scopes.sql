-- Artifact storage gets two scopes: shared (principal = '') and per-viewer user scope
-- (principal = the viewer's principal). Existing per-artifact KV rows become shared keys.
-- Idempotent, like 0001.
CREATE TABLE IF NOT EXISTS storage (
  artifact_id TEXT NOT NULL,
  principal TEXT NOT NULL DEFAULT '',
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (artifact_id, principal, key)
);

CREATE TABLE IF NOT EXISTS kv (
  artifact_id TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (artifact_id, key)
);
INSERT OR IGNORE INTO storage (artifact_id, principal, key, value, updated_at)
  SELECT artifact_id, '', key, value, updated_at FROM kv;
DROP TABLE kv;
