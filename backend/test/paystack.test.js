import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { PaystackProvider, verifyPaystackWebhook } from "../src/paystack.js";
import { PaymentEngine, paymentConfig } from "../src/payments.js";
import { RideStore } from "../src/ride-store.js";
const config = {
  mode: "test",
  secret: "sk_test_fixture",
  methods: ["card", "banktransfer"],
  origin: "https://rushbox.example.test",
};
const receipt = {
  id: "pay-1",
  reference: "RB-test-reference",
  amountMinor: 12345,
  email: "qa@example.test",
  customerId: "c1",
  environment: "test",
  purpose: "funding",
};
const result = {
  id: 1234,
  reference: receipt.reference,
  amount: 12345,
  domain: "test",
  currency: "NGN",
  status: "success",
  channel: "bank_transfer",
  customer: { email: receipt.email },
  metadata: {
    rushbox_customer: "c1",
    rushbox_payment: "pay-1",
    rushbox_purpose: "funding",
    checkout_session: null,
  },
};
function provider(data, calls = []) {
  return new PaystackProvider(config, async (url, options) => {
    calls.push({ url, options });
    return { ok: true, json: async () => ({ status: true, data }) };
  });
}
test("Paystack initializes exact kobo with hosted channels and server-owned reference", async () => {
  const calls = [];
  assert.equal(
    await provider(
      {
        authorization_url: "https://checkout.paystack.com/session",
        reference: receipt.reference,
      },
      calls,
    ).initiate(receipt),
    "https://checkout.paystack.com/session",
  );
  assert.equal(calls[0].url, "https://api.paystack.co/transaction/initialize");
  const body = JSON.parse(calls[0].options.body);
  assert.equal(body.amount, 12345);
  assert.deepEqual(body.channels, ["card", "bank_transfer"]);
  assert.equal(body.metadata.rushbox_payment, receipt.id);
  assert.equal(body.callback_url, config.origin + "/api/payments/return");
  for (const url of [
    "http://checkout.paystack.com/session",
    "https://checkout.paystack.com.evil.test/session",
    "https://evil.test/session",
  ])
    await assert.rejects(
      provider({ authorization_url: url, reference: receipt.reference }).initiate(
        receipt,
      ),
    );
  await assert.rejects(
    provider({
      authorization_url: "https://checkout.paystack.com/session",
      reference: "different",
    }).initiate(receipt),
  );
});
test("Paystack verifies by our reference, normalizes kobo, and rejects wrong environment or malformed amount", async () => {
  const calls = [];
  const value = await provider(result, calls).verify(receipt, "attacker-controlled-id");
  assert.equal(
    calls[0].url,
    "https://api.paystack.co/transaction/verify/" + receipt.reference,
  );
  assert.equal(value.amount, 123.45);
  assert.equal(value.status, "successful");
  assert.equal(value.tx_ref, receipt.reference);
  for (const override of [
    { domain: "live" },
    { amount: "12345" },
    { amount: 123.45 },
    { amount: 0 },
  ])
    await assert.rejects(provider({ ...result, ...override }).verify(receipt));
});
test("Paystack refund sends kobo; only processed, matching refunds become successful", async () => {
  const calls = [];
  await provider({ id: 77 }, calls).refund({
    ...receipt,
    providerTransaction: "1234",
    refundDueMinor: 2345,
  });
  assert.equal(calls[0].url, "https://api.paystack.co/refund");
  assert.equal(JSON.parse(calls[0].options.body).amount, 2345);
  const refund = {
    id: 77,
    amount: 2345,
    currency: "NGN",
    domain: "test",
    transaction: { id: 1234 },
    status: "processed",
  };
  assert.equal((await provider(refund).readRefund(77)).amount_refunded, 23.45);
  assert.equal((await provider(refund).readRefund(77)).status, "successful");
  assert.equal(
    (await provider({ ...refund, status: "processing" }).readRefund(77)).status,
    "processing",
  );
  await assert.rejects(provider({ ...refund, currency: "USD" }).readRefund(77));
});
test("Webhook authentication uses exact raw bytes and rejects tampering and expired signed timestamps", () => {
  const raw = Buffer.from('{ "event": "charge.success", "note": "₦1.50" }');
  const signature = createHmac("sha512", config.secret).update(raw).digest("hex");
  assert.equal(
    verifyPaystackWebhook({ "x-paystack-signature": signature }, raw, config),
    true,
  );
  assert.equal(
    verifyPaystackWebhook(
      { "x-paystack-signature": signature },
      Buffer.from(JSON.stringify(JSON.parse(raw))),
      config,
    ),
    false,
  );
  assert.equal(
    verifyPaystackWebhook({ "x-paystack-signature": "wrong" }, raw, config),
    false,
  );
  const signing = { ...config, webhookSecret: "whsec_fixture" };
  const t = Math.floor(Date.now() / 1000);
  const signed = createHmac("sha512", signing.webhookSecret)
    .update(t + ".")
    .update(raw)
    .digest("hex");
  const headers = {
    "paystack-signature": `t=${t},v1=whk_rotated:${"0".repeat(128)},v1=whk_current:${signed}`,
  };
  assert.equal(verifyPaystackWebhook(headers, raw, signing, t * 1000), true);
  assert.equal(verifyPaystackWebhook(headers, raw, signing, (t + 301) * 1000), false);
  assert.equal(
    verifyPaystackWebhook({ "x-paystack-signature": signature }, raw, signing),
    false,
  );
});
test("Signed charge events are independently verified, replay-safe and cannot settle another provider", async (t) => {
  const store = new RideStore(":memory:");
  t.after(() => store.close());
  const customer = {
    role: "customer",
    id: "c1",
    email: receipt.email,
    name: "QA",
    phone: "08010000001",
  };
  let snapshot;
  const engine = new PaymentEngine(store, {
    config,
    provider: {
      initiate: async () => "https://checkout.paystack.com/fixture",
      verify: async (p) => ({
        ...result,
        id: 9001,
        tx_ref: p.reference,
        amount: p.amountMinor / 100,
        status: "successful",
        customer: { email: p.email },
        meta: { rushbox_customer: p.customerId, rushbox_payment: p.id },
        payment_type: "card",
      }),
    },
  });
  const payment = await engine.initiate(customer, {
    purpose: "funding",
    requestId: "paystack-test-0001",
    amount: 123.45,
  });
  assert.equal(payment.provider, "paystack");
  const event = {
    event: "charge.success",
    data: { reference: payment.reference, amount: 1 },
  };
  const raw = Buffer.from(JSON.stringify(event));
  const headers = {
    "x-paystack-signature": createHmac("sha512", config.secret).update(raw).digest("hex"),
  };
  await engine.webhook(headers, event, raw);
  await engine.webhook(headers, event, raw);
  assert.equal(engine.wallet(customer).balance, 123.45);
  assert.equal(store.read().ledger.length, 1);
  snapshot = engine.get(payment.id);
  delete snapshot.provider;
  engine.save(snapshot);
  assert.equal(engine.gateway(snapshot), engine.providerOverride);
  const strict = new PaymentEngine(store, { config });
  assert.throws(() => strict.gateway(snapshot), /original server credentials/);
  assert.equal(strict.gateway({ ...snapshot, provider: "paystack" }), strict.provider);
});
test("Paystack config rejects wrong keys, live activation without opt-in, and unsupported live channels", () => {
  assert.equal(
    paymentConfig({
      PAYMENTS_MODE: "test",
      PAYSTACK_SECRET_KEY: config.secret,
      PAYMENTS_PUBLIC_ORIGIN: config.origin,
    }).provider,
    "paystack",
  );
  for (const env of [
    { PAYMENTS_MODE: "test", PAYSTACK_SECRET_KEY: "sk_live_fixture" },
    { PAYMENTS_MODE: "live", PAYSTACK_SECRET_KEY: "sk_live_fixture" },
    {
      PAYMENTS_MODE: "test",
      PAYSTACK_SECRET_KEY: config.secret,
      PAYSTACK_PAYMENT_METHODS: "opay",
    },
  ])
    assert.throws(() => paymentConfig({ ...env, PAYMENTS_PUBLIC_ORIGIN: config.origin }));
});
test("customer-paid Paystack fees credit only the requested amount; unexplained differences stay held", async () => {
  // Paystack passing charges to the customer: ₦1,000 requested, ₦1,015.23 charged.
  const charged = await provider({
    ...result,
    amount: 101523,
    requested_amount: 100000,
    fees: 1523,
  }).verify({ ...receipt, amountMinor: 100000 });
  assert.equal(charged.amountMinor, 100000);
  assert.equal(charged.amount, 1000);
  assert.equal(charged.chargedMinor, 101523);
  assert.equal(charged.customerPaidFeeKobo, 1523);
  // Extra charged beyond Paystack's own fee is not explained: keep the total,
  // so the payment engine's exact-amount check holds it for review.
  for (const override of [
    { amount: 105000, requested_amount: 100000, fees: 1523 },
    { amount: 101523, requested_amount: 100000 },
    { amount: 101523, requested_amount: "100000", fees: 1523 },
    { amount: 100000, requested_amount: 101523, fees: 1523 },
  ]) {
    const held = await provider({ ...result, ...override }).verify(receipt);
    assert.equal(held.amountMinor, override.amount);
    assert.equal(held.customerPaidFeeKobo, 0);
  }
  // Business-paid fees: amount equals the requested amount.
  const plain = await provider({ ...result, requested_amount: 12345, fees: 200 }).verify(
    receipt,
  );
  assert.equal(plain.amountMinor, 12345);
  assert.equal(plain.customerPaidFeeKobo, 0);
});
test("a customer-fee funding held for review is credited once at the requested amount on re-check", async (t) => {
  const store = new RideStore(":memory:");
  t.after(() => store.close());
  const customer = {
    role: "customer",
    id: "c1",
    email: receipt.email,
    name: "QA",
    phone: "08010000001",
  };
  let payment;
  let explained = false;
  let engine;
  const stored = () => engine.get(payment.id);
  const fetcher = async () => ({
    ok: true,
    json: async () => ({
      status: true,
      data: {
        ...result,
        id: 9002,
        reference: payment.reference,
        channel: "card",
        // First answer: an unexplained extra (no fee reported) is held.
        amount: 101523,
        requested_amount: 100000,
        ...(explained ? { fees: 1523 } : {}),
        metadata: {
          rushbox_customer: "c1",
          rushbox_payment: payment.id,
          rushbox_purpose: stored().fundingKind || stored().purpose,
          checkout_session: stored().checkoutSessionId || null,
        },
      },
    }),
  });
  engine = new PaymentEngine(store, {
    config: { ...config, feeBearer: "customer" },
    provider: new PaystackProvider(config, fetcher),
  });
  engine.provider.initiate = async () => "https://checkout.paystack.com/fixture";
  payment = await engine.initiate(customer, {
    purpose: "funding",
    requestId: "paystack-fee-0001",
    amount: 1000,
  });
  assert.equal((await engine.verify(customer, payment.id)).status, "REVIEW_REQUIRED");
  assert.equal(engine.wallet(customer).balance, 0);
  explained = true;
  assert.equal((await engine.verify(customer, payment.id)).status, "PAID");
  await engine.verify(customer, payment.id);
  assert.equal(engine.wallet(customer).balance, 1000);
  assert.equal(store.read().ledger.length, 1);
  assert.equal(engine.get(payment.id).customerPaidFeeKobo, 1523);
});
