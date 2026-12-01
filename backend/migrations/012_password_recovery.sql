CREATE TABLE IF NOT EXISTS password_reset_credentials (
  user_id TEXT PRIMARY KEY,
  salt TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  version TEXT NOT NULL,
  changed_at INTEGER NOT NULL,
  withdrawal_until INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS password_recovery_requests (
  id TEXT PRIMARY KEY,
  document TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS password_reset_tokens (
  digest TEXT PRIMARY KEY,
  request_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  environment TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER
);
