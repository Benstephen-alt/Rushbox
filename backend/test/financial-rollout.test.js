import { ErrandBudgets } from "../src/errand-budgets.js";
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, scryptSync } from "node:crypto";
import { financialFixture, pricingFixture } from "./support/financial-fixture.js";
import { FinancialPricing } from "../src/financial-pricing.js";
import { FinancialRuntime } from "../src/financial-runtime.js";
import { FinancialBankAccounts } from "../src/financial-bank-accounts.js";
import { PaymentEngine } from "../src/payments.js";
import { PartnerEngine } from "../src/partners.js";
import { RideEngine } from "../src/ride-engine.js";
import { initialState, command } from "../src/domain.js";

const customer = {
  id: "customer-1",
  role: "customer",
  name: "Test Customer",
  email: "customer@example.test",
};
const driver = {
  id: "partner-1",
  role: "partner",
  driverId: "d1",
  name: "Test Driver",
  email: "driver@example.test",
};
const pickup = { latitude: 6.4474, longitude: 3.4723, label: "Pickup" };
const destination = { latitude: 6.46, longitude: 3.48, label: "Destination" };
const route = async () => ({
  distanceMetres: 4200,
  durationSeconds: 600,
  geometry: {
    type: "LineString",
    coordinates: [
      [3.47, 6.44],
      [3.48, 6.46],
    ],
  },
});
function setup(t, activate = true) {
  const { ledger, store } = financialFixture(t);
  const state = initialState();
  state.drivers[0].userId = driver.id;
  state.drivers[0].location = {
    ...pickup,
    accuracy: 10,
    demo: false,
    updatedAt: Date.now(),
  };
  const salt = "fixture-salt";
  const accounts = [customer, driver].map((user) => ({
    ...user,
    salt,
    passwordHash: scryptSync("password-fixture", salt, 64).toString("hex"),
  }));
  const partners = new PartnerEngine(store, accounts, () => state, randomBytes(32));
  partners.saveMember({
    userId: driver.id,
    driverId: "d1",
    services: ["TAXI_DRIVER", "DELIVERY_RIDER"],
    category: "INDEPENDENT_PARTNER",
    status: "ACTIVE",
  });
  const pricing = new FinancialPricing(ledger);
  pricing.publish("admin-1", {
    config: pricingFixture(),
    effectiveAt: "now",
    reason: "Configure rollout integration test environment",
  });
  const payments = new PaymentEngine(store, {
    config: {
      mode: "mock",
      methods: ["card", "banktransfer", "opay"],
      origin: "https://fixture.invalid",
    },
  });
  const finance = new FinancialRuntime(ledger, pricing, {
    store,
    getState: () => state,
    accounts,
    partners,
    payments,
    route,
  });
  new ErrandBudgets(finance, { getOrders: () => state.orders });
  const banks = new FinancialBankAccounts(finance);
  payments.finance = finance;
  const rides = new RideEngine(store, () => state, route);
  rides.finance = finance;
  rides.payments = payments;
  const commit = (operation) =>
    store.transaction((financial) => {
      const result = operation(financial);
      finance.syncBookings(financial);
      return result;
    });
  payments.commit = commit;
  rides.commit = commit;
  if (activate) {
    const proposal = finance.proposeActivation("admin-1", {
      reason: "Reconciled opening balances against isolated fixtures",
      evidenceReference: "mock-reconciliation-evidence",
    });
    finance.approveActivation("admin-2", {
      id: proposal.id,
      reason: "Independently checked mock opening balances",
    });
  }
  return { ledger, store, state, partners, pricing, payments, finance, banks, rides };
}
test("single-admin cutover rejects changed balances and duplicate opening journals", (t) => {
  const { finance, store, ledger } = setup(t, false);
  store.transaction((state) =>
    state.ledger.push({
      id: "old-credit",
      operationKey: "old-credit",
      kind: "wallet_credit",
      environment: "mock",
      customerId: customer.id,
      amount: 5000,
    }),
  );
  const input = {
    reason: "Reviewed original wallet funding and receipts",
    evidenceReference: "verified-original-bank-receipts",
  };
  const proposal = finance.proposeActivation("admin-1", input);
  store.transaction((state) =>
    state.ledger.push({
      id: "new-credit",
      operationKey: "new-credit",
      kind: "wallet_credit",
      environment: "mock",
      customerId: customer.id,
      amount: 100,
    }),
  );
  assert.throws(
    () =>
      finance.approveActivation("admin-2", {
        id: proposal.id,
        reason: "Snapshot is now outdated",
      }),
    /changed/,
  );
  const current = finance.proposeActivation("admin-1", input);
  finance.approveActivation("admin-1", {
    id: current.id,
    reason: "Independently reconciled updated customer funds",
  });
  assert.equal(ledger.balance("CUSTOMER_WALLET", customer.id), 510000);
  assert.equal(ledger.balance("PLATFORM_REVENUE"), 0);
  assert.throws(
    () =>
      finance.approveActivation("admin-3", {
        id: current.id,
        reason: "Cannot repeat opening journals",
      }),
    /already/,
  );
});

