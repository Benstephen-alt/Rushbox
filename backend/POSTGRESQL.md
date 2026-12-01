# PostgreSQL migration — local implementation and deployment guide

Implemented and verified on 1 December 2026. PostgreSQL is now an optional backend storage engine, selected by DATABASE_URL. An absent DATABASE_URL retains the existing SQLite workflow. A configured but invalid/unreachable PostgreSQL database fails closed; it does not silently start a different SQLite ledger.

The existing local application configuration was not changed to PostgreSQL. No hosted connection was supplied for this task, no hosted database was contacted, and no production payment or payout was executed. The user chose to finish locally and supply the hosted connection later.

## Verified implementation

- pg 8.23.1 is pinned in the independent backend package and lockfile.
- migrations/postgres/001_baseline.sql ports the 52 existing business/security tables and their indexes, uniqueness, foreign keys and financial protections. Three supporting tables track checked migrations, runtime documents and source import manifests.
- A PostgreSQL-specific prepared-statement adapter retains the current synchronous atomic business sections. A dedicated worker owns one node-postgres Client and its transaction/session locks; values remain bound parameters. Existing wallet, booking, dispatch, payment and role logic is reused.
- SQLite row ordering is represented by a generated internal sequence; historical ordering and financial line IDs are preserved by the importer. Millisecond timestamps and integer kobo use BIGINT. Encrypted images/documents use BYTEA; JSON documents remain exact TEXT so signatures and encrypted payloads are not normalized or changed.
- Accounts and restaurant/food/errand operational state are persisted in rushbox_documents rather than accounts.json/state.json on PostgreSQL deployments. Auth/API behavior remains the same. Existing SQLite JSON persistence remains available.
- Database-side guards preserve balanced double-entry posting, immutable financial/audit records, protected balances, environment separation and taxi/package assignment exclusions.
- A database/schema-scoped session advisory lock excludes a second backend/importer, including on a different machine. Recovery workers remain single-instance. Migrations hold this same lock.
- Verified remote TLS is required. Optional PGSSLROOTCERT supplies a private CA. Do not disable certificate verification. Local loopback test servers can run without TLS. The database must use UTF8.
- Health, administrative MFA/RBAC, mobile authentication and the original /api/payments/webhook route work with PostgreSQL. Invalid webhook signatures remain rejected.
- The offline password command supports PostgreSQL and atomically updates stored account credentials/revokes administrator and mobile sessions.

## Current local verification

The private source snapshot is in data/backups/postgres-2026-12-01/. It was created while no RushBox backend was running, using SQLite's consistent backup API and copies of the matching account/state/encryption files. It is ignored by Git and is not in the deployment package.

A rehearsal imported all 52 tables and 671 rows from that snapshot, plus the current 1 account, 0 JSON orders and 10 restaurants, into an isolated loopback PostgreSQL 17 database. Every table was verified using sorted row hashes including original ordering and binary contents. Account/state JSON was verified exactly. Source database, account/state files and encryption key hashes were unchanged. Immutable guards were checked. The rehearsal database was stopped after verification, and its disposable temporary cluster was removed; the private source snapshot and verification report were retained. See LOCAL-IMPORT-REPORT.json for counts and hashes only; it contains no connection credentials or record contents.

Tests:

- 111 existing business-logic tests passed against real PostgreSQL: financial ledger/operations, payments and recovery, checkout, authentication, OTP, RBAC, partners, taxi and packages.
- 17 additional Paystack, transfer, call-signaling and support-chat tests passed on the PostgreSQL test run. These verify signed/replayed webhooks, exact wallet credit/fees, refunds, payout approval flags, duplicate transfer prevention and protected conversations.
- 2 additional tests passed for dialect/TLS and full import/API/maintenance integration. The integration test includes byte-for-byte binary preservation, repeated import, restored identity sequences, database singleton locking, immutable financial/audit records, production API startup without account/state JSON files, admin MFA/RBAC, mobile tokens, authenticated Socket.IO/WebSocket connectivity, webhook rejection and offline password maintenance.
- The ordinary SQLite regression suite passed 247 tests, zero failures (one optional PostgreSQL integration test skipped in that run). The independent backend install/production-mode smoke also passed; see backend/VERIFICATION.md.
- Backend syntax checks and formatting passed. No Flutter/admin frontend change is necessary for the database migration, and no APK was rebuilt.
- PostgreSQL tests require a disposable database supplied as RUSHBOX_POSTGRES_TEST_URL. They create/drop isolated test schemas and are forbidden in production. The normal suite skips the real-PostgreSQL integration test when this variable is absent. The 111-test compatibility run uses the separately named internal RUSHBOX_TEST_POSTGRES_URL to redirect existing fixtures into isolated PostgreSQL schemas; never set test variables on a deployed backend.

