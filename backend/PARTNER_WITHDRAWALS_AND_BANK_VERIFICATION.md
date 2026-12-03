# Partner automatic withdrawals and onboarding bank verification

Implemented locally on 3 December 2026. The existing backend already supported conditional automatic/hybrid payouts, but its general policy defaulted to manual approval. The onboarding application used typed bank/name/number fields without provider verification. Production policy/secret settings were not read or changed by this implementation, and no real transfer was initiated.

## Result

New authenticated driver/rider self-service withdrawal requests use a separate partner approval policy, default AUTOMATIC. The request is checked against the relevant DRIVER_AVAILABLE or RIDER_AVAILABLE earnings account and atomically reserved before automatic processing. Customer wallets, pending earnings, shopping reserves and other people's balances are not withdrawal sources. Company fleet compensation and independent-partner earning calculations remain unchanged.

Older requests and restaurant withdrawals retain their existing general approval policy. They are not retroactively converted into automatic requests. The new internal automaticPartnerRequest marker is set by the authenticated server route, not trusted from client JSON; it cannot grant automatic restaurant payouts. Admin can switch new partner requests to MANUAL or HYBRID separately from the restaurant/existing-request policy.

Automatic does not mean bypassing safeguards. The system still requires:

- Active approved membership and the correct service/earnings account.
- Password reauthentication and explicit withdrawal confirmation.
- A verified, unchanged payout bank, current bank version and the configured bank-change hold.
- Sufficient available earnings including the disclosed withdrawal fee.
- Published minimum, maximum and daily limits, plus cleared recovery/debt restrictions.
- Active finance rollout, enabled transfers, live-transfer approval and separate live-automation approval.
- An unpaused treasury, configured provider fee reserve and sufficient observed Paystack NGN transfer balance after commitments and operational reserves.
- Any existing dual-approval/risk thresholds. These are preserved, not silently disabled.

A new eligible request is processed immediately through the existing Paystack recipient/transfer pipeline. Insufficient provider transfer funds leave it awaiting funds with the earnings reservation retained; the existing monitor retries eligible queued requests when funds become available. Processing, OTP, timeout or transfer acceptance is never displayed/accounted as paid. Verified provider success consumes the reservation; verified failure/reversal follows existing idempotent release/reconciliation rules.

Concurrent processing of the same withdrawal now shares one in-flight operation. Transfer reference is persisted before provider submission and reused for reconciliation. New references use lowercase provider-compatible characters; older persisted references are not rewritten. After asynchronous recipient verification, the backend rechecks bank status/version, membership and automatic policy immediately before recording/submitting the transfer. A changed bank, suspension or authorization change blocks submission.

## Bank application form

Both taxi-driver and delivery-rider applications now use the shared bank-verification card:

1. Choose a bank from the backend Paystack bank list.
2. Enter a ten-digit account number and confirm ownership/authorized use.
3. Select Verify bank account.
4. The backend resolves the account through Paystack and returns its account holder name. The applicant cannot type a replacement verified name.
5. Save/resume retains verification. Changing bank code, number, bank name or account name invalidates the proof and requires verification again.

New submissions, including older editable drafts submitted after deployment, require a valid backend verification bound to those exact saved details and the current payment environment. An editable, owned application and a still-valid session are checked before committing the asynchronous provider result. A client-supplied verification flag cannot authorize submission. Applications already submitted under the old contract are preserved for existing review; unverified legacy bank details are never automatically imported as verified payout destinations.

Bank verification does not approve the partner or send money. Admin approval of a verified application can link the verified bank to the partner's payout account. It does not replace an existing payout destination when another service is approved. A legal-name mismatch creates IDENTITY_REVIEW and prevents automatic withdrawals until resolved through the existing bank-review process. Bank-change/security hold rules still apply, including the first linked destination under the configured policy.

Bank/account details remain encrypted using the existing partner encryption key. Audit records contain masked account references, not full numbers or credentials. The proof is backend-generated and environment-bound. Mock mode explicitly labels verification as simulated; live/test provider modes call Paystack. A malformed/older backend response shows an unavailable message instead of crashing the form.

## Admin and API changes

Finance & Revenue → Reconciliation & operations → Withdrawal policy now separately shows:

- Restaurant / existing request approval mode.
- New driver and rider request mode (AUTOMATIC, MANUAL or HYBRID).

Existing Super Admin policy authorization, fresh MFA, audit records, emergency pause, limits and fee reserve are preserved.

Endpoints:

- POST /api/partners/banks — authenticated application bank list.
- POST /api/partners/bank-verify — owned editable application, saved bankCode/accountNumber and ownershipConfirmed; returns provider-resolved accountName and verification status.
- Existing POST /api/finance/withdraw — new driver/rider requests opt into the partner policy internally; restaurants retain their current contract.
- Existing GET /api/finance/summary returns the relevant withdrawal policy mode for the authenticated finance context.
- Existing Paystack signed webhook and independent transfer verification remain in use at https://rushbox-production.up.railway.app/api/payments/webhook.

No SQL migration/reset is required. Existing application JSON, encrypted fields, environment-scoped finance_records, journal transactions and idempotent references are extended safely.

## Production configuration