test("company revenue-share compensation rounds in kobo rather than whole naira", (t) => {
  const { finance } = setup(t);
  assert.equal(
    finance.companyEarningKobo(
      { compensation: { type: "REVENUE_SHARE", share: 0.5 } },
      10001,
    ),
    5001,
  );
  assert.throws(
    () =>
      finance.companyEarningKobo(
        { compensation: { type: "REVENUE_SHARE", share: 0.123456 } },
        10001,
      ),
    /basis-point precision/,
  );
});
test("actual prepaid taxi lifecycle allocates verified fare to driver without legacy commission", async (t) => {
  const { payments, rides, ledger, store } = setup(t);
  const quote = await rides.quote(customer, { pickup, destination });
  const category = quote.categories[0];
  payments.quote = async (_user, _service, payload) => ({
    amount: category.total,
    payload,
    snapshot: quote,
    financialSnapshot: category.financeSnapshot,
  });
  const payload = {
    requestId: "rollout-taxi-booking-0001",
    quoteId: quote.id,
    category: category.id,
    paymentMethod: "direct",
    requiresPayment: true,
  };
  const payment = await payments.initiate(customer, {
    purpose: "checkout",
    service: "taxi",
    choice: "direct",
    requestId: "rollout-taxi-payment-0001",
    payload,
  });
  await payments.simulate(customer, payment.id, "successful", "card");
  assert.equal(ledger.balance("CUSTOMER_WALLET", customer.id), 0);
  const booking = await rides.create(customer, {
    ...payload,
    paymentIntentId: payment.id,
  });
  for (const action of ["accept", "approach", "arrive"])
    await rides.action(driver, { id: booking.id, action });
  await rides.action(driver, {
    id: booking.id,
    action: "start",
    pin: store.read().rides[0].pin,
  });
  await rides.action(driver, { id: booking.id, action: "complete" });
  assert.equal(
    ledger.balance("DRIVER_AVAILABLE", driver.id),
    category.financeSnapshot.partnerKobo,
  );
  assert.equal(ledger.balance("PLATFORM_REVENUE"), category.financeSnapshot.platformKobo);
  assert.equal(ledger.balance("BOOKING_ESCROW", payment.id), 0);
});
test("funding and wallet checkout use authoritative journal balances and refund idempotently", async (t) => {
  const { payments, finance, ledger } = setup(t);
  const funding = await payments.initiate(customer, {
    purpose: "funding",
    requestId: "rollout-funding-00001",
    amount: 5000,
  });
  await payments.simulate(customer, funding.id, "successful", "card");
  await payments.simulate(customer, funding.id, "successful", "card");
  const snapshot = finance.pricing.quote("errand", { partnerFareKobo: 100000 });
  payments.quote = async (_user, _service, payload) => ({
    amount: snapshot.totalKobo / 100,
    payload,
    financialSnapshot: snapshot,
  });
  const checkout = await payments.initiate(customer, {
    purpose: "checkout",
    choice: "wallet",
    service: "errand",
    requestId: "rollout-checkout-0001",
    payload: { requestId: "rollout-booking-00001" },
  });
  assert.equal(payments.wallet(customer).balance, 3800);
  await payments.refund(customer, checkout.id);
  await payments.refund(customer, checkout.id);
  assert.equal(ledger.balance("CUSTOMER_WALLET", customer.id), 500000);
});
test("bank details are encrypted, password protected and kept at a stable withdrawal version", async (t) => {
  const { banks, finance, ledger } = setup(t);
  await assert.rejects(
    banks.save(driver, {
      password: "wrong",
      bankCode: "MOCK",
      accountNumber: "0123456789",
    }),
    /password/,
  );
  const bank = await banks.save(driver, {
    password: "password-fixture",
    bankCode: "MOCK",
    accountNumber: "0123456789",
  });
  assert.equal(bank.status, "VERIFIED");
  assert.equal(bank.lastFour, "6789");
  assert.equal(
    JSON.stringify(finance.get("banks", bank.id)).includes("0123456789"),
    false,
  );
  ledger.post("cleared-rollout-earnings", [
    { kind: "PAYMENT_CLEARING", debitKobo: 100000 },
    { kind: "DRIVER_AVAILABLE", owner: driver.id, creditKobo: 100000 },
  ]);
  const withdrawal = finance.reserveWithdrawal(
    driver.id,
    "DRIVER_AVAILABLE",
    { requestId: "rollout-withdraw-0001", amountKobo: 50000 },
    finance.get("banks", bank.id),
  );
  await banks.save(driver, {
    password: "password-fixture",
    bankCode: "MOCK",
    accountNumber: "9876543210",
  });
  assert.equal(finance.get("withdrawals", withdrawal.id).bankId, bank.id);
});
test("direct weekly subscription verifies payment without crediting customer wallet", async (t) => {
  const { payments, finance, ledger } = setup(t);
  const period = finance.subscriptions.ensure(driver.id, "taxi");
  const payment = await payments.initiate(driver, {
    purpose: "subscription",
    requestId: "rollout-subscription-0001",
    payload: { subscriptionId: period.id },
  });
  await payments.simulate(driver, payment.id, "successful", "banktransfer");
  assert.equal(finance.get("subscriptions", period.id).paymentStatus, "PAID");
  assert.equal(ledger.balance("SUBSCRIPTION_REVENUE"), period.amountKobo);
  assert.equal(ledger.balance("CUSTOMER_WALLET", driver.id), 0);
});

