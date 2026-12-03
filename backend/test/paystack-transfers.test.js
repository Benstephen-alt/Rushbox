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
  let providerFee = 0;
  let initiation = null;
  let verifyMissing = null;
  const providerError = (httpStatus, message) =>
    Object.assign(new Error("Paystack could not confirm this request."), {
      status: 502,
      providerHttpStatus: httpStatus,
      providerMessage: message,
      providerRejected:
        httpStatus >= 400 && httpStatus < 500 && ![408, 429].includes(httpStatus),
    });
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
          assert.match(body.reference, /^[a-z0-9_-]{16,50}$/);
          submissions++;
          if (timeout) throw Error("timeout");
          if (initiation) throw providerError(...initiation);
          return { transfer_code: "TRF_fixture", status };
        }
        if (path.startsWith("/transfer/verify/")) {
          if (verifyMissing) throw providerError(...verifyMissing);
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
            fee_charged: providerFee,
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
    fee: (value) => (providerFee = value),
    refuse: (httpStatus, message) => (initiation = [httpStatus, message]),
    verifyMissing: (value) => (verifyMissing = value),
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
test("verified provider fees post once and delayed contradictory outcomes require review without double refunds", async (t) => {
  const f = setup(t);
  f.fee(2500);
  await f.transfers.send("admin-2", f.row.id, "Approved isolated transfer");
  f.status("success");
  await f.transfers.reconcile(f.row.id);
  await f.transfers.reconcile(f.row.id);
  assert.equal(f.ledger.balance("TRANSFER_EXPENSE"), 2500);
  const balance = f.ledger.balance("DRIVER_AVAILABLE", "partner-1");
  f.status("failed");
  await assert.rejects(() => f.transfers.reconcile(f.row.id), /review/);
  assert.equal(f.finance.get("withdrawals", f.row.id).reviewRequired, true);
  assert.equal(f.ledger.balance("DRIVER_AVAILABLE", "partner-1"), balance);
});
test("a transfer Paystack refused is released only once Paystack confirms it does not exist", async (t) => {
  const f = setup(t);
  f.refuse(400, "You cannot initiate third party payouts at this time");
  f.verifyMissing([500, ""]);
  await assert.rejects(f.transfers.send("admin-2", f.row.id, "Refused fixture"));
  let row = f.finance.get("withdrawals", f.row.id);
  assert.equal(row.status, "PROCESSING");
  assert.equal(row.providerStatus, "INITIATION_REJECTED");
  assert.equal(
    row.providerMessage,
    "You cannot initiate third party payouts at this time",
  );
  // An uncertain verification keeps the funds reserved.
  await assert.rejects(f.transfers.reconcile(f.row.id));
  assert.equal(f.ledger.balance("WITHDRAWAL_RESERVED", f.row.id), 21000);
  // Paystack confirms no transfer exists: funds return to the partner once.
  f.verifyMissing([404, "Transfer not found"]);
  await f.transfers.recover();
  row = f.finance.get("withdrawals", f.row.id);
  assert.equal(row.status, "FAILED");
  assert.equal(row.providerStatus, "REJECTED");
  assert.equal(f.ledger.balance("WITHDRAWAL_RESERVED", f.row.id), 0);
  assert.equal(f.ledger.balance("DRIVER_AVAILABLE", "partner-1"), 100000);
  await assert.rejects(f.transfers.reconcile(f.row.id));
  assert.equal(f.ledger.balance("DRIVER_AVAILABLE", "partner-1"), 100000);
  assert.equal(f.submissions(), 1);
});
test("uncertain initiation failures are never released, even if verification finds nothing", async (t) => {
  for (const [httpStatus, timedOut] of [
    [500, false],
    [429, false],
    [0, true],
  ]) {
    const f = setup(t);
    if (timedOut) f.timeout();
    else f.refuse(httpStatus, "Server error");
    f.verifyMissing([404, "Transfer not found"]);
    await assert.rejects(f.transfers.send("admin-2", f.row.id, "Uncertain fixture"));
    await f.transfers.recover();
    const row = f.finance.get("withdrawals", f.row.id);
    assert.equal(row.status, "PROCESSING");
    assert.equal(row.providerStatus, "UNCONFIRMED");
    assert.equal(f.ledger.balance("WITHDRAWAL_RESERVED", f.row.id), 21000);
  }
});
test("a failed check after an accepted transfer is never treated as a refusal", async (t) => {
  const f = setup(t);
  f.verifyMissing([404, "Transfer not found"]);
  await assert.rejects(f.transfers.send("admin-2", f.row.id, "Accepted then lagging"));
  await f.transfers.recover();
  const row = f.finance.get("withdrawals", f.row.id);
  assert.equal(row.status, "PROCESSING");
  assert.equal(row.providerStatus, "PENDING");
  assert.equal(f.ledger.balance("WITHDRAWAL_RESERVED", f.row.id), 21000);
  f.verifyMissing(null);
  f.status("success");
  await f.transfers.reconcile(f.row.id);
  assert.equal(f.finance.get("withdrawals", f.row.id).status, "PAID");
});

test("bank replacement or suspension during recipient verification cannot submit a transfer", async (t) => {
  for (const change of ["bank", "suspension"]) {
    const f = setup(t);
    f.transfers.recipient = async () => {
      if (change === "bank")
        f.finance.save("banks", {
          ...f.finance.get("banks", f.row.bankId),
          status: "SUPERSEDED",
        });
      else f.finance.partners.membership = () => ({ status: "SUSPENDED" });
      return "RCP_fixture";
    };
    await assert.rejects(
      () =>
        f.transfers.send(
          "admin-2",
          f.row.id,
          "Check final authorization before provider submission",
        ),
      /changed|Active partner/,
    );
    assert.equal(f.submissions(), 0);
    assert.equal(f.finance.get("withdrawals", f.row.id).status, "APPROVED");
    assert.equal(f.ledger.balance("WITHDRAWAL_RESERVED", f.row.id), 21000);
  }
});

test("a cached recipient cannot bypass current provider bank-name verification", async (t) => {
  const f = setup(t);
  f.finance.save("paystackRecipients", {
    id: f.row.bankId,
    bankVersion: 1,
    code: "RCP_fixture",
  });
  const provider = f.finance.payments.provider;
  const call = provider.call;
  provider.call = async (path, body) =>
    path.startsWith("/bank/resolve")
      ? { account_number: "0123456789", account_name: "Different Account Holder" }
      : call(path, body);
  await assert.rejects(
    () => f.transfers.send("admin-2", f.row.id, "Reject changed provider bank identity"),
    /verification changed/,
  );
  assert.equal(f.submissions(), 0);
});
