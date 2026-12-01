import test from "node:test";
import assert from "node:assert/strict";
import { financialFixture, pricingFixture } from "./support/financial-fixture.js";
import { FinancialPricing } from "../src/financial-pricing.js";
import { FinancialOperations } from "../src/financial-operations.js";
import { FinancialSubscriptions } from "../src/financial-subscriptions.js";

function fixture(t) {
  const { ledger, store } = financialFixture(t);
  let time = Date.now();
  ledger.now = () => time;
  const pricing = new FinancialPricing(ledger);
  pricing.publish("admin", {
    config: pricingFixture(),
    effectiveAt: "now",
    reason: "Configure isolated financial test environment",
  });
  const operations = new FinancialOperations(ledger, pricing);
  return {
    ledger,
    store,
    pricing,
    operations,
    subscriptions: new FinancialSubscriptions(operations),
    advance: (milliseconds) => {
      time += milliseconds;
    },
  };
}
function paid(id, amountMinor, extra = {}) {
  return {
    id,
    amountMinor,
    environment: "mock",
    status: "PAID",
    customerId: "customer",
    reference: `verified-${id}`,
    purpose: "checkout",
    choice: "direct",
    ...extra,
  };
}

test("cash receipts record platform debt without fake wallet or withdrawable cash earnings", (t) => {
  const { ledger, pricing, operations } = fixture(t);
  const snapshot = pricing.quote("taxi", { partnerFareKobo: 350000 });
  const collection = {
    bookingId: "cash-trip",
    partnerId: "driver",
    service: "taxi",
    collectedKobo: snapshot.totalKobo,
    snapshot,
  };
  const record = operations.recordCash(collection);
  operations.recordCash(collection);
  assert.equal(ledger.balance("CASH_CHARGE_RECEIVABLE", "driver"), 20000);
  assert.equal(ledger.balance("PLATFORM_REVENUE"), 20000);
  assert.equal(ledger.balance("DRIVER_AVAILABLE", "driver"), 0);
  assert.equal(ledger.balance("CUSTOMER_WALLET", "customer"), 0);
  assert.throws(
    () => operations.recordCash({ ...collection, collectedKobo: 1 }),
    /match/,
  );
  const receipt = {
    amountKobo: 10000,
    reference: "verified-bank-receipt-1",
    reason: "Confirmed service charge remittance from driver",
  };
  operations.reconcileCash("admin", record.id, receipt);
  operations.reconcileCash("admin", record.id, receipt);
  assert.equal(ledger.balance("CASH_CHARGE_RECEIVABLE", "driver"), 10000);
  assert.throws(
    () =>
      operations.reconcileCash("admin", record.id, {
        ...receipt,
        reference: "verified-bank-receipt-2",
        amountKobo: 11000,
      }),
    /exceeds/,
  );
  assert.throws(
    () => operations.reconcileCash("admin", record.id, { ...receipt, amountKobo: 9000 }),
    /already/,
  );
  assert.equal(
    operations.reconcileCash("admin", record.id, {
      ...receipt,
      reference: "verified-bank-receipt-2",
    }).status,
    "SETTLED",
  );
  assert.equal(ledger.balance("CASH_CHARGE_RECEIVABLE", "driver"), 0);
  assert.equal(ledger.balance("PLATFORM_REVENUE"), 20000);
});