test("food and errand checkout retain confirmed road pricing through completion", async (t) => {
  const { finance, payments, state, store, ledger } = setup(t);
  state.vendors[0].location = pickup;
  for (const service of ["food", "errand"]) {
    const details =
      service === "food"
        ? { items: [{ productId: "p1", quantity: 2 }] }
        : {
            pickup: "Pickup",
            description: "Buy groceries",
            budget: 5000,
            instructions: "Call on arrival",
            pickupCoordinates: pickup,
          };
    const body = {
      type: service,
      ...details,
      destination: "Destination",
      destinationCoordinates: destination,
      requestId: "rollout-" + service + "-booking-0001",
    };
    const shown = await finance.orderQuote(customer, service, body);
    const payload = { ...body, quoteId: shown.quoteId, expectedTotal: shown.total };
    const quote = finance.orderQuoteOwned(customer, payload);
    payments.quote = async () => ({
      amount: shown.total,
      payload,
      snapshot: quote,
      financialSnapshot: quote.snapshot,
    });
    if (service === "errand") {
      const funding = await payments.initiate(customer, {
        purpose: "funding",
        amount: shown.total,
        requestId: "rollout-errand-funding-001",
      });
      await payments.simulate(customer, funding.id, "successful", "card");
    }
    const payment = await payments.initiate(customer, {
      purpose: "checkout",
      service,
      choice: service === "errand" ? "wallet" : "direct",
      requestId: "rollout-" + service + "-payment-0001",
      payload,
    });
    await payments.simulate(customer, payment.id, "successful", "card");
    const order = command(
      state,
      "create",
      { ...payload, customerId: customer.id },
      { quote },
    );
    store.transaction(() => payments.bind(payments.get(payment.id), order, service));
    order.driverId = driver.driverId;
    order.status = "assigned";
    for (let step = 0; step < 4; step++)
      command(state, "advance", { id: order.id, pin: order.pin });
    store.transaction((financial) => finance.syncBookings(financial, state));
    assert.equal(finance.get("allocations", payment.id).status, "ELIGIBLE");
    assert.equal(ledger.balance("BOOKING_ESCROW", payment.id), 0);
    if (service === "food")
      assert.equal(
        ledger.balance("RESTAURANT_AVAILABLE", order.vendorId),
        quote.snapshot.restaurantKobo,
      );
    else assert.equal(ledger.balance("ERRAND_BUDGET", customer.id), 0);
  }
});
test("reviewed refund after withdrawal records debt without overdrawing earnings", async (t) => {
  const { finance, payments, ledger } = setup(t);
  const snapshot = finance.pricing.quote("taxi", { partnerFareKobo: 100000 });
  const payload = { requestId: "refund-review-booking-0001" };
  payments.quote = async () => ({
    amount: snapshot.totalKobo / 100,
    payload,
    financialSnapshot: snapshot,
  });
  const payment = await payments.initiate(customer, {
    purpose: "checkout",
    service: "taxi",
    choice: "direct",
    requestId: "refund-review-payment-0001",
    payload,
  });
  await payments.simulate(customer, payment.id, "successful", "card");
  finance.complete(payment.id, {
    bookingId: "finished-trip",
    partnerId: driver.id,
    service: "taxi",
    completed: true,
    settled: true,
  });
  const stored = payments.get(payment.id);
  stored.orderId = "finished-trip";
  payments.save(stored);
  const withdrawal = finance.reserveWithdrawal(
    driver.id,
    "DRIVER_AVAILABLE",
    { requestId: "refund-review-withdraw-0001", amountKobo: 99000 },
    { id: "bank", ownerId: driver.id, version: 1, status: "VERIFIED" },
  );
  finance.reviewWithdrawal("admin-a", withdrawal.id, {
    status: "APPROVED",
    reason: "Verified cleared partner earnings",
  });
  finance.reviewWithdrawal("admin-a", withdrawal.id, {
    status: "PROCESSING",
    reason: "Submitted manual bank instruction",
  });
  finance.reviewWithdrawal("admin-b", withdrawal.id, {
    status: "PAID",
    reason: "Independently verified bank settlement",
    evidenceReference: "confirmed-bank-settlement",
  });
  finance.authorizeRefund("admin-b", {
    paymentId: payment.id,
    amountKobo: snapshot.totalKobo,
    reason: "Reviewed customer refund after completed service",
  });
  await payments.refund(customer, payment.id);
  assert.equal(ledger.balance("DRIVER_AVAILABLE", driver.id), 0);
  assert.equal(ledger.balance("PARTNER_DEBT", driver.id), 100000);
  assert.equal(ledger.balance("REFUND_PAYABLE", payment.id), 0);
  assert.equal(ledger.balance("PLATFORM_REVENUE"), 1000);
});

