CREATE TABLE IF NOT EXISTS ride_share_links (
  token_hash TEXT PRIMARY KEY,
  ride_id TEXT NOT NULL UNIQUE REFERENCES rides(id) ON DELETE CASCADE,
  customer_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ride_share_expiry ON ride_share_links(expires_at);
