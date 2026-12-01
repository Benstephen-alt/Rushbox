import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { RideStore } from "../src/ride-store.js";
import { PartnerEngine } from "../src/partners.js";
import { AdminSecurity, adminRoles } from "../src/admin-security.js";
import { AdminFinance } from "../src/admin-finance.js";
import { createDemoAccounts, createAuthentication } from "../src/auth.js";
import { walletBalance, postLedger } from "../src/finance.js";
function fixture() {
  const store = new RideStore(":memory:");
  const accounts = createDemoAccounts("Financial-test!2026");
  const encryption = new PartnerEngine(
    store,
    accounts,
    () => ({ orders: [], drivers: [] }),
    randomBytes(32),
  );
  const security = new AdminSecurity(
    store,
    accounts,
    createAuthentication(accounts),
    encryption,
  );
  const finance = new AdminFinance(store, accounts, security);
  const maker = { userId: "admin-1", permissions: adminRoles.FINANCE_ADMIN };
  const checker = { userId: "checker", permissions: adminRoles.FINANCE_ADMIN };
  return { store, finance, maker, checker };
}
test("one finance administrator can create and approve financial adjustments and post an immutable idempotent ledger entry", () => {
  const { store, finance, maker, checker } = fixture();
  try {
    const payload = {
      requestId: "request-123",
      userId: "customer-1",
      kind: "WALLET_ADJUSTMENT",
      amount: 500,
      reason: "Correct verified service credit",
    };
    const request = finance.request(maker, payload);
    assert.equal(walletBalance(store.read(), "customer-1"), 0);
    assert.equal(finance.request(maker, payload).id, request.id);
    assert.throws(
      () => finance.request(maker, { ...payload, amount: 501 }),
      /Idempotency/,
    );
    assert.equal(
      finance.decide(maker, {
        id: request.id,
        decision: "APPROVED",
        reason: "Verified against source records",
      }).status,
      "COMPLETED",
    );
    assert.equal(walletBalance(store.read(), "customer-1"), 500);
    assert.throws(
      () =>
        finance.decide(checker, {
          id: request.id,
          decision: "APPROVED",
          reason: "Repeated verification",
        }),
      /already/,
    );
    assert.equal(store.read().ledger.length, 1);
    assert.throws(
      () => store.database.prepare("DELETE FROM ride_ledger").run(),
      /immutable/,
    );
  } finally {
    store.database.close();
  }
});
test("refund limits include pending requests and debits cannot consume reserved funds", () => {
  const { store, finance, maker, checker } = fixture();
  try {
    store.transaction((state) => {
      postLedger(state, "funding", {
        kind: "wallet_credit",
        customerId: "customer-1",
        amount: 1000,
      });
      postLedger(state, "capture", {
        kind: "wallet_capture",
        customerId: "customer-1",
        amount: 400,
      });
      postLedger(state, "hold", {
        kind: "wallet_hold",
        customerId: "customer-1",
        amount: 500,
      });
    });
    finance.request(maker, {
      requestId: "refund-one",
      userId: "customer-1",
      kind: "REFUND",
      amount: 300,
      captureKey: "capture",
      reason: "Verified partial service refund",
    });
    assert.throws(
      () =>
        finance.request(maker, {
          requestId: "refund-two",
          userId: "customer-1",
          kind: "REFUND",
          amount: 200,
          captureKey: "capture",
          reason: "Another partial service refund",
        }),
      /exceed/,
    );
    const debit = finance.request(maker, {
      requestId: "debit-one",
      userId: "customer-1",
      kind: "WALLET_ADJUSTMENT",
      direction: "DEBIT",
      amount: 200,
      reason: "Correct duplicate test credit",
    });
    assert.throws(
      () =>
        finance.decide(checker, {
          id: debit.id,
          decision: "APPROVED",
          reason: "Verified duplicate test credit",
        }),
      /available balance/,
    );
    assert.equal(
      finance.list().find((record) => record.id === debit.id).status,
      "PENDING",
    );
    assert.equal(walletBalance(store.read(), "customer-1"), 100);
    assert.throws(
      () => finance.request({ ...maker, permissions: adminRoles.DISPATCH_ADMIN }, {}),
      /does not allow/,
    );
    assert.throws(
      () =>
        finance.request(maker, {
          requestId: "payout-one",
          userId: "customer-1",
          kind: "PARTNER_PAYOUT",
          amount: 100,
          reason: "Test invalid customer payout",
        }),
      /approved partner/,
    );
  } finally {
    store.database.close();
  }
});