test("verified funding is idempotent; wallet checkout reserves funds without revenue", (t) => {
  const { ledger, pricing, operations } = fixture(t);
  const funding = paid("fund-1", 500000, { purpose: "funding" });
  operations.verifiedFunding(funding);
  operations.verifiedFunding(funding);
  assert.equal(ledger.balance("CUSTOMER_WALLET", "customer"), 500000);
  assert.throws(
    () => operations.verifiedFunding({ ...funding, status: "PENDING" }),
    /Verified/,
  );
  assert.throws(
    () => operations.verifiedFunding({ ...funding, amountMinor: 600000 }),
    /different/,
  );
  const snapshot = pricing.quote("taxi", { partnerFareKobo: 350000 });
  const payment = paid("ride-1", snapshot.totalKobo, { choice: "wallet" });
  operations.hold(payment, snapshot);
  operations.hold(payment, snapshot);
  assert.equal(ledger.balance("CUSTOMER_WALLET", "customer"), 130000);
  assert.equal(ledger.balance("BOOKING_ESCROW", "ride-1"), 370000);
  assert.equal(ledger.balance("PLATFORM_REVENUE"), 0);
  assert.throws(
    () =>
      operations.hold(paid("ride-2", snapshot.totalKobo, { choice: "wallet" }), snapshot),
    /Insufficient/,
  );
  assert.equal(operations.get("allocations", "ride-2"), null);
});

test("direct taxi, parcel and errand settlement preserves full partner fare", (t) => {
  const { ledger, pricing, operations } = fixture(t);
  for (const service of ["taxi", "package", "errand"]) {
    const snapshot = pricing.quote(service, {
      partnerFareKobo: 350000,
      purchaseBudgetKobo: 500000,
    });
    operations.hold(paid(service, snapshot.totalKobo), snapshot);
    const completion = {
      service,
      bookingId: service,
      partnerId: service,
      completed: true,
      settled: true,
      disputed: false,
    };
    assert.throws(
      () => operations.complete(service, { ...completion, disputed: true }),
      /undisputed/,
    );
    assert.throws(
      () => operations.complete(service, { ...completion, settled: false }),
      /settled/,
    );
    operations.complete(service, completion);
    operations.complete(service, completion);
    assert.equal(
      ledger.balance(
        service === "taxi" ? "DRIVER_AVAILABLE" : "RIDER_AVAILABLE",
        service,
      ),
      350000,
    );
    assert.throws(
      () => operations.complete(service, { ...completion, partnerId: "another" }),
      /another/,
    );
  }
  assert.equal(ledger.balance("PLATFORM_REVENUE"), 60000);
  assert.equal(ledger.balance("CUSTOMER_WALLET", "customer"), 0);
  assert.equal(ledger.balance("ERRAND_BUDGET", "customer"), 0);
});

test("food restaurant sales and rider fees remain separate from revenue", (t) => {
  const { ledger, pricing, operations } = fixture(t);
  const snapshot = pricing.quote("food", {
    subtotalKobo: 1000000,
    roadDistanceMetres: 5001,
    distanceSource: "driving",
  });
  operations.hold(paid("food-1", snapshot.totalKobo), snapshot);
  operations.complete("food-1", {
    service: "food",
    bookingId: "order-1",
    partnerId: "rider",
    restaurantId: "restaurant",
    completed: true,
    settled: true,
  });
  assert.equal(ledger.balance("RESTAURANT_AVAILABLE", "restaurant"), 1000000);
  assert.equal(ledger.balance("RIDER_AVAILABLE", "rider"), 300000);
  assert.equal(ledger.balance("PLATFORM_REVENUE"), 50000);
});

test("unfulfilled checkout refunds reverse original funding path exactly once", (t) => {
  const { ledger, pricing, operations } = fixture(t);
  const snapshot = pricing.quote("package", { partnerFareKobo: 100000 });
  operations.hold(paid("parcel", snapshot.totalKobo), snapshot);
  operations.refundHeld("parcel", "verified-bank-refund-reference");
  operations.refundHeld("parcel", "verified-bank-refund-reference");
  assert.equal(ledger.balance("BOOKING_ESCROW", "parcel"), 0);
  assert.equal(ledger.balance("PAYMENT_CLEARING"), 0);
  assert.equal(ledger.balance("CUSTOMER_WALLET", "customer"), 0);
  assert.throws(
    () => operations.refundHeld("parcel", "different-reference"),
    /different/,
  );
});

