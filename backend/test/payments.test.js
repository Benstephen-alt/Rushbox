import { createHmac } from "node:crypto";
import test from "node:test";
import assert from "node:assert/strict";
import { RideStore } from "../src/ride-store.js";
import {
  PaymentEngine,
  paymentConfig,
  minor,
  FlutterwaveProvider,
} from "../src/payments.js";
import { walletBalance, postLedger } from "../src/finance.js";
import { RideEngine } from "../src/ride-engine.js";
import { initialState } from "../src/domain.js";

const customer = {
  id: "customer-1",
  role: "customer",
  name: "QA customer",
  email: "qa@example.test",
  phone: "08010000001",
};
const config = (mode = "mock") => ({
  mode,
  methods: ["opay", "card", "banktransfer"],
  origin: "https://rushbox.example.test",
  secret: "fixture",
  webhookSecret: "",
});
function setup(t, mode = "mock", provider) {
  const store = new RideStore(":memory:");
  t.after(() => store.close());
  const engine = new PaymentEngine(store, {
    config: config(mode),
    provider,
    quote: async (_user, service, payload) => ({
      amount: 2500,
      payload,
      snapshot: { customerId: customer.id, expiresAt: Date.now() + 60000 },
    }),
  });
  return { store, engine };
}
const funding = (id = "funding-request-0001") => ({
  purpose: "funding",
  requestId: id,
  amount: 5000,
});

test("live checkout approval does not enable stored-wallet funding", async (t) => {
  const { engine } = setup(t, "live", {
    initiate: () => {
      throw new Error("Provider must not be contacted");
    },
  });
  await assert.rejects(engine.initiate(customer, funding()), /provider approval/);
  assert.equal(engine.wallet(customer).fundingEnabled, false);
  assert.equal(engine.all().length, 0);
  const approved = paymentConfig({
    PAYMENTS_MODE: "live",
    PAYSTACK_SECRET_KEY: "sk_live_approved-fixture",
    PAYSTACK_WEBHOOK_SECRET: "whsec_fixture",
    PAYSTACK_LIVE_ENABLED: "true",
    PAYMENTS_PUBLIC_ORIGIN: "https://fixture.invalid",
    PAYSTACK_WALLET_FUNDING_APPROVED: "true",
  });
  assert.equal(approved.walletFundingApproved, true);
});
const checkout = (id = "checkout-request-0001", choice = "direct") => ({
  purpose: "checkout",
  requestId: id,
  service: "food",
  choice,
  payload: {
    type: "food",
    requestId: id,
    items: [{ productId: "p1", quantity: 1 }],
    destination: "QA street",
    requiresPayment: true,
  },
});
function verified(payment, overrides = {}) {
  return {
    id: "gateway-123",
    status: "successful",
    tx_ref: payment.reference,
    currency: "NGN",
    amount: payment.amountMinor / 100,
    customer: { email: payment.email },
    meta: { rushbox_customer: payment.customerId, rushbox_payment: payment.id },
    payment_type: "opay",
    flw_ref: "gateway-reference",
    ...overrides,
  };
}

test("mock funding requires a server simulator result and credits once in a separate environment", async (t) => {
  const { store, engine } = setup(t);
  const first = await engine.initiate(customer, funding());
  assert.equal(first.status, "PENDING");
  assert.equal(engine.wallet(customer).balance, 0);
  assert.equal((await engine.verify(customer, first.id)).status, "PENDING");
  await engine.simulate(customer, first.id, "successful", "opay");
  await engine.verify(customer, first.id);
  await engine.simulate(customer, first.id, "successful", "card");
  assert.equal(engine.wallet(customer).balance, 5000);
  assert.equal(walletBalance(store.read(), customer.id, "live"), 0);
  assert.equal(store.read().ledger.length, 1);
  assert.equal((await engine.initiate(customer, funding())).id, first.id);
  assert.throws(
    () => store.database.prepare("UPDATE payment_events SET created_at='changed'").run(),
    /immutable/,
  );
});

