# Independent RushBox backend

Deploy only this directory. No admin, Flutter or legacy frontend build is required.
The existing production database has NOT been reset, copied into the image or modified by packaging/tests.

## PostgreSQL deployment

DATABASE_URL now selects PostgreSQL. Use the migration guide in `docs/postgresql/MIGRATION.md` in the repository before enabling it. PostgreSQL stores account/state documents and blobs in the database; no persistent application disk is required for those records. Preserve the original encryption key using a secret file or RUSHBOX_ENCRYPTION_KEY_BASE64. Use one backend replica and a direct session connection; run migrations/import during a maintenance stop, not an overlapping deployment. See also the packaged POSTGRESQL.md.

## Audit and architecture

Production imports: pg (PostgreSQL prepared statements), exceljs (admin spreadsheet exports), livekit-server-sdk (call tokens/rooms), socket.io (authenticated realtime APIs). Versions are pinned from the existing root lockfile. socket.io-client is test-only. Node built-ins supply HTTP/TLS, crypto, filesystem, fetch and SQLite. React, browser Maps, Leaflet, LiveKit client, Lucide and esbuild are not backend dependencies.

src/ contains all business logic. migrations/ contains all 13 additive SQLite migrations and a checked PostgreSQL baseline. scripts/ contains the independent launcher, checks, migrations and tests. Tests carry their menu fixture and mock-OTP helper locally. Four legacy web/proxy UI suites remain repository-level checks and are excluded from the independent npm test command; run the root suite to include them.

The API-only launcher disables legacy static web assets, vendor browser libraries and APK downloads. Existing root start/HTTPS scripts still support the legacy frontend. No production runtime reads sibling admin/, frontend/, mobile/, docs/ or root node_modules. Root local development still defaults to its existing data directory; the independent launcher defaults to backend/data only outside production. SQLite production requires an explicit persistent data path; PostgreSQL requires DATABASE_URL plus imported runtime documents. Both require the existing encryption key.

## Commands (working directory: backend)

- Install development/test dependencies: npm ci
- Install production dependencies: npm ci --omit=dev
- Local development: npm run dev (use a local backend/.env; do not use the production template unchanged for a mock development session)
- Build/check: npm run build (syntax checks; plain Node JavaScript requires no compilation)
- Test: npm test
- Independent install/start/security smoke: node scripts/smoke-independent.mjs (temporary generated data, no real credentials)
- Additive migrations: npm run migrate (with the backend stopped and persistent storage mounted)
- Production start: npm start

All entry points require Node >=22.13; Docker uses Node 22. Startup also applies idempotent migrations, so mounted-volume deployment does not depend on a pre-deploy hook that lacks access to the disk. Migrations never reset financial records. Back up before every schema release.

## Persistent data and existing records

The following persistent-volume instructions apply to legacy SQLite mode (DATABASE_URL absent). PostgreSQL is now supported through DATABASE_URL; follow POSTGRESQL.md for migration and database-backed account/state persistence. Use exactly one replica with a local persistent volume; autoscaling and multiple independent disks would split wallet/dispatch state. A SQLite lock database on that SAME shared volume rejects another backend process, preventing duplicate workers. The lock releases automatically on process exit. Recovery loops cannot overlap themselves and existing transactional payment/idempotency checks remain intact.

Stop the source backend for the final migration. Take a consistent SQLite backup using node:sqlite backup (or checkpoint and copy after a clean stop). Restore the complete current data directory including rides.sqlite, state.json, accounts.json and any existing supporting files. Do not copy only rides.sqlite while a live WAL is unwritten. Preserve all uploads: restaurant/customer photos, documents, package images, chat/evidence and bank data are currently stored in SQLite records/blobs. Keep the existing encrypted data and SAME partner-encryption.key together in your secure migration process, but store the key separately from the data folder on the destination. Never regenerate this key for existing data. Losing it makes bank/document/MFA secrets unreadable.

Example mount: /var/data. Set RUSHBOX_DATA_DIRECTORY=/var/data/rushbox/data and RUSHBOX_ENCRYPTION_KEY_FILE=/var/data/rushbox-secrets/partner-encryption.key. Restrict key permissions to the service user. Docker runs as UID/GID 1000 (node): provision/chown mounted directories to 1000:1000 before startup; Railway volumes are initially root-owned. Native Render uses its service user instead. Do not bake the data/key into the image. The filesystem must support SQLite locking; do not share it over object storage. External object storage is not implemented and is not required for current blob storage. Keep encrypted off-platform backups of both database and separately protected key.

Production deliberately refuses to seed demo accounts or initialize a missing state.json. Restore your existing files first. Account onboarding, the live ledger activation and pricing are in the restored data; switching servers must not create a new financial history.

