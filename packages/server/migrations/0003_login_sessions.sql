-- Login sessions: POST /login mints a separate revocable token (id ses_…) for the cookie instead of
-- storing the pasted token. This side table records what it was minted from and when it expires;
-- a session dies with its parent token. Idempotent, like 0001.
CREATE TABLE IF NOT EXISTS token_sessions (
  token_id TEXT PRIMARY KEY,
  parent_id TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