test("verification rejects wrong reference, currency, amount, email, owner metadata and unsupported methods", async (t) => {
  for (const mismatch of [
    { tx_ref: "wrong" },
    { currency: "USD" },
    { amount: 1 },
    { customer: { email: "other@example.test" } },
    { meta: { rushbox_customer: "other" } },
    { payment_type: "ussd" },
  ]) {
    const { engine } = setup(t, "test", {
      initiate: async () => "https://checkout.flutterwave.com/fixture",
      verify: async (p) => verified(p, mismatch),
    });
    const payment = await engine.initiate(customer, funding());
    assert.equal((await engine.verify(customer, payment.id)).status, "REVIEW_REQUIRED");
    assert.equal(engine.wallet(customer).balance, 0);
  }
});

test("v3 webhooks are authenticated, independently verified and duplicate-safe", async (t) => {
  const { store, engine } = setup(t, "test", {
    initiate: async () => "https://checkout.flutterwave.com/fixture",
    verify: async (p) => verified(p),
  });
  const payment = await engine.initiate(customer, funding());
  await assert.rejects(
    engine.webhook(
      { "verif-hash": "wrong" },
      { event: "charge.success", data: { tx_ref: payment.reference, id: 123 } },
    ),
    /authentication/,
  );
  const event = {
    event: "charge.success",
    data: { tx_ref: payment.reference, id: 123, amount: 1, status: "successful" },
  };
  await engine.webhook(
    {
      "x-paystack-signature": createHmac("sha512", config().secret)
        .update(JSON.stringify(event))
        .digest("hex"),
    },
    event,
    Buffer.from(JSON.stringify(event)),
  );
  await engine.webhook(
    {
      "x-paystack-signature": createHmac("sha512", config().secret)
        .update(JSON.stringify(event))
        .digest("hex"),
    },
    event,
    Buffer.from(JSON.stringify(event)),
  );
  assert.equal(engine.wallet(customer).balance, 5000);
  assert.equal(store.read().ledger.length, 1);
  await assert.rejects(
    engine.simulate(customer, payment.id, "successful", "card"),
    /disabled/,
  );
});

test("failed, cancelled, expired and pending outcomes do not provide wallet value", async (t) => {
  const { engine } = setup(t);
  for (const outcome of ["failed", "cancelled", "expired", "pending"]) {
    const payment = await engine.initiate(customer, funding(`funding-${outcome}-0001`));
    const result = await engine.simulate(customer, payment.id, outcome, "banktransfer");
    assert.notEqual(result.status, "PAID");
  }
  assert.equal(engine.wallet(customer).balance, 0);
});

test("direct OPay/card/bank checkout does not touch wallets and is bound to immutable booking details", async (t) => {
  for (const method of ["opay", "card", "banktransfer"]) {
    const { engine, store } = setup(t);
    const body = checkout(`checkout-${method}-0001`);
    const payment = await engine.initiate(customer, body);
    await engine.simulate(customer, payment.id, "successful", method);
    assert.equal(store.read().ledger.length, 0);
    const payload = {
      ...body.payload,
      paymentIntentId: payment.id,
      paymentMethod: "direct",
    };
    assert.equal(engine.authorize(customer, payload, "food").id, payment.id);
    assert.throws(
      () => engine.authorize(customer, { ...payload, destination: "Changed" }, "food"),
      /does not match/,
    );
    assert.throws(
      () => engine.authorize({ ...customer, id: "other" }, payload, "food"),
      /not found/,
    );
    const order = { id: "order-1" };
    store.transaction(() => engine.bind(engine.get(payment.id), order, "food"));
    assert.equal(order.paymentStatus, "PAID");
    assert.throws(
      () =>
        store.transaction(() =>
          engine.bind(engine.get(payment.id), { id: "order-2" }, "food"),
        ),
      /another booking/,
    );
    await assert.rejects(
      engine.initiate(customer, { ...body, requestId: `new-${body.requestId}` }),
      /already exists/,
    );
  }
});

