CREATE TABLE IF NOT EXISTS mobile_sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  mode TEXT NOT NULL CHECK(mode IN ('customer', 'partner')),
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER
);
CREATE TABLE IF NOT EXISTS mobile_credentials (
  digest TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES mobile_sessions(id),
  kind TEXT NOT NULL CHECK(kind IN ('access', 'refresh')),
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER
);
CREATE INDEX IF NOT EXISTS mobile_credentials_session ON mobile_credentials(session_id);
CREATE INDEX IF NOT EXISTS mobile_sessions_user ON mobile_sessions(user_id);
