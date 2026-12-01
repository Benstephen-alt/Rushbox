import test from "node:test";
import assert from "node:assert/strict";
import { RideStore } from "../src/ride-store.js";
import { FinancialLedger, nairaToKobo, basisPoints } from "../src/financial-ledger.js";
import {
  FinancialPricing,
  priceAllocation,
  allocateRefund,
} from "../src/financial-pricing.js";

import { financialFixture, pricingFixture } from "./support/financial-fixture.js";

test("integer kobo conversions and percentage rounding are exact", () => {
  assert.equal(nairaToKobo("1234567.89"), 123456789);
  assert.equal(nairaToKobo(0.01), 1);
  assert.throws(() => nairaToKobo(0.1 + 0.2));
  assert.throws(() => nairaToKobo("1.005"));
  assert.equal(basisPoints(101, 5000), 51);
  assert.equal(basisPoints(999999999999, 3333), 333300000000);
});

test("partial refund rounding never charges a platform or party with no original share", () => {
  const snapshot = {
    totalKobo: 100,
    partnerKobo: 50,
    restaurantKobo: 50,
    platformKobo: 0,
  };
  for (let amount = 1; amount <= 100; amount++) {
    const refund = allocateRefund(snapshot, amount);
    assert.equal(refund.platformKobo, 0);
    assert.equal(refund.partnerKobo + refund.restaurantKobo, amount);
    assert.ok(refund.partnerKobo <= 50 && refund.restaurantKobo <= 50);
  }
  assert.throws(() => allocateRefund(snapshot, 101), /recorded allocation/);
});

test("double entry is balanced, immutable, isolated and idempotent", (t) => {
  const { store, ledger } = financialFixture(t);
  const lines = [
    { kind: "PAYMENT_CLEARING", debitKobo: 100000 },
    { kind: "CUSTOMER_WALLET", owner: "customer-1", creditKobo: 100000 },
  ];
  const id = ledger.post("verified-funding-1", lines, { paymentId: "p1" });
  assert.equal(ledger.post("verified-funding-1", lines, { paymentId: "p1" }), id);
  assert.throws(
    () => ledger.post("verified-funding-1", lines, { paymentId: "p2" }),
    /different/,
  );
  assert.equal(ledger.balance("CUSTOMER_WALLET", "customer-1"), 100000);
  assert.equal(ledger.balance("PLATFORM_REVENUE"), 0);
  assert.equal(
    new FinancialLedger(store, { environment: "live" }).balance(
      "CUSTOMER_WALLET",
      "customer-1",
    ),
    0,
  );
  assert.throws(
    () =>
      ledger.post("unbalanced", [
        { kind: "PAYMENT_CLEARING", debitKobo: 1000 },
        { kind: "PLATFORM_REVENUE", creditKobo: 999 },
      ]),
    /balance/,
  );
  assert.throws(
    () => store.database.prepare("UPDATE finance_lines SET credit_kobo=1").run(),
    /immutable/,
  );
  assert.throws(
    () => store.database.prepare("DELETE FROM finance_journals").run(),
    /deleted/,
  );
  assert.throws(
    () => store.database.prepare("UPDATE finance_journals SET metadata='{}'").run(),
    /immutable/,
  );
  assert.equal(
    ledger
      .trialBalance()
      .reduce((sum, line) => sum + line.debitKobo - line.creditKobo, 0),
    0,
  );
});

test("database guards reject unbalanced direct posting and overdrafts atomically", (t) => {
  const { store, ledger } = financialFixture(t);
  ledger.post("funding-001", [
    { kind: "PAYMENT_CLEARING", debitKobo: 100 },
    { kind: "CUSTOMER_WALLET", owner: "c1", creditKobo: 100 },
  ]);
  ledger.transfer(
    "checkout-001",
    { kind: "CUSTOMER_WALLET", owner: "c1" },
    { kind: "BOOKING_ESCROW", owner: "b1" },
    80,
  );
  assert.throws(
    () =>
      ledger.transfer(
        "checkout-002",
        { kind: "CUSTOMER_WALLET", owner: "c1" },
        { kind: "BOOKING_ESCROW", owner: "b2" },
        80,
      ),
    /Insufficient/,
  );
  assert.equal(ledger.balance("CUSTOMER_WALLET", "c1"), 20);
  assert.equal(ledger.journals().length, 2);
  store.database
    .prepare(
      "INSERT INTO finance_journals VALUES ('bad','mock','bad-ref','x','DRAFT',1,'{}')",
    )
    .run();
  assert.throws(
    () =>
      store.database
        .prepare("UPDATE finance_journals SET status='POSTED' WHERE id='bad'")
        .run(),
    /balance/,
  );
});

test("pricing preserves historical versions and future changes do not alter confirmed snapshots", (t) => {
  const { ledger } = financialFixture(t);
  let now = Date.now();
  ledger.now = () => now;
  const pricing = new FinancialPricing(ledger);
  assert.throws(() => pricing.require(), /configure/);
  const config = pricingFixture();
  const first = pricing.publish("admin-1", {
    config,
    effectiveAt: "now",
    reason: "Initial test pricing configuration",
  });
  const quote = pricing.quote("taxi", { partnerFareKobo: 350000 });
  assert.equal(quote.partnerKobo, 350000);
  assert.equal(quote.platformKobo, 20000);
  assert.equal(quote.totalKobo, 370000);
  config.taxi.fixedKobo = 30000;
  pricing.publish("admin-1", {
    config,
    effectiveAt: new Date(now + 86400000).toISOString(),
    reason: "New future taxi service charge",
  });
  assert.equal(pricing.current().id, first.id);
  now += 86400001;
  assert.equal(pricing.quote("taxi", { partnerFareKobo: 350000 }).platformKobo, 30000);
  assert.equal(quote.platformKobo, 20000);
  assert.throws(
    () =>
      pricing.publish("admin-1", {
        config,
        effectiveAt: new Date(now - 5000).toISOString(),
        reason: "Invalid backdated financial rate",
      }),
    /backdated/,
  );
});

test("food bands use verified road metres and fees exclude delivery; budgets are separate", () => {
  const config = pricingFixture();
  for (const [metres, delivery] of [
    [1, 150000],
    [5000, 150000],
    [5001, 300000],
    [10000, 300000],
    [10001, 450000],
  ]) {
    const quote = priceAllocation(config, "food", {
      subtotalKobo: 1000000,
      roadDistanceMetres: metres,
      distanceSource: "driving",
    });
    assert.equal(quote.partnerKobo, delivery);
    assert.equal(quote.foodFeeKobo, 50000);
    assert.equal(quote.restaurantKobo, 1000000);
    assert.equal(quote.platformKobo, 50000);
    assert.equal(quote.totalKobo, 1050000 + delivery);
  }
  assert.throws(
    () =>
      priceAllocation(config, "food", {
        subtotalKobo: 1000,
        roadDistanceMetres: 5000,
        distanceSource: "straight-line",
      }),
    /driving/,
  );
  assert.throws(
    () =>
      priceAllocation(config, "food", {
        subtotalKobo: 1000,
        roadDistanceMetres: 50001,
        distanceSource: "driving",
      }),
    /outside/,
  );
  const errand = priceAllocation(config, "errand", {
    partnerFareKobo: 85000,
    purchaseBudgetKobo: 500000,
  });
  assert.equal(errand.totalKobo, 105000);
  assert.equal(errand.purchaseBudgetKobo, 500000);
});