test("wallet debit and receipt are atomic; insufficient funds and repeated requests cannot overdraw", async (t) => {
  const { store, engine } = setup(t);
  await assert.rejects(
    engine.initiate(customer, checkout(undefined, "wallet")),
    /Insufficient/,
  );
  assert.equal(engine.all().length, 0);
  const topup = await engine.initiate(customer, funding());
  await engine.simulate(customer, topup.id, "successful", "card");
  const body = checkout(undefined, "wallet");
  const paid = await engine.initiate(customer, body);
  assert.equal(paid.status, "PAID");
  await engine.initiate(customer, body);
  assert.equal(engine.wallet(customer).balance, 2500);
  const booking = { id: "order-1" };
  store.transaction(() => engine.bind(engine.get(paid.id), booking, "food"));
  store.transaction((state) => engine.settle(state, booking, 0));
  store.transaction((state) => engine.settle(state, booking, 0));
  assert.equal(engine.wallet(customer).balance, 5000);
  assert.equal(booking.paymentStatus, "REFUNDED");
});

test("provider transaction reuse rolls back the second wallet credit", async (t) => {
  const { engine } = setup(t, "test", {
    initiate: async () => "https://checkout.flutterwave.com/fixture",
    verify: async (p) => verified(p),
  });
  const first = await engine.initiate(customer, funding());
  await engine.verify(customer, first.id);
  const second = await engine.initiate(customer, funding("another-funding-0002"));
  await assert.rejects(engine.verify(customer, second.id));
  assert.equal(engine.wallet(customer).balance, 5000);
  assert.equal(engine.get(second.id).status, "PENDING");
});

test("eligible direct refunds are submitted once and completed responses remain pending until final disbursement", async (t) => {
  let refunds = 0;
  const { engine } = setup(t, "test", {
    initiate: async () => "https://checkout.flutterwave.com/fixture",
    verify: async (p) => verified(p),
    refund: async () => {
      refunds++;
      return { id: 444, status: "completed" };
    },
    readRefund: async () => ({
      id: 444,
      transaction_id: "gateway-123",
      amount_refunded: 2500,
      status: "completed-mpgs",
    }),
  });
  const payment = await engine.initiate(customer, checkout());
  await engine.verify(customer, payment.id);
  await Promise.all([
    engine.refund(customer, payment.id),
    engine.refund(customer, payment.id),
  ]);
  assert.equal(refunds, 1);
  assert.equal(engine.get(payment.id).status, "REFUND_PENDING");
  await engine.reconcileRefund(customer, payment.id);
  assert.equal(engine.get(payment.id).status, "REFUNDED");
  assert.equal(engine.wallet(customer).balance, 0);
});

test("verified funding reversal appends a debit rather than rewriting original credit", async (t) => {
  const { engine, store } = setup(t, "test", {
    initiate: async () => "https://checkout.flutterwave.com/fixture",
    verify: async (p) => verified(p),
    readRefund: async () => ({
      id: 444,
      TransactionId: "gateway-123",
      AmountRefunded: 5000,
      status: "completed-bank-transfer",
    }),
  });
  const payment = await engine.initiate(customer, funding());
  await engine.verify(customer, payment.id);
  const event = {
    event: "refund.completed",
    data: { id: 444, TransactionId: "gateway-123" },
  };
  await engine.webhook(
    {
      "x-paystack-signature": createHmac("sha512", config().secret)
        .update(JSON.stringify(event))
        .digest("hex"),
    },
    event,
    Buffer.from(JSON.stringify(event)),
  );
  await engine.webhook(
    {
      "x-paystack-signature": createHmac("sha512", config().secret)
        .update(JSON.stringify(event))
        .digest("hex"),
    },
    event,
    Buffer.from(JSON.stringify(event)),
  );
  assert.equal(engine.wallet(customer).balance, 0);
  assert.equal(store.read().ledger.length, 2);
  assert.equal(engine.get(payment.id).status, "REVERSED");
});

