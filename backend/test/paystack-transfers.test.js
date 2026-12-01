import test from "node:test";
import assert from "node:assert/strict";
import { RideStore } from "../src/ride-store.js";
import { FinancialLedger } from "../src/financial-ledger.js";
import { FinancialPricing } from "../src/financial-pricing.js";
import { FinancialOperations } from "../src/financial-operations.js";
import { PaystackTransfers } from "../src/paystack-transfers.js";
import { pricingFixture } from "./support/financial-fixture.js";
function setup(t, kind = "DRIVER_AVAILABLE") {
  const store = new RideStore(":memory:");
  t.after(() => store.close());
  const ledger = new FinancialLedger(store, { environment: "test" });
  const pricing = new FinancialPricing(ledger);
  pricing.publish("admin", {
    config: pricingFixture(),
    effectiveAt: "now",
    reason: "Set payout test configuration",
  });
  const finance = new FinancialOperations(ledger, pricing);
  finance.requireActive = () => {};
  finance.partners = { open: JSON.parse };
  const bank = {
    id: "bank-1",
    ownerId: "partner-1",
    status: "VERIFIED",
    version: 1,
    encrypted: JSON.stringify({
      accountName: "QA Partner",
      accountNumber: "0123456789",
      bankCode: "058",
    }),
  };
  finance.save("banks", bank);
  ledger.post(
    "earnings",
    [
      { kind: "BANK_CLEARING", debitKobo: 100000 },
      { kind, owner: bank.ownerId, creditKobo: 100000 },
    ],
    {},
  );
  const row = finance.reserveWithdrawal(
    bank.ownerId,
    kind,
    { requestId: "withdraw-request-0001", amountKobo: 20000 },
    bank,
  );
  finance.reviewWithdrawal("admin-1", row.id, {
    status: "APPROVED",
    reason: "Independent approval test",
  });
  let status = "pending";
  let submissions = 0;
  let timeout = false;
  finance.payments = {
    provider: {
      call: async (path, body) => {
        if (path.startsWith("/bank/resolve"))
          return { account_number: "0123456789", account_name: "QA Partner" };
        if (path === "/transferrecipient")
          return {
            recipient_code: "RCP_fixture",
            active: true,
            details: { account_number: "0123456789", bank_code: "058" },
          };
        if (path === "/transfer") {
          submissions++;
          if (timeout) throw Error("timeout");
          return { transfer_code: "TRF_fixture", status };
        }
        if (path.startsWith("/transfer/verify/")) {
          const current = finance.get("withdrawals", row.id);
          return {
            id: 987,
            reference: current.transferReference,
            amount: 20000,
            currency: "NGN",
            domain: "test",
            recipient: { recipient_code: "RCP_fixture" },
            status,
            transfer_code: "TRF_fixture",
          };
        }
        throw Error("Unexpected endpoint " + path);
      },
    },
  };
  const transfers = new PaystackTransfers(
    finance,
    {},
    { enabled: true, liveApproved: false },
  );
  return {
    finance,
    ledger,
    row,
    transfers,
    submissions: () => submissions,
    status: (value) => (status = value),
    timeout: () => (timeout = true),
  };
}
test("partner Paystack transfers reserve pending funds, settle only verified success and reconcile reversals once", async (t) => {
  const f = setup(t);
  await f.transfers.send("admin-2", f.row.id, "Approved test withdrawal");
  assert.equal(f.ledger.balance("WITHDRAWAL_RESERVED", f.row.id), 21000);
  assert.equal(f.finance.get("withdrawals", f.row.id).status, "PROCESSING");
  await f.transfers.send("admin-2", f.row.id, "Retry only checks original reference");
  assert.equal(f.submissions(), 1);
  f.status("success");
  await f.transfers.reconcile(f.row.id);
  await f.transfers.reconcile(f.row.id);
  assert.equal(f.finance.get("withdrawals", f.row.id).status, "PAID");
  assert.equal(f.ledger.balance("WITHDRAWAL_RESERVED", f.row.id), 0);
  f.status("reversed");
  await f.transfers.reconcile(f.row.id);
  await f.transfers.reconcile(f.row.id);
  assert.equal(f.finance.get("withdrawals", f.row.id).status, "REVERSED");
  assert.equal(f.ledger.balance("DRIVER_AVAILABLE", "partner-1"), 100000);
  for (const row of f.ledger.trialBalance())
    assert.ok(
      Number.isSafeInteger(row.creditKobo) && Number.isSafeInteger(row.debitKobo),
    );
});
test("unknown transfer submission is never duplicated and confirmed failure releases reservation", async (t) => {
  const f = setup(t, "RIDER_AVAILABLE");
  f.timeout();
  await assert.rejects(f.transfers.send("admin-2", f.row.id, "Timeout fixture"));
  assert.equal(f.ledger.balance("WITHDRAWAL_RESERVED", f.row.id), 21000);
  await f.transfers.send("admin-2", f.row.id, "Recover original reference");
  assert.equal(f.submissions(), 1);
  f.status("failed");
  await f.transfers.reconcile(f.row.id);
  await f.transfers.reconcile(f.row.id);
  assert.equal(f.ledger.balance("RIDER_AVAILABLE", "partner-1"), 100000);
});
test("restaurant settlement uses the same verified payout pipeline without mixing revenue", async (t) => {
  const f = setup(t, "RESTAURANT_AVAILABLE");
  f.status("success");
  await f.transfers.send("admin-2", f.row.id, "Restaurant settlement approval");
  assert.equal(f.finance.get("withdrawals", f.row.id).status, "PAID");
  assert.equal(f.ledger.balance("RESTAURANT_AVAILABLE", "partner-1"), 79000);
  assert.equal(f.ledger.balance("PLATFORM_REVENUE"), 1000);
});
test("transfers require enablement and owner cannot approve own payout", async (t) => {
  const f = setup(t);
  await assert.rejects(
    f.transfers.send("partner-1", f.row.id, "Forbidden payout"),
    /approved/,
  );
  const disabled = new PaystackTransfers(f.finance, {}, { enabled: false });
  await assert.rejects(disabled.send("admin-2", f.row.id, "Not enabled"), /not enabled/);
});
