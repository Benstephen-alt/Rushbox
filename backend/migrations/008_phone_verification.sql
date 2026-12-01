CREATE TABLE IF NOT EXISTS otp_challenges (
  id TEXT PRIMARY KEY,
  document TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS otp_rate_limits (
  key TEXT PRIMARY KEY,
  window INTEGER NOT NULL,
  count INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS phone_verifications (
  user_id TEXT PRIMARY KEY,
  phone TEXT NOT NULL UNIQUE,
  environment TEXT NOT NULL,
  verified_at INTEGER NOT NULL
);
