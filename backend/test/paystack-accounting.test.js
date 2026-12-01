import test from "node:test";
import assert from "node:assert/strict";
import { RideStore } from "../src/ride-store.js";
import { FinancialLedger } from "../src/financial-ledger.js";
import { FinancialPricing } from "../src/financial-pricing.js";
import { FinancialRuntime } from "../src/financial-runtime.js";
import { PaymentEngine } from "../src/payments.js";
import { pricingFixture } from "./support/financial-fixture.js";
const customer = {
  id: "fee-customer",
  role: "customer",
  email: "qa@example.test",
  name: "QA",
};
function setup(t, feeBearer = "business") {
  const store = new RideStore(":memory:");
  t.after(() => store.close());
  const ledger = new FinancialLedger(store, { environment: "test" });
  const pricing = new FinancialPricing(ledger);
  pricing.publish("admin", {
    config: pricingFixture(),
    effectiveAt: "now",
    reason: "Isolated provider fee test setup",
  });
  let refundStatus = "pending";
  let refunds = 0;
  const payments = new PaymentEngine(store, {
    config: {
      feeBearer,
      mode: "test",
      methods: ["card"],
      origin: "https://fixture.invalid",
    },
    provider: {
      initiate: async () => "https://checkout.paystack.com/fixture",
      verify: async (p) => ({
        id: 123,
        tx_ref: p.reference,
        amountMinor: p.amountMinor,
        currency: "NGN",
        status: "successful",
        customer: { email: p.email },
        meta: { rushbox_customer: p.customerId, rushbox_payment: p.id },
        payment_type: "card",
        providerFeeKobo: 75,
      }),
      refund: async () => {
        refunds++;
        return { id: 987 };
      },
      readRefund: async () => ({
        id: 987,
        amount_refunded: 10237,
        transaction_id: 123,
        status: refundStatus,
      }),
    },
  });
  const finance = new FinancialRuntime(ledger, pricing, {
    store,
    getState: () => ({ orders: [], vendors: [], drivers: [], ledger: [] }),
    accounts: [customer],
    partners: {},
    payments,
  });
  finance.save("rollout", { id: "active", status: "ACTIVE" });
  payments.finance = finance;
  return {
    store,
    ledger,
    finance,
    payments,
    refunds: () => refunds,
    processed: () => (refundStatus = "successful"),
  };
}
test("gross funding is a wallet liability; actual processor fee is separate and wallet credit remains full", async (t) => {
  const f = setup(t);
  const p = await f.payments.initiate(customer, {
    purpose: "funding",
    requestId: "fee-funding-request-0001",
    amount: 10237,
  });
  await Promise.all([
    f.payments.verify(customer, p.id),
    f.payments.verify(customer, p.id),
  ]);
  assert.equal(f.ledger.balance("CUSTOMER_WALLET", customer.id), 1023700);
  assert.equal(f.ledger.balance("PAYMENT_FEES"), 75);
  assert.equal(f.ledger.balance("PAYMENT_CLEARING"), 1023625);
  assert.equal(f.ledger.balance("PLATFORM_REVENUE"), 0);
  assert.equal(f.payments.get(p.id).providerFeeKobo, 75);
});
test("external funding refund reserves funds before submission and releases only after independent verification", async (t) => {
  const f = setup(t);
  const p = await f.payments.initiate(customer, {
    purpose: "funding",
    requestId: "refund-funding-0001",
    amount: 10237,
  });
  await f.payments.verify(customer, p.id);
  await f.payments.refundFunding("admin", {
    paymentId: p.id,
    reason: "Customer requested an eligible funding refund",
  });
  assert.equal(f.ledger.balance("CUSTOMER_WALLET", customer.id), 0);
  assert.equal(f.ledger.balance("CUSTOMER_DISPUTE_PENDING", p.id), 1023700);
  await f.payments.refundFunding("admin", {
    paymentId: p.id,
    reason: "Recheck already submitted refund request",
  });
  assert.equal(f.refunds(), 1);
  await f.payments.reconcileRefund(customer, p.id);
  assert.equal(f.payments.get(p.id).status, "REFUND_PENDING");
  f.processed();
  await f.payments.reconcileRefund(customer, p.id);
  await f.payments.reconcileRefund(customer, p.id);
  assert.equal(f.payments.get(p.id).status, "REVERSED");
  assert.equal(f.ledger.balance("CUSTOMER_WALLET", customer.id), 0);
  assert.equal(f.ledger.balance("CUSTOMER_DISPUTE_PENDING", p.id), 0);
});
test("spent funds cannot be refunded externally while remaining spendable", async (t) => {
  const f = setup(t);
  const p = await f.payments.initiate(customer, {
    purpose: "funding",
    requestId: "spent-funding-0001",
    amount: 10237,
  });
  await f.payments.verify(customer, p.id);
  f.ledger.transfer(
    "spend-test-funds",
    { kind: "CUSTOMER_WALLET", owner: customer.id },
    { kind: "BOOKING_ESCROW", owner: "fixture-order" },
    1000000,
    {},
  );
  await assert.rejects(
    f.payments.refundFunding("admin", {
      paymentId: p.id,
      reason: "Attempt refund after customer has spent funds",
    }),
    /spent or reserved/,
  );
  assert.equal(f.refunds(), 0);
  assert.equal(f.ledger.balance("CUSTOMER_WALLET", customer.id), 23700);
});

test("customer-paid fees preserve wallet credit without business expense, including reconciliation", async (t) => {
  const f = setup(t, "customer");
  const p = await f.payments.initiate(customer, {
    purpose: "funding",
    requestId: "customer-fee-funding-0001",
    amount: 10237,
  });
  f.payments.config.feeBearer = "business";
  await f.payments.verify(customer, p.id);
  await f.payments.reconcileFees(customer, p.id);
  await f.payments.verify(customer, p.id);
  assert.equal(f.payments.get(p.id).feeBearer, "customer");
  assert.equal(f.payments.get(p.id).providerFeeKobo, 75);
  assert.equal(f.ledger.balance("CUSTOMER_WALLET", customer.id), 1023700);
  assert.equal(f.ledger.balance("PAYMENT_CLEARING"), 1023700);
  assert.equal(f.ledger.balance("PAYMENT_FEES"), 0);
  assert.equal(f.ledger.balance("PLATFORM_REVENUE"), 0);
});