## Environment

backend/.env.example lists every environment name referenced by backend source, without credentials. Set values in the hosting secret manager. Blank optional variables may be omitted. Required production setup:

- NODE_ENV=production; HOST=0.0.0.0; use provider PORT.
- SQLite: persistent RUSHBOX_DATA_DIRECTORY and RUSHBOX_ENCRYPTION_KEY_FILE as above. PostgreSQL: DATABASE_URL, DATABASE_SCHEMA=public, verified TLS, and either the unchanged key file or RUSHBOX_ENCRYPTION_KEY_BASE64; see POSTGRESQL.md.
- RUSHBOX_TRUST_PROXY=platform for managed HTTPS ingress. This explicitly trusts the platform's forwarded protocol/client headers from its gateway. Allow access only through that trusted ingress, which must sanitize forwarded headers. Do not use platform mode on an unproxied internet-accessible server. For a same-host private nginx proxy use loopback and HOST=127.0.0.1; for direct TLS provide TLS_CERT_FILE and TLS_KEY_FILE.
- ADMIN_ORIGIN: exact HTTPS URL of your separately deployed admin (no trailing slash). ADMIN_SOCKET_URL=https://rushbox-production.up.railway.app. RUSHBOX_CORS_ORIGINS: optional comma-separated additional exact origins, never wildcard.
- PAYMENTS_PUBLIC_ORIGIN=https://rushbox-production.up.railway.app; PAYMENT_PROVIDER=paystack; PAYSTACK_PAYMENT_METHODS=card,bank,banktransfer,ussd; PAYSTACK_FEE_BEARER=customer.
- PAYSTACK_SECRET_KEY and matching PAYSTACK_WEBHOOK_SECRET from the SAME test/live dashboard environment. Dedicated webhook secrets use whsec_. Keep secrets server-side.
- Safe template defaults: PAYMENTS_MODE=test, PAYSTACK_LIVE_ENABLED=false, PAYSTACK_WALLET_FUNDING_APPROVED=false. The owner has already approved this project's live collections: carry forward PAYMENTS_MODE=live, PAYSTACK_LIVE_ENABLED=true, PAYSTACK_WALLET_FUNDING_APPROVED=true ONLY with the matching existing live keys and restored active live ledger. Do not treat the template as new approval on another deployment.
- PAYSTACK_TRANSFERS_ENABLED=false, PAYSTACK_LIVE_TRANSFERS_ENABLED=false, FINANCE_PAYOUT_PROVIDER=disabled; do not enable automated payouts as part of deployment.
- TERMII_MODE=live; TERMII_API_KEY, TERMII_BASE_URL and TERMII_SENDER_ID from the approved Termii account; retain its channel and OTP spend limits. Production forbids mock SMS.
- GOOGLE_MAPS_SERVER_KEY; optionally separate GOOGLE_PLACES_SERVER_KEY. Enable Routes, Geocoding and Places API (New); allow the hosting provider's outbound IPs according to your key policy. Browser Maps key/map ID are needed for admin map display; native Android Maps key remains mobile configuration.
- LIVEKIT_URL=wss://your-public-livekit-host, LIVEKIT_API_KEY, LIVEKIT_API_SECRET; optional LIVEKIT_INTERNAL_URL. Keep your current public LiveKit infrastructure and TURN connectivity. This backend image does not host the media server.
- Historical FLUTTERWAVE_* credentials are optional for historical reconciliation only; never use them for new collections.

## Railway (Docker recommended)

1. Create a GitHub-backed service. Root directory: backend. Dockerfile: Dockerfile within this root (Railway auto-detects it). Docker build command is automatic; no root build command. Start command uses the image default node scripts/start.mjs (or override with npm start).
2. Attach one persistent volume at /var/data, provision ownership, restore the files and key, and configure the environment above. Do not expose the service to customers before restoration completes. Keep replicas=1.
3. Health check path: /healthz. The application binds HOST=0.0.0.0 and the assigned PORT. Set the service target port to that same port. Health responses contain no secrets and check SQLite connectivity.
4. Migration command: npm run migrate with volume mounted and application stopped; normal startup also runs migrations. Do not put disk migration in a build step. Railway's pre-deploy environment may not mount the volume.
5. Add custom domain rushbox-production.up.railway.app in service Networking. Create the EXACT DNS records shown by Railway and wait for trusted HTTPS issuance. Do not hardcode a guessed DNS target. No Cloudflare tunnel is required.
6. Keep the service awake for WebSockets/recovery. Use the platform WebSocket upgrade support; no separate Socket.IO port or worker service. Disk-backed deploys may cause a brief reconnect/downtime; clients already support recovery.

Native alternative: root backend; build npm ci --omit=dev && npm run build; start npm start; same disk/environment/health requirements.

