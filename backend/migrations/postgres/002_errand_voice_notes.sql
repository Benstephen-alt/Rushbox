-- Customer voice notes for errands (additive; no existing table changes).
CREATE TABLE IF NOT EXISTS errand_voice_notes (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  order_id TEXT,
  mime TEXT NOT NULL,
  content BYTEA NOT NULL,
  duration_ms INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS errand_voice_notes_owner ON errand_voice_notes(owner_id, order_id);