test("withdrawal reserves prevent double spending; failed payout restores amount and fee", (t) => {
  const { ledger, operations } = fixture(t);
  ledger.post("verified-earnings", [
    { kind: "PAYMENT_CLEARING", debitKobo: 100000 },
    { kind: "DRIVER_AVAILABLE", owner: "driver", creditKobo: 100000 },
  ]);
  const bank = { id: "bank-v1", ownerId: "driver", version: 1, status: "VERIFIED" };
  const input = { requestId: "withdrawal-request-0001", amountKobo: 80000 };
  const withdrawal = operations.reserveWithdrawal(
    "driver",
    "DRIVER_AVAILABLE",
    input,
    bank,
  );
  assert.equal(
    operations.reserveWithdrawal("driver", "DRIVER_AVAILABLE", input, bank).id,
    withdrawal.id,
  );
  assert.equal(ledger.balance("DRIVER_AVAILABLE", "driver"), 19000);
  assert.throws(
    () =>
      operations.reserveWithdrawal(
        "driver",
        "DRIVER_AVAILABLE",
        { ...input, requestId: "withdrawal-request-0002" },
        bank,
      ),
    /Insufficient/,
  );
  assert.throws(
    () =>
      operations.reserveWithdrawal(
        "driver",
        "DRIVER_AVAILABLE",
        { ...input, amountKobo: 10000 },
        bank,
      ),
    /different/,
  );
  operations.reviewWithdrawal("admin-a", withdrawal.id, {
    status: "APPROVED",
    reason: "Review cleared earnings and account ownership",
  });
  assert.throws(
    () =>
      operations.reviewWithdrawal("admin-a", withdrawal.id, {
        status: "PAID",
        reason: "Cannot bypass processing",
      }),
    /transition/,
  );
  operations.reviewWithdrawal("admin-a", withdrawal.id, {
    status: "PROCESSING",
    reason: "Manual payment submitted to bank for processing",
  });
  assert.throws(
    () =>
      operations.reviewWithdrawal("admin-b", withdrawal.id, {
        status: "PAID",
        reason: "Awaiting bank confirmation",
      }),
    /evidence/,
  );
  operations.reviewWithdrawal("admin-b", withdrawal.id, {
    status: "FAILED",
    reason: "Bank confirmed the payment was rejected",
    evidenceReference: "verified-failure-reference",
  });
  assert.equal(ledger.balance("DRIVER_AVAILABLE", "driver"), 100000);
  assert.equal(ledger.balance("WITHDRAWAL_RESERVED", withdrawal.id), 0);
  assert.equal(ledger.balance("PLATFORM_REVENUE"), 0);
  assert.throws(
    () =>
      operations.reviewWithdrawal("admin-b", withdrawal.id, {
        status: "PAID",
        reason: "Duplicate payout after failure",
        evidenceReference: "wrong-reference",
      }),
    /transition/,
  );
});

test("manual payout supports one administrator with evidence review and posts fee only once", (t) => {
  const { ledger, operations } = fixture(t);
  ledger.post("verified-rider-earnings", [
    { kind: "PAYMENT_CLEARING", debitKobo: 100000 },
    { kind: "RIDER_AVAILABLE", owner: "rider", creditKobo: 100000 },
  ]);
  const withdrawal = operations.reserveWithdrawal(
    "rider",
    "RIDER_AVAILABLE",
    { requestId: "withdrawal-request-0001", amountKobo: 80000 },
    { id: "bank-1", ownerId: "rider", version: 1, status: "VERIFIED" },
  );
  const review = {
    reason: "Verified bank settlement confirmation",
    evidenceReference: "bank-confirmation-reference",
  };
  operations.reviewWithdrawal("admin-a", withdrawal.id, {
    ...review,
    status: "APPROVED",
  });
  operations.reviewWithdrawal("admin-a", withdrawal.id, {
    ...review,
    status: "PROCESSING",
  });
  operations.reviewWithdrawal("admin-a", withdrawal.id, { ...review, status: "PAID" });
  assert.equal(ledger.balance("DRIVER_AVAILABLE", "rider"), 0);
  assert.equal(ledger.balance("RIDER_AVAILABLE", "rider"), 19000);
  assert.equal(ledger.balance("PLATFORM_REVENUE"), 1000);
  assert.equal(ledger.balance("WITHDRAWAL_RESERVED", withdrawal.id), 0);
  assert.equal(
    ledger.db.prepare("SELECT count(*) AS count FROM finance_audit").get().count,
    4,
  );
});

