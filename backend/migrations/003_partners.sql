CREATE TABLE IF NOT EXISTS customer_profiles (
  user_id TEXT PRIMARY KEY,
  document TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS partner_applications (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  service TEXT NOT NULL CHECK(service IN ('TAXI_DRIVER', 'DELIVERY_RIDER')),
  status TEXT NOT NULL,
  document TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS one_open_partner_application
ON partner_applications(user_id, service)
WHERE status IN ('DRAFT', 'SUBMITTED', 'CHANGES_REQUESTED');
CREATE TABLE IF NOT EXISTS partner_memberships (
  user_id TEXT PRIMARY KEY,
  driver_id TEXT NOT NULL UNIQUE,
  document TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS partner_invitations (
  id TEXT PRIMARY KEY,
  phone TEXT NOT NULL,
  status TEXT NOT NULL,
  document TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS fleet_vehicles (
  id TEXT PRIMARY KEY,
  registration TEXT NOT NULL UNIQUE,
  document TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS partner_documents (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  application_id TEXT NOT NULL REFERENCES partner_applications(id),
  purpose TEXT NOT NULL,
  mime TEXT NOT NULL,
  content BLOB NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS partner_audit (
  id TEXT PRIMARY KEY,
  document TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS partner_audit_no_update BEFORE UPDATE ON partner_audit
BEGIN SELECT RAISE(ABORT, 'Partner audit records are immutable'); END;
CREATE TRIGGER IF NOT EXISTS partner_audit_no_delete BEFORE DELETE ON partner_audit
BEGIN SELECT RAISE(ABORT, 'Partner audit records are immutable'); END;
CREATE TABLE IF NOT EXISTS partner_settings (
  id INTEGER PRIMARY KEY CHECK(id = 1),
  document TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS order_messages (
  id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL,
  sender_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  document TEXT NOT NULL,
  UNIQUE(sender_id, request_id)
);
