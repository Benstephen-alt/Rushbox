# Service payment workflows — implementation and deployment

Implemented locally on 2 December 2026. Production has not been deployed or financially modified by this change.

## Service rules

| Service | Request / dispatch | Payment eligibility | Fulfilment / completion |
| --- | --- | --- | --- |
| Taxi | Unpaid request permitted | Assigned driver verifies arrival at destination | Physical arrival leaves ARRIVED_AWAITING_PAYMENT; verified payment closes trip and settles earnings |
| Send Package | Unpaid request permitted | Assigned rider verifies arrival at pickup | ARRIVED_AT_PICKUP_AWAITING_PAYMENT blocks collection; paid booking returns to RIDER_ARRIVED |
| Errand | Draft remains private; full wallet payment required before dispatch | Upfront service fee plus shopping budget | Shopping reserve is separate from service escrow; reconciliation releases unused reserve |
| Food | Full verified payment required before dispatch or preparation | Upfront existing checkout | Existing fulfilment, settlement and refund lifecycle retained |

Taxi customers cannot start another taxi while the prior journey remains outstanding. Unpaid fares and shopping reserves are not platform revenue. No customer action can mark a payment successful. Paystack wallet top-up and explicit Complete Payment remain the supported wallet-first flow; opening an invoice never silently deducts funds.

Arrival validation uses the assigned approved partner, fresh GPS (120 seconds maximum age, no more than 10 seconds future), accuracy up to 100 metres when supplied, and a location within 200 metres of the correct pickup/destination. Admin exceptions require service-specific permission, a reason and an audit record. Corrected taxi destinations are repriced through existing backend pricing. An explicit write-off closes an uncollectible taxi without inventing payment or partner earnings.

## Persistence and accounting

New taxi/package bookings use paymentWorkflowVersion 3. New funded shopping budgets use budgetWorkflowVersion 2 and WALLET_RESERVED custody. Existing paid bookings retain their original contract and cannot be charged again; legacy OUTSIDE_APP shopping budgets retain their original reconciliation path. Old unpaid errand quotes must be refreshed before entering the new funded workflow.

No new SQL DDL is required for this workflow: existing versioned booking payloads, finance_records and journal tables hold these records. Existing unrelated errand voice-note migrations are not part of this payment change. Run the repository's normal migration command for the deployed baseline; do not reset or re-import production.

The errand wallet debit funds two distinct liabilities: BOOKING_ESCROW for the service and ERRAND_BUDGET for purchases. The approved shopping reserve is unavailable for other orders. Shopping cash custody uses ERRAND_ADVANCE, with confirmed disbursement and returned-cash journal records. Purchase approval consumes the budget against that advance. Shopping funds never enter rider withdrawable earnings or service revenue. The original configured service split is preserved.

Disbursement controls record independently confirmed external bank/cash movement with evidence; they do not execute an automatic provider transfer. Admin must supply funds, retain evidence, review receipts and record any returned cash before reconciliation. Pending receipts and outstanding advances block release. Cancellation returns unused shopping money and eligible service escrow while retaining reviewed incurred purchases. Repeated release, payment, expense submission and retry cannot repeat deductions/refunds.

Serialized financial commits, integer kobo amounts, verified payment binding, stable request references, invoice reuse and unique journal references prevent duplicate processing. Provider signature verification and recovery remain in the existing payment engine. Durable service notifications are staged with financial changes, replayed after commit and deduplicated after restart. Existing Socket.IO updates refresh connected clients.

## API integration

Existing ride/package creation, partner actions, quotes, wallet checkout, top-up, payment verification and state endpoints are reused. Arrival checkout sends payload.serviceBookingId for the existing booking; it does not create a second job. Eligibility is checked before quote generation and again inside the financial transaction. Verified payment amount, owner, service and invoice must match.

Authenticated POST endpoints added:

- /api/errands/budget/view — owned/assigned budget summary; body id.
- /api/errands/budget/receipt — assigned rider uploads validated encrypted JPG/PNG/PDF receipt (5 MB backend cap; existing mobile picker cap 3 MB).
- /api/errands/budget/read-receipt — authorized receipt preview; body id.
- /api/errands/budget/update — assigned rider expense, additional funds, unavailable or shopping-complete update, with stable requestId.
- /api/errands/budget/approve — owning customer explicitly approves/declines requestId. Insufficient balance requires wallet funding before retry.

Admin finance-v2 data adds unpaidJourneys, budgets, shoppingExpenses, shoppingRequests and shoppingDisbursements. POST actions under /api/admin/finance-v2/:operation:

- shopping-finance: disburse, return-cash, approve-expense, reject-expense, with amount/evidence/reason and stable operation reference.
- shopping-receipt: authorized encrypted receipt retrieval.
- service-arrival-exception: audited GPS/destination resolution.
- unpaid-taxi-writeoff: explicit confirmWriteOff plus exact amount and reason; rejects a verified unbound payment awaiting recovery.

