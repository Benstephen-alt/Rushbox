import test from "node:test";
import assert from "node:assert/strict";
import { WalletCheckouts, fundingBreakdown } from "../src/wallet-checkouts.js";
import { PaymentEngine } from "../src/payments.js";
import { RideStore } from "../src/ride-store.js";
import { postLedger } from "../src/finance.js";
const user = {
  id: "wallet-customer",
  role: "customer",
  name: "QA",
  email: "qa@example.test",
  phone: "08010000001",
};
function fixture(t, { balance = 0, total = 10236.77, fail = false } = {}) {
  const store = new RideStore(":memory:");
  t.after(() => store.close());
  let now = Date.now();
  let currentTotal = total;
  let booking;
  let confirms = 0;
  const payments = new PaymentEngine(store, {
    config: {
      mode: "mock",
      walletFirst: true,
      methods: ["card"],
      origin: "https://fixture.invalid",
    },
    quote: async (_u, _s, payload) => ({
      amount: currentTotal,
      payload,
      snapshot: { expiresAt: now + 120000 },
    }),
    now: () => now,
  });
  if (balance)
    store.transaction((state) =>
      postLedger(state, "opening-test-wallet", {
        kind: "wallet_credit",
        customerId: user.id,
        amount: balance,
        environment: "mock",
      }),
    );
  const engine = new WalletCheckouts(payments, {
    now: () => now,
    findBooking: async () => booking,
    confirm: async (_u, row, payment) => {
      confirms++;
      if (fail) throw Error("Unavailable restaurant item");
      booking = { id: "confirmed-booking", requestId: row.requestId };
      store.transaction(() => payments.bind(payment, booking, row.service));
      return booking;
    },
    refreshQuote: async (_u, row) => ({ ...row.payload, quoteId: "repriced" }),
  });
  return {
    store,
    payments,
    engine,
    confirms: () => confirms,
    advance: () => (now += 121000),
    price: (value) => (currentTotal = value),
  };
}
const request = {
  service: "food",
  payload: {
    requestId: "wallet-checkout-0001",
    type: "food",
    items: [{ productId: "p1", quantity: 1 }],
  },
};
test("integer kobo funding examples preserve exact totals and customer remainders", () => {
  for (const [total, balance, funding, left] of [
    [1023677, 0, 1023700, 23],
    [1023677, 50000, 973700, 23],
    [1023677, 1200000, 0, 176323],
    [500000, 0, 500000, 0],
    [550010, 0, 550100, 90],
    [399999, 0, 400000, 1],
  ]) {
    const value = fundingBreakdown(total, balance);
    assert.equal(value.totalKobo, total);
    assert.equal(value.fundingKobo, funding);
    assert.equal(value.expectedRemainingKobo, left);
  }
  assert.throws(() => fundingBreakdown(0, 0));
  assert.throws(() => fundingBreakdown(10, -1));
  assert.equal(fundingBreakdown(100, 100).fundingKobo, 0);
});
test("verified funding credits wallet once and never creates or debits an order until explicit completion", async (t) => {
  const f = fixture(t);
  const row = await f.engine.open(user, request);
  const payment = await f.engine.fund(user, row.id);
  assert.equal(payment.purpose, "funding");
  assert.equal(payment.checkoutSessionId, row.id);
  assert.equal(payment.amountMinor, 1023700);
  await Promise.all([
    f.payments.simulate(user, payment.id, "successful", "card"),
    f.payments.verify(user, payment.id),
  ]);
  assert.equal(f.payments.wallet(user).balance, 10237);
  assert.equal(f.confirms(), 0);
  assert.equal(f.engine.visible(f.engine.get(row.id)).status, "AWAITING_COMPLETION");
  const complete = await Promise.all([
    f.engine.complete(user, row.id),
    f.engine.complete(user, row.id),
  ]);
  assert.equal(complete[0].status, "COMPLETED");
  assert.equal(f.payments.wallet(user).balance, 0.23);
  assert.equal(f.confirms(), 1);
  await f.engine.complete(user, row.id);
  assert.equal(f.payments.wallet(user).balance, 0.23);
  assert.equal(
    f.store.read().ledger.filter((row) => row.kind === "wallet_credit").length,
    1,
  );
  assert.equal(
    f.store.read().ledger.filter((row) => row.kind === "wallet_debit").length,
    1,
  );
});
test("sufficient wallet bypasses external payment and concurrent checkouts cannot overdraw", async (t) => {
  const f = fixture(t, { balance: 12000 });
  const first = await f.engine.open(user, request);
  assert.equal((await f.engine.fund(user, first.id)).walletSufficient, true);
  assert.equal(f.payments.all().length, 0);
  const second = await f.engine.open(user, {
    ...request,
    payload: { ...request.payload, requestId: "wallet-checkout-0002" },
  });
  const results = await Promise.allSettled([
    f.engine.complete(user, first.id),
    f.engine.complete(user, second.id),
  ]);
  assert.equal(results.filter((row) => row.status === "fulfilled").length, 1);
  assert.equal(f.payments.wallet(user).balance, 1763.23);
});
test("closing, restart and expiration preserve wallet funds; repricing requires a separate explicit completion", async (t) => {
  const f = fixture(t, { balance: 12000 });
  const row = await f.engine.open(user, request);
  f.advance();
  await assert.rejects(f.engine.complete(user, row.id), /expired/);
  assert.equal(f.payments.wallet(user).balance, 12000);
  assert.equal(f.confirms(), 0);
  f.price(11000);
  const next = await f.engine.refresh(user, row.id);
  assert.equal(next.previousTotalKobo, 1023677);
  assert.equal(next.totalKobo, 1100000);
  assert.equal(f.payments.wallet(user).balance, 12000);
  assert.equal(f.engine.list(user)[0].id, row.id);
  await f.engine.complete(user, row.id);
  assert.equal(f.payments.wallet(user).balance, 1000);
});
test("failed booking is compensated; ownership and direct checkout bypasses are rejected", async (t) => {
  const f = fixture(t, { balance: 12000, fail: true });
  const row = await f.engine.open(user, request);
  await assert.rejects(
    f.engine.complete({ ...user, id: "another" }, row.id),
    /not found/,
  );
  await assert.rejects(
    f.payments.initiate(user, { purpose: "checkout", choice: "direct" }),
    /wallet checkout/,
  );
  await assert.rejects(f.engine.complete(user, row.id), /returned/);
  assert.equal(f.payments.wallet(user).balance, 12000);
  assert.equal(f.engine.get(row.id).status, "REFUNDED");
});