## Architecture limits

This migration preserves the existing single-process, in-memory operational architecture. Run exactly ONE backend replica and use a direct PostgreSQL session connection. Do not use a transaction-mode PgBouncer/Supabase pooler: session locks and transaction affinity require one persistent client. Do not enable horizontal autoscaling or multiple backend workers.

The synchronous compatibility bridge is deliberately transitional: each remote query blocks request processing while the worker performs database I/O. Queries time out, and responses are bounded to 32 MiB; large operations must be paginated. Keep the backend and PostgreSQL in the same region. This has been functionally tested locally; it is not a claim of high-load/multi-replica readiness. A future asynchronous repository/queue redesign is needed for that scale.

Runtime data and blob assets live in PostgreSQL in this mode. RUSHBOX_DATA_DIRECTORY is only writable scratch space, not the authoritative account/order database. Keep the original encryption key as a separately managed secret; PostgreSQL backups alone cannot decrypt existing bank/documents/MFA data without it. An optional debug APK file is not part of database migration or API-only deployment.

The legacy root `scripts/start-https.mjs` phone-testing launcher explicitly keeps SQLite unless `RUSHBOX_DATABASE_ENGINE=postgres` is set. This protects existing root .env files containing old unused DATABASE_URL entries. The independent backend launcher continues to select PostgreSQL from DATABASE_URL in backend/.env or hosting environment variables. PostgreSQL startup refuses missing imported runtime documents in all environments, so it cannot silently seed a new customer/ledger history.

## Configure the hosted database later

Create backend/.env locally (the real file is Git-ignored), or configure the same values directly in the hosting secret manager. Do not paste secrets into chat or commit them.

```dotenv
DATABASE_URL=postgresql://USER:PASSWORD@HOST:5432/DATABASE
DATABASE_SCHEMA=public
# Railway: PGSSLMODE=no-verify (see Railway settings below). Other providers: require
PGSSLMODE=require
# Only if the provider requires its own CA:
# PGSSLROOTCERT=/path/to/provider-ca.pem
NODE_ENV=production
HOST=0.0.0.0
RUSHBOX_TRUST_PROXY=platform
RUSHBOX_API_ONLY=true
RUSHBOX_SINGLE_INSTANCE=true
ADMIN_ORIGIN=https://YOUR-SEPARATE-ADMIN-DOMAIN
PAYMENTS_PUBLIC_ORIGIN=https://rushbox-production.up.railway.app
ADMIN_SOCKET_URL=https://rushbox-production.up.railway.app
```

Use a UTF8 PostgreSQL 16+ database with a direct verified-TLS endpoint. The schema must already exist (public is the default). The migration/import account needs table/index/sequence/function/trigger creation and ALTER TABLE privileges in that schema; it does not need PostgreSQL superuser or session_replication_role privileges.

Configure either RUSHBOX_ENCRYPTION_KEY_FILE as a mounted secret file containing the SAME existing key, or RUSHBOX_ENCRYPTION_KEY_BASE64 as that SAME raw 32-byte key encoded in base64. Never generate a replacement for existing encrypted records. The import records a SHA-256 fingerprint of the original key; API startup rejects a configured key that does not match imported data, before modifying encrypted records. Carry forward the existing Paystack, Termii, Google, LiveKit, CORS, withdrawal/recovery and financial approval environment configuration. This migration does not grant approval for live funding or automated transfers; keep unapproved switches disabled and preserve previously authorized settings only where applicable.

## Final cutover sequence

Do this in a maintenance window; do not run SQLite and PostgreSQL writers independently after cutover.

1. Stop the old backend and its recovery workers. Take a fresh consistent snapshot of rides.sqlite, accounts.json, state.json and the original encryption key. The local rehearsal snapshot is evidence, not a substitute for a fresh snapshot if more business activity occurs.
2. Use a new, empty target PostgreSQL database/schema. Do not point at an unrelated application database. The importer refuses to merge or overwrite existing target records.
3. From backend/, install with npm ci. Set DATABASE_URL and the original encryption-key secret in the shell/environment or backend/.env. Keep the backend stopped.
4. Run schema migration:

```powershell
npm run migrate
```

5. Import the stopped-source snapshot. For the snapshot created during this task, from backend/:

```powershell
npm run import:postgres -- --source "../data/backups/postgres-2026-12-01" --source-stopped --report "../docs/postgresql/HOSTED-IMPORT-REPORT.json"
npm run import:postgres -- --source "../data/backups/postgres-2026-12-01" --source-stopped --verify
```