test("taxi consumes verified direct payment without a wallet hold or cash debt; cancellation records refundable policy difference", async (t) => {
  const { engine: payments, store } = setup(t);
  const state = initialState();
  state.drivers = [];
  const route = async () => ({
    distanceMetres: 2000,
    durationSeconds: 300,
    geometry: {
      type: "LineString",
      coordinates: [
        [3.47, 6.44],
        [3.48, 6.45],
      ],
    },
  });
  const taxi = new RideEngine(store, () => state, route);
  taxi.payments = payments;
  const quote = await taxi.quote(customer, {
    pickup: { latitude: 6.44, longitude: 3.47, label: "Pickup" },
    destination: { latitude: 6.45, longitude: 3.48, label: "Destination" },
  });
  payments.quote = async (_user, _service, payload) => ({
    amount: quote.categories[0].total,
    payload,
    snapshot: quote,
  });
  const body = {
    purpose: "checkout",
    service: "taxi",
    choice: "direct",
    requestId: "taxi-payment-0001",
    payload: {
      quoteId: quote.id,
      category: "economy",
      requestId: "taxi-payment-0001",
      requiresPayment: true,
      paymentMethod: "direct",
    },
  };
  await assert.rejects(taxi.create(customer, body.payload), /verified checkout/);
  const payment = await payments.initiate(customer, body);
  await payments.simulate(customer, payment.id, "successful", "opay");
  const ride = await taxi.create(customer, {
    ...body.payload,
    paymentIntentId: payment.id,
  });
  assert.equal(ride.paymentStatus, "PAID");
  assert.equal(store.read().ledger.length, 0);
  assert.equal(
    (await taxi.create(customer, { ...body.payload, paymentIntentId: payment.id })).id,
    ride.id,
  );
  await taxi.action(customer, { id: ride.id, action: "cancel" });
  assert.equal(payments.get(payment.id).status, "REFUND_DUE");
  assert.equal(
    store.read().ledger.some((item) => item.kind === "cash_due"),
    false,
  );
});

test("configuration refuses production mock and incompatible keys; Standard uses only v3 endpoints and enabled methods", async () => {
  assert.throws(() => paymentConfig({ NODE_ENV: "production", PAYMENTS_MODE: "mock" }));
  assert.throws(() =>
    paymentConfig({
      PAYMENTS_MODE: "test",
      FLUTTERWAVE_SECRET_KEY: "live-key",
      FLUTTERWAVE_WEBHOOK_SECRET: "x",
    }),
  );
  assert.throws(() => minor(1.001));
  assert.throws(() => minor(-1));
  const calls = [];
  const provider = new FlutterwaveProvider(config("test"), async (url, options) => {
    calls.push({ url, options });
    return {
      ok: true,
      json: async () => ({
        status: "success",
        data: { link: "https://checkout.flutterwave.com/v3/hosted/fixture" },
      }),
    };
  });
  await provider.initiate({
    id: "p",
    reference: "ref",
    amountMinor: 123400,
    email: "qa@example.test",
    customerId: "c",
    customerName: "QA",
    environment: "test",
  });
  assert.equal(calls[0].url, "https://api.flutterwave.com/v3/payments");
  assert.equal(
    JSON.parse(calls[0].options.body).payment_options,
    "opay,card,banktransfer",
  );
});

test("released unpaid checkout cannot fulfill after a late verified payment and becomes refund due", async (t) => {
  const { engine } = setup(t);
  const body = checkout();
  const payment = await engine.initiate(customer, body);
  await engine.abandon(customer, payment.id);
  const paid = await engine.simulate(customer, payment.id, "successful", "banktransfer");
  assert.equal(paid.status, "REFUND_DUE");
  assert.throws(
    () =>
      engine.authorize(
        customer,
        { ...body.payload, paymentIntentId: payment.id },
        "food",
      ),
    /Verified booking/,
  );
  assert.equal((await engine.refund(customer, payment.id)).status, "REFUNDED");
});

