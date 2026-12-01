CREATE TABLE IF NOT EXISTS package_deliveries (
  id TEXT PRIMARY KEY,
  customer_id TEXT NOT NULL,
  rider_id TEXT,
  status TEXT NOT NULL,
  return_status TEXT NOT NULL,
  request_id TEXT NOT NULL,
  document TEXT NOT NULL,
  UNIQUE(customer_id, request_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS one_active_package_per_rider ON package_deliveries(rider_id)
WHERE rider_id IS NOT NULL AND (
  status NOT IN ('DELIVERED', 'CANCELLED', 'FAILED_DELIVERY') OR
  (status = 'FAILED_DELIVERY' AND return_status IN ('REQUIRED', 'IN_TRANSIT'))
);
CREATE TABLE IF NOT EXISTS package_messages (
  id TEXT PRIMARY KEY,
  delivery_id TEXT NOT NULL REFERENCES package_deliveries(id),
  document TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS package_settings (
  id INTEGER PRIMARY KEY CHECK(id = 1),
  document TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS package_photos (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  delivery_id TEXT REFERENCES package_deliveries(id),
  purpose TEXT NOT NULL,
  mime TEXT NOT NULL,
  content BLOB NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS package_blocks_ride_insert BEFORE INSERT ON rides
WHEN NEW.driver_id IS NOT NULL AND NEW.status NOT IN ('TRIP_COMPLETED', 'CANCELLED') AND EXISTS (
  SELECT 1 FROM package_deliveries WHERE rider_id = NEW.driver_id AND (
    status NOT IN ('DELIVERED', 'CANCELLED', 'FAILED_DELIVERY') OR
    (status = 'FAILED_DELIVERY' AND return_status IN ('REQUIRED', 'IN_TRANSIT'))
  )
) BEGIN SELECT RAISE(ABORT, 'Partner already has an active package assignment'); END;
CREATE TRIGGER IF NOT EXISTS package_blocks_ride_update BEFORE UPDATE OF driver_id, status ON rides
WHEN NEW.driver_id IS NOT NULL AND NEW.status NOT IN ('TRIP_COMPLETED', 'CANCELLED') AND EXISTS (
  SELECT 1 FROM package_deliveries WHERE rider_id = NEW.driver_id AND (
    status NOT IN ('DELIVERED', 'CANCELLED', 'FAILED_DELIVERY') OR
    (status = 'FAILED_DELIVERY' AND return_status IN ('REQUIRED', 'IN_TRANSIT'))
  )
) BEGIN SELECT RAISE(ABORT, 'Partner already has an active package assignment'); END;
CREATE TRIGGER IF NOT EXISTS ride_blocks_package_insert BEFORE INSERT ON package_deliveries
WHEN NEW.rider_id IS NOT NULL AND (NEW.status NOT IN ('DELIVERED', 'CANCELLED', 'FAILED_DELIVERY') OR (NEW.status = 'FAILED_DELIVERY' AND NEW.return_status IN ('REQUIRED', 'IN_TRANSIT')))
AND EXISTS (SELECT 1 FROM rides WHERE driver_id = NEW.rider_id AND status NOT IN ('TRIP_COMPLETED', 'CANCELLED'))
BEGIN SELECT RAISE(ABORT, 'Partner already has an active taxi assignment'); END;
CREATE TRIGGER IF NOT EXISTS ride_blocks_package_update BEFORE UPDATE OF rider_id, status, return_status ON package_deliveries
WHEN NEW.rider_id IS NOT NULL AND (NEW.status NOT IN ('DELIVERED', 'CANCELLED', 'FAILED_DELIVERY') OR (NEW.status = 'FAILED_DELIVERY' AND NEW.return_status IN ('REQUIRED', 'IN_TRANSIT')))
AND EXISTS (SELECT 1 FROM rides WHERE driver_id = NEW.rider_id AND status NOT IN ('TRIP_COMPLETED', 'CANCELLED'))
BEGIN SELECT RAISE(ABORT, 'Partner already has an active taxi assignment'); END;