The importer checks source/target columns, copies in foreign-key order, preserves keys/blob bytes/ordering, verifies every table and both runtime documents, validates financial balances/environment separation, restores identity sequences, enables immutable guards, and commits everything in one transaction. A mismatch/error rolls back. An exact repeat before startup is safe and does not duplicate transactions. The final verification command is for the pre-start exact snapshot; legitimate new records after startup will change those hashes.

6. Deploy/start the independently packaged backend with npm start. Do not seed demo identities or start the new backend before import. Check GET /healthz, admin MFA and role access, mobile login, catalog, maps/dispatch/chat/calls, wallet/checkout and signed payment recovery in the intended test environment before authorizing any live transaction. Keep the previous SQLite snapshot/key offline for rollback.
7. After cutover, never switch back to the old SQLite files once PostgreSQL has accepted new financial writes without a reviewed reverse migration/reconciliation. Do not reset either database.

## Railway settings (verified 1 December 2026)

- Service root directory: `backend`. Railway builds the included Dockerfile (Node 22, non-root user). Start command: `npm start` (already the image CMD).
- Replicas: exactly 1. Keep horizontal scaling off.
- Attach a small Railway volume to the backend service, mounted at an unused path such as `/app/deploy-guard`. Railway never runs two deployments that share a volume, so it stops the old instance before starting the new one. Without a volume, Railway keeps the old instance running until the new one passes its health check, but the new one can't start until the old one releases the single-instance database lock, so every redeploy after the first would fail. Expect a few seconds of downtime per deploy. The backend waits up to 25 s for the previous instance's lock during handover.
- Health check path: `/healthz`.
- `DATABASE_URL`: reference the Railway Postgres private URL (`${{Postgres.DATABASE_URL}}`, host `*.railway.internal`). Keep backend and database in the same project and region.
- `PGSSLMODE=no-verify`. Railway Postgres only offers a self-signed certificate, so verified TLS fails. `no-verify` (encrypted, certificate not checked) is accepted only for `*.railway.internal` and Railway's TCP proxy (`*.proxy.rlwy.net`). Every other host still requires a verified certificate. If your Railway Postgres template provides a CA certificate, set `PGSSLROOTCERT` and leave `PGSSLMODE` unset instead.
- One-time import from this computer: internal hostnames don't resolve outside Railway, so run `npm run migrate` and `npm run import:postgres` locally with `DATABASE_URL` set to the Postgres service's public TCP proxy URL (`DATABASE_PUBLIC_URL`) and `PGSSLMODE=no-verify`. Run the import from a trusted network, not public Wi-Fi: the proxy's certificate can't be verified. Do this before the first backend deploy. The backend refuses to start on an empty database. Afterwards, you can disable the Postgres TCP proxy.
- Encryption key: set `RUSHBOX_ENCRYPTION_KEY_BASE64` to the SAME existing key. The importer and the API refuse a different key.
- `HOST`: leave unset (the image binds 0.0.0.0). `PORT`: Railway provides it.
- `RUSHBOX_TRUST_PROXY=platform`. Railway's edge sets `X-Forwarded-For` and `X-Forwarded-Proto`.
- `RUSHBOX_DATA_DIRECTORY`: leave as the image default. PostgreSQL mode only uses it as scratch space.
- Custom domain `rushbox-production.up.railway.app` with Railway-managed HTTPS. Paystack webhook: `POST https://rushbox-production.up.railway.app/api/payments/webhook`. Callback: `/api/payments/return`. WebSockets work through Railway's edge.
- Backups: enable Railway Postgres backups, and keep the encryption key backed up separately.

## Modified files

New: src/postgres-database.js, src/postgres-worker.js, src/postgres-dialect.js, src/postgres-import.js, src/runtime-documents.js, migrations/postgres/001_baseline.sql, scripts/import-postgres.mjs, test/postgres.test.js.

Updated: src/ride-store.js, src/server.js, src/deployment.js, src/http-errors.js, scripts/start.mjs, scripts/migrate.mjs, scripts/reset-password.mjs, scripts/read-mock-otp.mjs, test/ride-engine.test.js (database-neutral uniqueness assertion), test/support-communications.test.js (portable fixture upsert), package.json/package-lock.json, .env.example, Dockerfile, DEPLOYMENT.md and VERIFICATION.md.

Official implementation references: https://node-postgres.com/features/transactions and https://www.postgresql.org/docs/17/explicit-locking.html. No secret values are included in these instructions.

The root phone-testing launcher `scripts/start-https.mjs`, independent package/lockfile, Dockerfile and environment/deployment documentation were also updated. Offline mock OTP inspection supports PostgreSQL but remains forbidden in production/live SMS mode; stop the PostgreSQL backend first so the maintenance tool can obtain the singleton lock.