test("provider minimum is transparent and zero shortfall still bypasses external collection", () => {
  const value = fundingBreakdown(1001, 1000, 5000);
  assert.equal(value.roundedShortfallKobo, 100);
  assert.equal(value.fundingKobo, 5000);
  assert.equal(value.expectedRemainingKobo, 4999);
  assert.equal(fundingBreakdown(1001, 1001, 5000).fundingKobo, 0);
});
test("unknown funding initialization persists its checkout link before contacting the provider and cannot submit twice", async (t) => {
  const store = new RideStore(":memory:");
  t.after(() => store.close());
  let calls = 0;
  const payments = new PaymentEngine(store, {
    config: {
      mode: "test",
      walletFirst: true,
      methods: ["card"],
      origin: "https://fixture.invalid",
    },
    quote: async (_u, _s, payload) => ({ amount: 100.1, payload }),
    provider: {
      initiate: async () => {
        calls++;
        throw Error("network response interrupted");
      },
    },
  });
  const engine = new WalletCheckouts(payments, {
    confirm: async () => {},
    findBooking: async () => null,
  });
  const row = await engine.open(user, request);
  await assert.rejects(engine.fund(user, row.id), /interrupted/);
  const stored = engine.get(row.id);
  assert.ok(stored.fundingPaymentId);
  const restored = new WalletCheckouts(payments, {
    confirm: async () => {},
    findBooking: async () => null,
  });
  const resumed = await restored.fund(user, row.id);
  assert.equal(resumed.id, stored.fundingPaymentId);
  assert.equal(resumed.status, "INITIATION_UNKNOWN");
  assert.equal(calls, 1);
});