test("unpaid final taxi fare adjustment stays outstanding until a distinct verified balance payment", async (t) => {
  const { engine, store } = setup(t);
  const first = await engine.initiate(customer, { ...checkout(), service: "taxi" });
  await engine.simulate(customer, first.id, "successful", "card");
  const booking = {
    id: "taxi-1",
    customerId: customer.id,
    driverId: null,
    status: "TRIP_COMPLETED",
    requestId: "taxi-1",
    finalFare: 3000,
  };
  store.transaction((state) => {
    engine.bind(engine.get(first.id), booking, "taxi");
    state.rides.push(booking);
    assert.equal(engine.settle(state, booking, 3000), false);
  });
  assert.equal(store.read().rides[0].paymentStatus, "ADJUSTMENT_DUE");
  assert.equal(engine.get(first.id).outstandingMinor, 50000);
  engine.quote = async (_user, _service, payload) => ({
    amount: 500,
    payload,
    snapshot: null,
  });
  let releases = 0;
  engine.onBalanceSettled = () => releases++;
  const balance = await engine.initiate(customer, {
    purpose: "checkout",
    service: "taxi",
    choice: "direct",
    requestId: "taxi-balance-payment-01",
    payload: { balanceFor: booking.id, requestId: "taxi-balance-payment-01" },
  });
  await engine.simulate(customer, balance.id, "successful", "opay");
  await engine.verify(customer, balance.id);
  assert.equal(store.read().rides[0].paymentStatus, "PAID");
  assert.equal(store.read().rides[0].paymentOutstanding, 0);
  assert.equal(releases, 1);
  assert.equal(engine.wallet(customer).balance, 0);
});

test("package prepaid checkout binds the authoritative quote, skips wallet holds and refunds pre-collection cancellation", async (t) => {
  const { PackageEngine } = await import("../src/package-engine.js");
  const { engine: payments, store } = setup(t);
  const delivery = initialState();
  delivery.drivers = [];
  const route = async () => ({
    distanceMetres: 2000,
    durationSeconds: 300,
    geometry: {
      type: "LineString",
      coordinates: [
        [3.47, 6.44],
        [3.48, 6.45],
      ],
    },
  });
  const courier = new PackageEngine(store, () => delivery, route);
  courier.payments = payments;
  const quote = await courier.quote(customer, {
    pickup: { latitude: 6.44, longitude: 3.47, label: "Pickup" },
    destination: { latitude: 6.45, longitude: 3.48, label: "Destination" },
    package: {
      description: "Sealed documents",
      category: "documents",
      size: "small",
      weightKg: 1,
      recipientName: "QA recipient",
      recipientPhone: "08011112222",
      acceptedRestrictions: true,
    },
  });
  payments.quote = async (_user, _service, payload) => ({
    amount: quote.total,
    payload,
    snapshot: quote,
  });
  const payload = {
    quoteId: quote.id,
    requestId: "package-prepaid-0001",
    requiresPayment: true,
    paymentMethod: "direct",
    cashPayer: "customer",
  };
  const paid = await payments.initiate(customer, {
    purpose: "checkout",
    service: "package",
    choice: "direct",
    requestId: payload.requestId,
    payload,
  });
  await payments.simulate(customer, paid.id, "successful", "banktransfer");
  const booking = await courier.create(customer, {
    ...payload,
    paymentIntentId: paid.id,
  });
  assert.equal(booking.paymentStatus, "PAID");
  assert.equal(store.read().ledger.length, 0);
  await courier.action(customer, { id: booking.id, action: "cancel" });
  assert.equal(payments.get(paid.id).status, "REFUND_DUE");
  assert.equal(
    store.read().ledger.some((item) => item.kind === "wallet_hold"),
    false,
  );
});

test("uncertain provider initiation is never resubmitted blindly on a client retry", async (t) => {
  let calls = 0;
  const { engine } = setup(t, "test", {
    initiate: async () => {
      calls++;
      throw new Error("simulated timeout");
    },
  });
  await assert.rejects(engine.initiate(customer, funding()));
  const retry = await engine.initiate(customer, funding());
  assert.equal(calls, 1);
  assert.equal(retry.status, "INITIATION_UNKNOWN");
  assert.equal(engine.wallet(customer).balance, 0);
});

test("untagged legacy and simulated balances cannot become spendable live money", () => {
  const state = {
    ledger: [
      { customerId: "c", kind: "wallet_credit", amount: 50000 },
      { customerId: "c", kind: "wallet_credit", environment: "mock", amount: 1000 },
      { customerId: "c", kind: "wallet_credit", environment: "test", amount: 2000 },
      { customerId: "c", kind: "wallet_credit", environment: "live", amount: 3000 },
    ],
  };
  assert.equal(walletBalance(state, "c", "legacy"), 50000);
  assert.equal(walletBalance(state, "c", "mock"), 1000);
  assert.equal(walletBalance(state, "c", "test"), 2000);
  assert.equal(walletBalance(state, "c", "live"), 3000);
});