test("package native flow credits only the delivered rider fare", async (t) => {
  const { PackageEngine } = await import("../src/package-engine.js");
  const { finance, payments, state, store, ledger } = setup(t);
  state.drivers[0].role = "both";
  const courier = new PackageEngine(store, () => state, route);
  courier.finance = finance;
  courier.payments = payments;
  courier.commit = (operation) =>
    store.transaction((financial) => {
      const result = operation(financial);
      finance.syncBookings(financial);
      return result;
    });
  const quote = await courier.quote(customer, {
    pickup,
    destination,
    package: {
      description: "Sealed documents",
      category: "documents",
      size: "small",
      weightKg: 1,
      recipientName: "Recipient",
      recipientPhone: "08011112222",
      acceptedRestrictions: true,
    },
  });
  const payload = {
    quoteId: quote.id,
    requestId: "rollout-parcel-booking-0001",
    requiresPayment: true,
    paymentMethod: "direct",
    cashPayer: "customer",
  };
  payments.quote = async () => ({
    amount: quote.total,
    payload,
    snapshot: quote,
    financialSnapshot: quote.financeSnapshot,
  });
  const payment = await payments.initiate(customer, {
    purpose: "checkout",
    service: "package",
    choice: "direct",
    requestId: "rollout-parcel-payment-0001",
    payload,
  });
  await payments.simulate(customer, payment.id, "successful", "card");
  const booking = await courier.create(customer, {
    ...payload,
    paymentIntentId: payment.id,
  });
  for (const action of [
    "accept",
    "approach",
    "arrive-pickup",
    "collect",
    "start-transit",
  ])
    await courier.action(driver, { id: booking.id, action });
  assert.equal(ledger.balance("RIDER_AVAILABLE", driver.id), 0);
  state.drivers[0].location = {
    ...destination,
    accuracy: 10,
    demo: false,
    updatedAt: Date.now(),
  };
  await courier.action(driver, { id: booking.id, action: "arrive-destination" });
  await courier.action(driver, {
    id: booking.id,
    action: "deliver",
    code: store.read().packages[0].deliveryCode,
  });
  assert.equal(
    ledger.balance("RIDER_AVAILABLE", driver.id),
    quote.financeSnapshot.partnerKobo,
  );
  assert.equal(ledger.balance("PLATFORM_REVENUE"), quote.financeSnapshot.platformKobo);
});