Deploy the updated backend and admin, then the updated mobile APK. Preserve the PostgreSQL database, persistent storage, encryption keys, existing payment/OTP/Maps/LiveKit settings and published business prices. Keep the existing single-writer backend deployment architecture; do not add duplicate independent payout workers.

For LIVE automatic transfers the existing Railway variables must include:

    FINANCE_PAYOUT_PROVIDER=paystack
    PAYSTACK_TRANSFERS_ENABLED=true
    PAYSTACK_LIVE_TRANSFERS_ENABLED=true
    PAYSTACK_LIVE_AUTOMATED_WITHDRAWALS_APPROVED=true
    FINANCE_MANUAL_PAYOUTS_APPROVED=true

The last name is a legacy technical gate also required by the current withdrawal reservation engine; it does not force manual approval for new driver/rider requests. Keep PAYMENTS_MODE=live and the correct server-only live Paystack key for live operation. This update does not expose or modify those credentials, enable customer wallet funding, or change unrelated live activation settings.

Publish the appropriate withdrawal limits/fee, activate the ledger through the existing workflow, set the partner mode to Automatic, unpause treasury and configure the real operational/transfer-fee reserves. Existing dual-approval thresholds may still send exceptional requests for review. Do not invent balances or deposit amounts: the business must actually fund the Paystack transfer balance.

You confirmed on 3 December that Paystack's per-transfer OTP confirmation is disabled. Fully automatic completion requires this setting to remain disabled (or an appropriate provider-supported automated approval arrangement). Transfer product eligibility, provider balance and bank-processing outcomes still apply. See [Paystack single transfers](https://paystack.com/docs/transfers/single-transfers/) and [account verification](https://paystack.com/docs/api/verification/).

## Files

Backend: src/paystack-treasury.js, src/paystack-transfers.js, src/financial-operations.js, src/financial-bank-accounts.js, src/partners.js, src/server.js, and PAYSTACK_PT_TRANSFERS.md.

Admin: components/paystack-treasury.tsx.

Mobile: new lib/features/partner_onboarding/bank_verification_card.dart; updated onboarding_page.dart and features/payments/partner_finance_page.dart. Existing draft autosave is retained.

Tests: new backend/test/onboarding-bank-verification.test.js and mobile/test/onboarding_bank_test.dart; extended treasury/transfer tests, ride HTTP onboarding fixture, Flutter real-backend integration and existing screen-review fixtures.

## Acceptance checks

After deployment, use an approved test driver/rider with a verified payout bank. Check the displayed available earnings, fee, payout bank and net transfer amount before confirming one small withdrawal. Confirm one durable request/reference, automatic processing, then verified success and the correct reserved/available balances. Repeat with insufficient earnings, unavailable transfer funds, emergency pause, bank change, identity review, suspension, timeout and duplicate callbacks. These must not create duplicate transfers or negative available balances.

For onboarding, verify a real account, confirm the provider name, save and resume, edit the number and confirm verification is cleared. An unverified draft must not submit. Admin approval must not silently replace a different existing payout bank.

Automated tests use isolated fixtures and provider stubs. They do not prove a real live bank transfer or a live account-name resolution. Production activation/deployment and controlled real-money acceptance remain separate from local verification.

## Verification results — 3 December 2026

- Backend syntax/build check passed. Final full backend suite: 286 passed, 0 failed, 1 optional test skipped (287 total).
- Final real PostgreSQL payment/provider suite: 62 passed, 0 failed/skipped, including the new onboarding and automatic-payout cases.
- Final focused transfer/treasury/onboarding security tests: 24 passed. These include concurrent automatic requests, final suspension/bank changes, unchanged references, provider-compatible reference characters and cached-recipient bank-name revalidation.
- Full Flutter suite: 128 passed, 0 failed. Real HTTP/HTTPS backend onboarding tests now resolve the bank account before application submission. The new bank widget test verifies canonical provider names, ownership consent and invalidation on edits. Existing finance, wallet, booking, chat and calling tests remain passing.
- Flutter formatting and static analysis passed with no issues.
- Admin production build/TypeScript checking passed; 17 admin tests passed. Authenticated browser checks passed for payment controls, policy sections, readable details, light/dark appearance and narrow layout with no raw JSON viewer or browser errors.
- New transfers resolve the bank account against the provider even when a recipient code has been cached. A changed provider account name blocks a fresh submission. Already-submitted transfers continue reconciling their original reference.
- Android APK build and signature verification passed. Existing Kotlin plugin upgrade warnings remain unrelated future toolchain work. No new Flutter or backend package dependency was needed for this change.

APK: ../output/apk/RushBox-APK-42.apk (0.1.0+42, debug test build). The current repository version 42 was preserved. The compiled production backend origin and bank-verification screen were checked; the old LAN address is absent. No custom development CA is included. SHA-256: 44D4240B954A4471AEB46A9B2A4E3B2F45A3FB672635D83B6459B555046D6A56. Machine-readable receipt: RushBox-APK-42.json beside the APK.

The APK was prepared for testing; this task did not install it, deploy production code, change Railway variables, unpause treasury, fund Paystack or initiate a live payout. Real provider account resolution and a controlled live withdrawal still require deployment and acceptance testing. iOS was not built on this Windows workstation; no new native iOS permission/dependency was introduced.
