# Paystack PT account and transfers integration

Updated 3 December 2026. See [Partner automatic withdrawals and bank verification](PARTNER_WITHDRAWALS_AND_BANK_VERIFICATION.md) for the driver/rider workflow update. Live funding and transfers still require their configured technical activation and business settings. No production migration, transfer, bank funding or deployment was performed by this change.

## Architecture and accounting

The existing FinancialLedger, FinancialRuntime, FinancialBankAccounts, PaystackTransfers, payment service, signed webhook handler, wallet-first checkout and financial approval system remain in use. PaystackTreasury coordinates provider balance observations, local commitments, approval policy, monitoring and financial evidence. There is no second customer wallet.

The PT account is a business disbursement account. Customer wallet liabilities, driver/rider/restaurant liabilities, platform revenue, provider settlements and bank-to-PT funding stay separate. The Union Bank account is not represented as a live banking balance. Settlement status from Paystack is not bank-deposit confirmation.

Money calculations use integer kobo. Provider transfer fees are posted only when independently verified `fee_charged` is a positive integer; the configured fee reserve is a safety commitment, not an invented expense. Bank-to-PT evidence posts PT_CLEARING against BANK_CLEARING, never revenue, and does not increase the observed Paystack balance. Confirmed settlement deposits post BANK_CLEARING against PAYMENT_CLEARING, with differences retained for review.

Wallet-first checkout retains exact rounding: an order of ₦10,236.77 can require ₦10,237.00 funding; explicit Complete Payment debits ₦10,236.77 and leaves ₦0.23. Funding and residual wallet balances are liabilities, not revenue. Existing completed-job earnings, configurable weekly subscriptions, service fees, food percentage and started 5-km bands are preserved.

## API and verified provider contracts

Server-only bearer-secret requests use these official Paystack endpoints:

| Purpose | Endpoint |
| --- | --- |
| Transfer balance | GET /balance |
| Balance movements | GET /balance/ledger |
| Transfer history | GET /transfer |
| Nigerian banks | GET /bank?country=nigeria&currency=NGN |
| Resolve bank account | GET /bank/resolve |
| Recipient creation | POST /transferrecipient |
| Transfer initiation | POST /transfer, source=balance |
| Transfer verification | GET /transfer/verify/:reference |
| Provider OTP finalization | POST /transfer/finalize_transfer |
| Expected settlements | GET /settlement |

