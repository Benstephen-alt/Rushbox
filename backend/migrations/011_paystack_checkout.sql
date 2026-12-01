CREATE TABLE IF NOT EXISTS checkout_sessions (
 id TEXT PRIMARY KEY,
 environment TEXT NOT NULL,
 customer_id TEXT NOT NULL,
 request_id TEXT NOT NULL,
 status TEXT NOT NULL,
 document TEXT NOT NULL,
 UNIQUE(environment, customer_id, request_id)
);
CREATE TABLE IF NOT EXISTS provider_webhook_events (
 provider TEXT NOT NULL,
 event_hash TEXT NOT NULL,
 status TEXT NOT NULL,
 document TEXT NOT NULL,
 PRIMARY KEY(provider, event_hash)
);
