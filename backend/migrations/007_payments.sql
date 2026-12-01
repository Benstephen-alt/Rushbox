CREATE TABLE IF NOT EXISTS payment_intents (
  id TEXT PRIMARY KEY,
  environment TEXT NOT NULL CHECK(environment IN ('mock','test','live')),
  customer_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  reference TEXT NOT NULL UNIQUE,
  provider_transaction TEXT,
  status TEXT NOT NULL,
  document TEXT NOT NULL,
  UNIQUE(environment, customer_id, request_id),
  UNIQUE(environment, provider_transaction)
);
CREATE TABLE IF NOT EXISTS payment_events (
  id TEXT PRIMARY KEY,
  payment_id TEXT NOT NULL REFERENCES payment_intents(id),
  created_at TEXT NOT NULL,
  document TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS payment_events_no_update BEFORE UPDATE ON payment_events BEGIN SELECT RAISE(ABORT, 'Payment events are immutable'); END;
CREATE TRIGGER IF NOT EXISTS payment_events_no_delete BEFORE DELETE ON payment_events BEGIN SELECT RAISE(ABORT, 'Payment events are immutable'); END;
CREATE TABLE IF NOT EXISTS payment_order_outbox (
  payment_id TEXT PRIMARY KEY REFERENCES payment_intents(id),
  order_id TEXT NOT NULL UNIQUE,
  document TEXT NOT NULL
);