References: [Transfer control](https://paystack.com/docs/api/transfer-control/), [Transfers](https://paystack.com/docs/api/transfer/), [Recipients](https://paystack.com/docs/api/transfer-recipient/), [Account verification](https://paystack.com/docs/api/verification/), [Settlements](https://paystack.com/docs/api/settlement/), [Webhooks](https://paystack.com/docs/payments/webhooks/).

Provider history is synchronized in explicit pages of 100 records; it is not a claim of complete historical coverage. Admins can advance pages, and synchronization preserves existing records. Only whitelisted display fields are stored; provider account/recipient objects are discarded. Daily reports use UTC and distinguish recorded business funding, provider outgoing transfers, internally successful withdrawals and independently confirmed deposits. They surface discrepancies rather than modifying financial records to match them.

## Withdrawal lifecycle and security

1. Authenticate the partner, reauthenticate with their current password, check active approval and the relevant earnings account.
2. Require a verified destination, ownership/authorized-use confirmation, current bank version and the bank-change hold. Sensitive bank data stays encrypted; mobile/admin displays masked details.
3. Apply published minimum/maximum/daily limits, configured fees and recovery/debt checks, and atomically reserve earnings with a unique client request reference.
4. Older and restaurant requests keep the general manual/automatic/hybrid policy. New authenticated driver/rider self-service requests use the separate partner policy (default AUTOMATIC). Automatic/hybrid requests require eligibility, threshold, approval and live activation checks. Existing optional dual approval remains authoritative; it is not disabled here.
5. Before any transfer submission, refresh the real provider NGN balance. Under a serialized treasury queue, subtract retained commitments, the operational reserve and the configured per-transfer fee reserve. Insufficient funds leave an approved request in Awaiting transfer funds with the earnings reservation intact.
6. Persist the transfer reference before contacting Paystack. Unknown outcomes keep that reference and reservation; retries reconcile rather than create a new transfer.
7. Independently verify reference, amount, environment, currency and recipient. Acceptance/pending/OTP responses do not mean success. Verified success consumes the reservation; verified failure releases it once; verified reversal restores it once.
8. Contradictory final outcomes are flagged Requires review without a second credit/refund. Late nonterminal events cannot erase a terminal result.

The one-minute monitor refreshes the balance and eligible queue. Manual awaiting-funds requests can resume only with a still-authorized original approver and no applicable dual-approval policy. Automated live processing additionally requires its separate technical activation flag. Paused, suspended, bank-held or review-required requests cannot start a new transfer. Provider OTP remains enabled and requires explicit authorized finalization when Paystack demands it.

Bank replacement supersedes earlier destinations. In-flight transfers keep their original recipient/reference for verification. New transfers cannot use superseded destinations. A replacement after a reservation requires review/rejection and a new authorized request; destinations are never silently changed.

Low/critical balance notifications use the existing persisted in-app notification infrastructure and configured active finance administrators. Outcomes notify the partner; restaurant owner identities are resolved from their restaurant ledger owner. This does not add SMS, email or locked-phone push delivery for finance alerts.

## Admin and mobile workflows

Finance & Revenue → Reconciliation & operations contains observed PT balance/time, commitments, masked business account, real business funding instructions, evidence-only top-up recording, approval/emergency controls, settlement monitoring, daily reconciliation, discrepancy explanations, transfer history and bulk existing restaurant requests. Bulk results process each request independently through the original-reference pipeline. A dual-approval policy requires individual authorized execution.

Existing Finance & Revenue settings retain configurable subscriptions, withdrawal limits, fees and availability. The overview separates customer, driver, rider and restaurant liabilities and processor/transfer/refund expenses. Existing ledger/history sections retain business-readable references and audit information.

Super Admin alone configures PT account/policy. Finance permissions separately control synchronization, bank evidence, settlement management and payout execution. Bulk execution requires both settlements.manage and payouts.execute. Every financial mutation requires fresh MFA through existing RBAC; UI hiding is not the authorization boundary. Delivery Admin's template gains only rider earnings visibility, never payout/configuration authority. Existing stored custom role grants are not rewritten: review and explicitly grant rider earnings visibility where needed.

Flutter Earnings & subscriptions includes available/pending/reserved/total earnings and withdrawals, masked banks, searchable bank selection, ownership consent, password verification, explicit recipient/net/fee/total deduction confirmation, references and status history. Restaurant owners enter Restaurant earnings & settlements from Account; multi-role users can keep separate partner and restaurant contexts, and owners with multiple restaurants can choose the settlement account. Server ownership checks prevent choosing another restaurant. The existing theme supplies light, dark and system behavior.

## Database changes and safe commands

No new destructive migration or schema reset is needed. Existing environment-scoped finance_records stores ptPolicy, ptBalance, ptHolds, ptNotifications, ptAccounts (encrypted), ptSync, ptProviderTransfers, ptProviderLedger, ptSettlements, ptTopups and ptSettlementConfirmations. Existing finance_journals/lines/unique references and atomic transactions supply idempotence. PT_CLEARING and TRANSFER_EXPENSE are additional supported account kinds; the schema does not use a fixed SQL enum for account kinds.

Back up PostgreSQL and preserve all encryption keys and RUSHBOX_DATA_DIRECTORY files first. From repository root:

```powershell
npm --prefix backend ci
npm --prefix backend run build
npm --prefix backend run migrate
npm --prefix backend test
```

The migration command applies existing idempotent migrations; never run a reset/import against populated production. An existing Railway PostgreSQL deployment needs neither SQLite import nor seeded test funds. Keep one backend replica: the current PostgreSQL session advisory lock, serial treasury queue and background job model do not support independent horizontally scaled payout workers. Use a direct PostgreSQL/session connection, not transaction pooling. Preserve the existing persistent encrypted-file storage volume and credentials; this task introduces no new plaintext bank-file storage.

## Railway configuration

Service root: backend. Install `npm ci`; build `npm run build`; start `npm start`; release migration `npm run migrate`; health `/healthz`. Keep WebSocket support enabled on the existing HTTP service and proxy. Preserve all existing Railway authentication, Termii, Google, LiveKit, database and encryption variables. Configure the real independently hosted admin HTTPS origin in ADMIN_ORIGIN; localhost-only admin security deliberately blocks remote admin use until configured.

Use test mode while Paystack reviews wallet funding and transfers:

```dotenv
NODE_ENV=production
PAYMENT_PROVIDER=paystack
PAYMENTS_MODE=test
PAYSTACK_SECRET_KEY=<test secret in Railway only>
PAYSTACK_WEBHOOK_SECRET=<matching dedicated signing secret, if configured>
PAYSTACK_FEE_BEARER=customer
PAYSTACK_PAYMENT_METHODS=card,bank,banktransfer,ussd
PAYSTACK_LIVE_ENABLED=false
PAYSTACK_WALLET_FUNDING_APPROVED=false
PAYSTACK_TRANSFERS_ENABLED=false
PAYSTACK_LIVE_TRANSFERS_ENABLED=false
PAYSTACK_LIVE_AUTOMATED_WITHDRAWALS_APPROVED=false
FINANCE_MANUAL_PAYOUTS_APPROVED=false
FINANCE_PAYOUT_PROVIDER=disabled
PAYMENTS_PUBLIC_ORIGIN=https://rushbox-production.up.railway.app
ADMIN_ORIGIN=<actual separately hosted admin HTTPS origin>
DATABASE_URL=<private Railway PostgreSQL connection>
```

Use Railway's injected PORT and persistent database/volume configuration. No secret belongs in Flutter or browser configuration. Latest source defaults and local funding/payout flags are disabled; Railway dashboard variables were not modified. Confirm the remote flags explicitly before deploying.

For isolated test transfers after configuration/review, use test keys, PAYMENTS_MODE=test, FINANCE_PAYOUT_PROVIDER=paystack and PAYSTACK_TRANSFERS_ENABLED=true; publish prices/limits, configure fee reserve and bank hold, then unpause the test treasury policy. These are test-only actions, not live approval.

## Dashboard and webhook

Production route verified in source: POST **https://rushbox-production.up.railway.app/api/payments/webhook**. Callback: **https://rushbox-production.up.railway.app/api/payments/return**. The same route can be configured in the dashboard's test section only when that deployment is in test mode; do not mix live and test credentials/environments in one running process. Use a separate staging service for simultaneous environments.

Reuse existing charge.success and transfer.success/failed/reversed handling. The dedicated secret verifies timestamped Paystack-Signature over exact raw bytes with a five-minute freshness window. Legacy x-paystack-signature HMAC-SHA512 uses the API secret only when a dedicated secret is not configured. Valid events are persisted and independently verified through Paystack before final ledger effects; duplicate processing is idempotent. Keep webhook secret rotation consistent with the environment. Preserve dashboard customer-paid fee settings and application fee bearer=customer; actual dashboard settings were not changed or reverified against this account in this task.

Keep provider transfer OTP/security controls enabled. The code never calls disable_otp. If the business requires fully unattended live payouts, obtain explicit Paystack authorization for that operating model and an account-approved secure mechanism; do not treat this implementation as authorization to disable OTP. Review approved account funding instructions and transfer fees in the dashboard, configure the reserve conservatively, and confirm the real settlement schedule there. Do not assume payment collections refill the PT transfer balance.

Before any future live activation: obtain written provider approval covering collections, wallet funding, transfers and automation; verify bank recipients, source account and fees; confirm webhook delivery/finality/recovery, security grants/MFA, pricing, reserves, reconciliation and staged real-device acceptance. The existing live flags and the new automation flag are independent safeguards and must not be switched on merely because code was deployed.

## Operational limits and rollback

The existing payout gate also blocks verification/recovery while transfers are disabled. An attempted change to allow in-flight verification after deactivation was automatically rejected before execution; the existing gate remains. Reconcile outstanding transfers under their approved configuration before disabling that configuration. If already disabled with in-flight references, pause new submissions and perform an authorized recovery review; do not reissue the payment or manually credit twice. This is a remaining technical limitation, not a claim of uninterrupted recovery after all flags are turned off.

Provider history coverage is paginated/observed, bank confirmation requires independently checked evidence, and notifications currently use in-app delivery. Manual bank statements are not a banking API. The backend was not deployed, and real Paystack account permissions, PT balance, provider fees, dashboard values or deposits were not tested with live funds.

Deploy a tagged verified build only after review; back up data and keys and run health/auth/WebSocket/test-payment smoke checks. Roll back by pausing new withdrawals first, retaining all holds/references/evidence, and reverting source/application artifacts. Never delete pt records, financial journals, bank versions or audit history to roll back. Old code must not execute requests that bypass the treasury reservation check. No down migration is needed because existing schema is reused.

See `docs/paystack/PT-IMPLEMENTATION-REPORT.md` in the repository for the changed-file inventory, validation results and APK details.
