CREATE TABLE IF NOT EXISTS rides (
  id TEXT PRIMARY KEY,
  customer_id TEXT NOT NULL,
  driver_id TEXT,
  status TEXT NOT NULL,
  request_id TEXT NOT NULL,
  document TEXT NOT NULL,
  UNIQUE(customer_id, request_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS one_active_ride_per_customer
ON rides(customer_id) WHERE status NOT IN ('TRIP_COMPLETED', 'CANCELLED');
CREATE UNIQUE INDEX IF NOT EXISTS one_active_ride_per_driver
ON rides(driver_id) WHERE driver_id IS NOT NULL AND status NOT IN ('TRIP_COMPLETED', 'CANCELLED');
CREATE TABLE IF NOT EXISTS ride_ledger (
  id TEXT PRIMARY KEY,
  operation_key TEXT NOT NULL UNIQUE,
  document TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS immutable_ride_ledger_update
BEFORE UPDATE ON ride_ledger BEGIN SELECT RAISE(ABORT, 'Ledger entries are immutable'); END;
CREATE TRIGGER IF NOT EXISTS immutable_ride_ledger_delete
BEFORE DELETE ON ride_ledger BEGIN SELECT RAISE(ABORT, 'Ledger entries are immutable'); END;
CREATE TABLE IF NOT EXISTS ride_messages (
  id TEXT PRIMARY KEY,
  ride_id TEXT NOT NULL REFERENCES rides(id),
  document TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS ride_settings (
  id INTEGER PRIMARY KEY CHECK(id = 1),
  document TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS ride_migrations (id TEXT PRIMARY KEY);
