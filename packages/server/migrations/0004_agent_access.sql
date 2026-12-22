-- Agent access: a person approves an agent in the browser and the agent gets its own token.
-- Agent tokens live in their own table, not in `tokens`: they are never admin, and a server rolled
-- back to a version without this table rejects them instead of treating them as ordinary tokens.
-- Idempotent, like 0001.
CREATE TABLE IF NOT EXISTS agent_tokens (
  id TEXT PRIMARY KEY,
  secret_hash TEXT NOT NULL UNIQUE,
  principal TEXT NOT NULL,
  name TEXT NOT NULL,
  parent_id TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT
);
CREATE INDEX IF NOT EXISTS agent_tokens_principal ON agent_tokens (principal, created_at DESC);

-- One row per request for access. kind 'device' is polled with a device code; kind 'code' is an
-- OAuth authorization-code request. Secrets are stored only as hashes.
CREATE TABLE IF NOT EXISTS agent_grants (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('device', 'code')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'denied', 'used')),
  client_id TEXT,
  client_name TEXT NOT NULL,
  device_hash TEXT UNIQUE,
  user_code TEXT UNIQUE,
  code_hash TEXT UNIQUE,
  code_challenge TEXT,
  redirect_uri TEXT,
  state TEXT,
  principal TEXT,
  parent_id TEXT,
  requester TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  last_poll_ms INTEGER
);
CREATE INDEX IF NOT EXISTS agent_grants_expires ON agent_grants (expires_at);

CREATE TABLE IF NOT EXISTS rate_counters (
  key TEXT NOT NULL,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY (key, window_start)
);