test("company cash compensation remains pending until the full collection is remitted", async (t) => {
  const { finance, partners, state, rides, ledger } = setup(t);
  const member = {
    ...partners.membership(driver.id),
    category: "COMPANY_FLEET",
    companyId: "company-1",
    compensation: { type: "PER_JOB", amount: 600 },
    commissionRate: 0,
  };
  partners.saveMember(member);
  state.drivers[0].fleetProfile = member;
  const quote = await rides.quote(customer, { pickup, destination });
  const booking = await rides.create(customer, {
    quoteId: quote.id,
    category: "economy",
    paymentMethod: "cash",
    requestId: "company-cash-trip-0001",
  });
  for (const action of ["accept", "approach", "arrive"])
    await rides.action(driver, { id: booking.id, action });
  await rides.action(driver, {
    id: booking.id,
    action: "start",
    pin: rides.view(customer).rides[0].pin,
  });
  await rides.action(driver, { id: booking.id, action: "complete" });
  await rides.action(driver, { id: booking.id, action: "cash-collected" });
  assert.equal(ledger.balance("DRIVER_AVAILABLE", driver.id), 0);
  assert.equal(ledger.balance("DRIVER_PENDING", driver.id), 60000);
  const cash = finance.list("cash", driver.id)[0];
  const amountKobo = quote.categories[0].financeSnapshot.totalKobo;
  assert.equal(ledger.balance("CASH_CHARGE_RECEIVABLE", driver.id), amountKobo);
  finance.reconcileCash("admin-2", cash.id, {
    amountKobo,
    reference: "verified-company-bank-remittance",
    reason: "Verified full company cash collection remitted to bank",
  });
  assert.equal(ledger.balance("DRIVER_AVAILABLE", driver.id), 60000);
  assert.equal(ledger.balance("DRIVER_PENDING", driver.id), 0);
});

test("one administrator can upload and confirm payout evidence; explicit confirmation remains required", async (t) => {
  const { finance, banks, ledger } = setup(t);
  const bank = await banks.save(driver, {
    password: "password-fixture",
    bankCode: "MOCK",
    accountNumber: "0123456789",
  });
  ledger.post("verified-payout-earnings", [
    { kind: "PAYMENT_CLEARING", debitKobo: 100000 },
    { kind: "DRIVER_AVAILABLE", owner: driver.id, creditKobo: 100000 },
  ]);
  const withdrawal = finance.reserveWithdrawal(
    driver.id,
    "DRIVER_AVAILABLE",
    { requestId: "evidence-withdrawal-0001", amountKobo: 50000 },
    finance.get("banks", bank.id),
  );
  const reason = "Independently reviewed cleared earnings and bank ownership";
  banks.reviewWithdrawal("admin-1", { id: withdrawal.id, status: "APPROVED", reason });
  banks.reviewWithdrawal("admin-1", { id: withdrawal.id, status: "PROCESSING", reason });
  const proof = banks.evidence("admin-1", {
    withdrawalId: withdrawal.id,
    base64: Buffer.from("%PDF-1.4\n" + "mock evidence ".repeat(15)).toString("base64"),
    outcome: "SUCCESS",
    bankReference: "verified-bank-evidence-reference",
    reason,
  });
  assert.throws(
    () =>
      banks.reviewWithdrawal("admin-1", {
        id: withdrawal.id,
        status: "PAID",
        evidenceReference: proof.id,
        confirmBankEvidence: false,
        reason,
      }),
    /Review/,
  );
  banks.proof("admin-1", proof.id, reason);
  banks.reviewWithdrawal("admin-1", {
    id: withdrawal.id,
    status: "PAID",
    evidenceReference: proof.id,
    confirmBankEvidence: true,
    reason,
  });
  assert.equal(finance.get("withdrawals", withdrawal.id).status, "PAID");
});