## Render

1. Create a PAID Web Service from the repository. Root directory: backend. Choose Node runtime or Docker.
2. Native Node build command: npm ci --omit=dev && npm run build. Start command: npm start. Pin a supported Node 22+ version in the service settings. Docker alternative: Dockerfile path Dockerfile relative to backend, image default startup; no separate build command.
3. Attach persistent disk at /var/data; restore files/key with correct service-user permissions. Configure the environment above, one instance, no autoscaling. Free ephemeral storage is unsuitable for financial records.
4. Health check: /healthz. Migrate using npm run migrate with the disk mounted and service stopped; startup also applies migrations. Build/pre-deploy containers must not be assumed to have the disk.
5. Add rushbox-production.up.railway.app under Custom Domains. Apply Render's displayed DNS records and wait for HTTPS verification. Render supplies PORT; listen on 0.0.0.0.
6. WebSockets use the same public HTTPS service. Reconnect after redeployment; a persistent disk deployment can have downtime. Do not add a second recovery worker pointing at another disk.

## Routes, admin and mobile

Verified actual handler: POST /api/payments/webhook in src/server.js passes exact raw request bytes to payments.webhook before JSON parsing. Configure LIVE Paystack webhook https://rushbox-production.up.railway.app/api/payments/webhook and callback https://rushbox-production.up.railway.app/api/payments/return. DNS and HTTPS must resolve before these addresses are reachable. Health check does not prove payment account readiness. After restoring records, verify the existing live ledger is active; do not reactivate/reimport it or convert mock funds into live balances.

Deploy Next.js admin separately and set its SERVER environment RUSHBOX_BACKEND_URL=https://rushbox-production.up.railway.app. Keep its existing /api/backend proxy: browser cookies stay on the admin site, avoiding cross-site cookie problems. Set backend ADMIN_ORIGIN to that admin site's exact URL. CORS responses allow credentials only for configured origins; MFA, role checks and CSRF remain unchanged. Direct cross-site admin browser cookies are not a replacement for the Next.js proxy. Admin sockets use /admin-socket.io and short-lived tickets; customer sockets use /socket.io with existing authentication. Forward Upgrade/Connection on any custom proxy; SSE endpoints also need buffering disabled.

Build/update Flutter with API_BASE_URL=https://rushbox-production.up.railway.app using the existing mobile build configuration. Laptop-address APKs do not switch themselves. Native clients have no browser Origin; API tokens, permissions and TLS checks still apply. Maps, GPS, chat and call signaling retain the same APIs; media connects to the public LiveKit service.

## Verification and rollout

Run npm ci, npm run build, npm test and node scripts/smoke-independent.mjs. Smoke testing creates disposable data outside the repository, installs production-only dependencies, and boots only the backend in production mode with fake test credentials. It checks health, API-only routing, CORS, webhook signature rejection and singleton protection without sending SMS/charges.

Docker: docker build -t rushbox-backend . ; provide environment through a protected env-file or hosting secret manager and mount /var/data. Never COPY .env or data into a build. The .dockerignore excludes credentials, database files and dependencies. Docker availability/build verification is reported separately, not assumed.

After deployment: check /healthz, admin MFA/API/socket access, mobile login/maps, and then an owner-authorized small funding payment. Verify actual fee, base wallet credit, webhook recovery and duplicate prevention. Do not claim real payment settlement or public DNS works solely because local tests pass.

Official hosting references:
- https://docs.railway.com/builds/dockerfiles
- https://docs.railway.com/deployments/healthchecks
- https://docs.railway.com/volumes
- https://render.com/docs/your-first-deploy
- https://render.com/docs/disks
- https://render.com/docs/health-checks

Local development example (backend/.env, ignored by Git):

NODE_ENV=development
PAYMENTS_MODE=mock
TERMII_MODE=mock
PAYMENTS_PUBLIC_ORIGIN=http://127.0.0.1:3000
ADMIN_ORIGIN=http://127.0.0.1:3200
PORT=3000

Use a local test data directory; do not point mock development at your live deployment. No real secrets are required for this example. The root .env remains separate and is not read by the standalone launcher.

Password recovery: migration 012 is additive. PASSWORD_RESET_WITHDRAWAL_HOLD_HOURS defaults to 24; retain existing Termii secrets and encryption key. See repository docs/password-recovery/IMPLEMENTATION.md for recovery security and test details.

Administrator RBAC: migration 013 is additive; startup seeds missing database-managed templates without overwriting edited grants. Preserve admin/MFA encryption data and configure public HTTPS ADMIN_ORIGIN for private activation links. See repository docs/admin-rbac/IMPLEMENTATION.md. Dual approval defaults off; live funding/transfer flags are unchanged.