The admin proxy continues using the existing API contract. Shopping operations require finance.cash.reconcile; arrival exceptions require taxi.disputes.resolve or delivery.disputes.resolve for the actual service. Write-off requires both taxi.disputes.resolve and finance.cash.reconcile. Existing fresh-MFA and audit rules apply. Finance read access remains scoped.

## Mobile and admin experience

Customer taxi/package requests skip initial checkout. Eligible arrival opens the saved payment screen automatically when its screen is active; an outstanding-payment card also provides manual resume. Home/activity and app-resume refresh recover outstanding invoices. Partner screens display waiting for payment and prevent collection or completion before verification.

The shared shopping page shows reserved, spent and refunded amounts, additional-funds approvals, rider shopping updates and camera/gallery/file receipt preview. Retry references persist securely. Existing light/dark themes, map screens, chat and calling are retained. Admin Reconciliation & operations shows readable journey queues, arrival exceptions, write-offs, shopping reserves, receipts, additional requests and disbursement history; it contains no raw JSON viewer.

## Main modified components

Backend additions: src/service-payment-workflow.js and src/errand-budgets.js. Updated src/server.js, ride-engine.js, package-engine.js, ride-store.js, payments.js, wallet-checkouts.js, financial-runtime.js, financial-operations.js, financial-ledger.js, admin-api.js, admin-permissions.js and admin-rbac.js.

Flutter: features/payments/booking_checkout.dart and wallet_checkout_page.dart; taxi controller/customer/partner pages and presentation; package pages/presentation; customer/customer_pages.dart; errands customer/partner pages and new errand_shopping_page.dart; shared payment labels. Updated lifecycle integration, focused widget tests and affected ride/partner golden expectations.

Admin: new components/service-payment-operations.tsx, integrated in finance-revenue.tsx. Browser validation extended in scripts/check-paystack-admin.mjs.

Backend tests: service-payment-workflow.test.js plus ride-http.test.js, payment-http.test.js, financial-rollout.test.js and isolated support/seed-service-finance.mjs. The seed refuses non-temporary databases and is not a production migration.

## Deployment and acceptance

1. Back up production SQL and persisted operational state/uploads. Keep existing encryption keys and environment isolation.
2. Deploy the updated backend and admin together, using the existing persistent database/storage and single-writer deployment architecture. Do not run old backend workers against new workflow records.
3. Keep existing Paystack webhook/callback and secrets unchanged. This task does not enable funding, transfers or alter live approval flags.
4. Deploy the matching APK only after the backend is updated. APK 39 targets https://rushbox-production.up.railway.app; it does not deploy that backend.
5. Test real phones: taxi arrival/payment, package pickup/payment/collection, errand reserve/receipt/additional approval/reconciliation and food upfront checkout. Test network loss, resume and customer/partner notifications with controlled amounts.
6. Rollback requires preserving/finishing new outstanding workflows; do not blindly roll back to code that treats physical completion as paid completion.

Windows verification cannot establish iOS signing/build, iOS device behavior or App Store readiness. Background/locked-phone push still requires the previously unconfigured Firebase/APNs services. Foreground realtime plus persisted in-app resume is covered; a killed app cannot display a payment screen until reopened. Real GPS movement and real Paystack banking outcomes require staging/production device acceptance. No real payment was initiated for automated tests.

## Verification results — 2 December 2026

- Backend JavaScript build/syntax check passed.
- Full backend suite: 276 passed, 0 failed, 1 optional PostgreSQL test skipped in SQLite mode (277 total).
- Dedicated real PostgreSQL run: 55 provider/service lifecycle tests and 111 core tests passed, 0 failed/skipped.
- Admin production build and TypeScript checking passed; all 17 admin tests passed. The final scoped-finance permission adjustment was additionally checked by all 11 backend admin RBAC tests.
- Authenticated Playwright browser check passed: payment controls, service payment queues, reserved shopping funds, no Technical Details JSON, light/dark and 390-pixel layout, no browser errors or page horizontal overflow. Screenshots: ../docs/paystack/admin/treasury-light.png, treasury-dark.png and treasury-mobile.png.
- Flutter static analysis: no issues. Full suite: 106 passed, 0 failed. Includes real backend HTTP/HTTPS authentication and sockets, all four service flows, light/dark shopping consent and explicit wallet completion/recovery. Affected ride/partner goldens were updated to the new unpaid request / arrival-payment behavior.
- APK 39 (0.1.0+39), debug test build, built successfully. APK signature verified (v2). Compiled Railway HTTPS origin verified and old LAN origin absent. Output: ../output/apk/RushBox-APK-39.apk; machine-readable receipt alongside it. SHA-256: 45856C9933A9E8EF68D6FF21704543FD5A4CA8063950CAFA3A2B085097EB6F70.
- Android build emitted a future Kotlin plugin migration warning for flutter_webrtc/livekit_client/pdfx; it did not fail the current build. Dependencies were not broadly upgraded for this financial change.
- iOS build/signing and real device acceptance were not performed on this Windows machine. APK was not installed and production code was not deployed by this task.

Test output is retained locally in .tools/service-workflow-*-final.log and .tools/service-workflow-apk39-build.log. No production database reset, secret exposure, live charge or automated transfer was performed.