test("single-admin funding dispute review reserves wallet funds and final reversal creates no extra credit", async (t) => {
  const { finance, payments, banks, ledger, store } = setup(t);
  const payment = await payments.initiate(customer, {
    purpose: "funding",
    requestId: "disputed-funding-0001",
    amount: 5000,
  });
  await payments.simulate(customer, payment.id, "successful", "card");
  store.transaction(() => {
    const current = payments.get(payment.id);
    current.status = "REVERSAL_REVIEW";
    payments.save(current);
    finance.freezePayment(current);
  });
  assert.equal(ledger.balance("CUSTOMER_WALLET", customer.id), 0);
  assert.equal(ledger.balance("CUSTOMER_DISPUTE_PENDING", payment.id), 500000);
  const reason = "Reviewed the provider's final funding reversal decision";
  const proof = banks.evidence("admin-1", {
    paymentId: payment.id,
    base64: Buffer.from("%PDF-1.4\n" + "provider evidence ".repeat(15)).toString(
      "base64",
    ),
    outcome: "FAILURE",
    bankReference: "verified-final-provider-dispute",
    reason,
  });
  assert.throws(
    () =>
      banks.resolveDispute("admin-1", {
        paymentId: payment.id,
        evidenceReference: proof.id,
        confirmBankEvidence: false,
        reason,
      }),
    /Verify/,
  );
  banks.resolveDispute("admin-1", {
    paymentId: payment.id,
    evidenceReference: proof.id,
    confirmBankEvidence: true,
    reason,
  });
  assert.equal(payments.get(payment.id).status, "REVERSED");
  assert.equal(ledger.balance("CUSTOMER_WALLET", customer.id), 0);
  assert.equal(ledger.balance("CUSTOMER_DISPUTE_PENDING", payment.id), 0);
  assert.equal(ledger.balance("PAYMENT_CLEARING"), 0);
});

test("a paid weekly subscription cannot be refunded as an unbound customer order", async (t) => {
  const { finance, payments } = setup(t);
  const period = finance.subscriptions.ensure(driver.id, "taxi");
  const payment = await payments.initiate(driver, {
    purpose: "subscription",
    requestId: "nonrefundable-subscription-0001",
    payload: { subscriptionId: period.id },
  });
  await payments.simulate(driver, payment.id, "successful", "card");
  await assert.rejects(payments.refund(driver, payment.id), /no verified refundable/);
});

test("concurrent wallet checkouts cannot spend the same authoritative funds", async (t) => {
  const { finance, payments, ledger } = setup(t);
  const funding = await payments.initiate(customer, {
    purpose: "funding",
    requestId: "concurrent-funding-0001",
    amount: 2000,
  });
  await payments.simulate(customer, funding.id, "successful", "card");
  const snapshot = finance.pricing.quote("taxi", { partnerFareKobo: 100000 });
  payments.quote = async (_user, _service, payload) => ({
    amount: snapshot.totalKobo / 100,
    payload,
    financialSnapshot: snapshot,
  });
  const results = await Promise.allSettled(
    [1, 2].map((index) =>
      payments.initiate(customer, {
        purpose: "checkout",
        service: "taxi",
        choice: "wallet",
        requestId: "concurrent-payment-000" + index,
        payload: { requestId: "concurrent-booking-000" + index },
      }),
    ),
  );
  assert.equal(results.filter((row) => row.status === "fulfilled").length, 1);
  assert.equal(ledger.balance("CUSTOMER_WALLET", customer.id), 80000);
  assert.equal(finance.list("allocations").length, 1);
});