test("weekly subscriptions snapshot rates, deduplicate rider services, exempt company riders and enforce grace", (t) => {
  const { ledger, pricing, subscriptions, advance } = fixture(t);
  const first = subscriptions.ensure("driver", "taxi");
  assert.equal(first.amountKobo, 100000);
  assert.equal(first.endAt - first.startAt, 7 * 86400000);
  assert.equal(first.allowedNewJobs, true);
  assert.equal(subscriptions.ensure("driver", "taxi").id, first.id);
  const rider = subscriptions.ensure("rider", "rider");
  assert.equal(rider.amountKobo, 50000);
  assert.equal(subscriptions.ensure("rider", "rider").id, rider.id);
  assert.equal(
    subscriptions.ensure("company-rider", "rider", { companyFleet: true }).status,
    "EXEMPT",
  );
  assert.equal(ledger.balance("SUBSCRIPTION_RECEIVABLE", "company-rider"), 0);
  advance(86400001);
  assert.equal(subscriptions.ensure("driver", "taxi").allowedNewJobs, false);
  const config = pricingFixture();
  config.subscriptions.taxi.amountKobo = 200000;
  pricing.publish("admin", {
    config,
    effectiveAt: "now",
    reason: "Change future weekly subscription rates",
  });
  assert.equal(subscriptions.ensure("driver", "taxi").amountKobo, 100000);
  ledger.post("cleared-driver-earnings", [
    { kind: "PAYMENT_CLEARING", debitKobo: 300000 },
    { kind: "DRIVER_AVAILABLE", owner: "driver", creditKobo: 300000 },
  ]);
  subscriptions.payFromEarnings("driver", first.id);
  subscriptions.payFromEarnings("driver", first.id);
  assert.equal(ledger.balance("DRIVER_AVAILABLE", "driver"), 200000);
  assert.equal(ledger.balance("SUBSCRIPTION_RECEIVABLE", "driver"), 0);
  assert.equal(ledger.balance("SUBSCRIPTION_REVENUE"), 100000);
  advance(7 * 86400000);
  assert.equal(subscriptions.ensure("driver", "taxi").amountKobo, 200000);
});

test("waivers and extensions preserve invoice amount and record admin audit", (t) => {
  const { ledger, subscriptions, advance } = fixture(t);
  const period = subscriptions.ensure("driver", "taxi");
  advance(2 * 86400000);
  const extended = subscriptions.review("admin", period.id, {
    action: "EXTEND",
    graceUntil: ledger.now() + 86400000,
    reason: "Allow an additional day for verified hardship",
  });
  assert.equal(extended.allowedNewJobs, true);
  const waived = subscriptions.review("admin", period.id, {
    action: "WAIVE",
    reason: "Waive invoice after documented fleet arrangement",
  });
  assert.equal(waived.paymentStatus, "WAIVED");
  assert.equal(waived.amountKobo, 100000);
  assert.equal(ledger.balance("SUBSCRIPTION_RECEIVABLE", "driver"), 0);
  assert.equal(ledger.balance("SUBSCRIPTION_REVENUE"), 0);
  assert.throws(
    () =>
      subscriptions.review("admin", period.id, {
        action: "WAIVE",
        reason: "Repeat waiver",
      }),
    /not found/,
  );
});