test("company compensation and operating costs require review, preserve policy and do not claim bank payouts", () => {
  const { store, finance, maker, checker } = fixture();
  try {
    store.database.prepare("INSERT INTO partner_memberships VALUES (?, ?, ?)").run(
      "partner-1",
      "d1",
      JSON.stringify({
        userId: "partner-1",
        driverId: "d1",
        category: "COMPANY_FLEET",
        compensation: { type: "FIXED_PERIOD", amount: 40000 },
      }),
    );
    store.database
      .prepare("INSERT INTO fleet_vehicles VALUES (?, ?, ?)")
      .run(
        "vehicle-fixture",
        "FIXTURE-1",
        JSON.stringify({ id: "vehicle-fixture", companyId: "company-fixture" }),
      );
    const compensation = finance.request(maker, {
      requestId: "company-comp-one",
      kind: "COMPANY_COMPENSATION",
      userId: "partner-1",
      amount: 40000,
      reference: "2026-10",
      reason: "Verified fixture October compensation",
    });
    assert.equal(store.read().ledger.length, 0);
    assert.equal(
      finance.decide(checker, {
        id: compensation.id,
        decision: "APPROVED",
        reason: "Verified against company policy",
      }).status,
      "POSTED",
    );
    assert.equal(store.read().ledger[0].kind, "company_compensation");
    assert.equal(walletBalance(store.read(), "partner-1"), 0);
    const payload = {
      requestId: "company-payout-one",
      kind: "PARTNER_PAYOUT",
      userId: "partner-1",
      amount: 40000,
      reason: "Request verified company payout",
    };
    const payout = finance.request(maker, payload);
    assert.equal(finance.request(maker, payload).id, payout.id);
    assert.equal(
      finance.decide(checker, {
        id: payout.id,
        decision: "APPROVED",
        reason: "Verified available company earnings",
      }).status,
      "APPROVED",
    );
    assert.equal(
      store.read().ledger.filter((entry) => entry.kind === "partner_payout").length,
      0,
    );
    assert.throws(
      () =>
        finance.request(maker, {
          ...payload,
          amount: 1,
          requestId: "company-payout-two",
        }),
      /unreserved/,
    );
    const cost = finance.request(maker, {
      requestId: "fleet-cost-one",
      kind: "FLEET_COST",
      vehicleId: "vehicle-fixture",
      amount: 8000,
      reference: "INVOICE-FIXTURE-1",
      reason: "Verified fixture service invoice",
    });
    assert.equal(
      finance.decide(checker, {
        id: cost.id,
        decision: "APPROVED",
        reason: "Reviewed fixture invoice and vehicle",
      }).status,
      "POSTED",
    );
    assert.equal(
      store.read().ledger.find((entry) => entry.kind === "company_operating_cost").amount,
      8000,
    );
    assert.throws(
      () =>
        finance.request(maker, {
          requestId: "fleet-cost-two",
          kind: "FLEET_COST",
          vehicleId: "vehicle-fixture",
          amount: 8000,
          reference: "INVOICE-FIXTURE-1",
          reason: "Duplicate fixture invoice attempt",
        }),
      /already recorded/,
    );
    assert.throws(
      () =>
        finance.request(maker, {
          requestId: "company-comp-two",
          kind: "COMPANY_COMPENSATION",
          userId: "partner-1",
          amount: 45000,
          reference: "2026-11",
          reason: "Incorrect fixture compensation amount",
        }),
      /fixed-period policy/,
    );
  } finally {
    store.close();
  }
});
