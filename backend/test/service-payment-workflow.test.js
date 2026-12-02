import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { financialFixture, pricingFixture } from "./support/financial-fixture.js";
import { FinancialPricing } from "../src/financial-pricing.js";
import { FinancialRuntime } from "../src/financial-runtime.js";
import { PaymentEngine } from "../src/payments.js";
import { PartnerEngine } from "../src/partners.js";
import { RideEngine } from "../src/ride-engine.js";
import { PackageEngine } from "../src/package-engine.js";
import { ServicePaymentWorkflow } from "../src/service-payment-workflow.js";
import { ErrandBudgets } from "../src/errand-budgets.js";
import { WalletCheckouts } from "../src/wallet-checkouts.js";
import { initialState, command } from "../src/domain.js";

const customer = {
  id: "customer-1",
  role: "customer",
  name: "QA Customer",
  email: "qa@example.test",
};
const partner = { id: "partner-1", driverId: "d1", role: "partner", name: "QA Partner" };
const pickup = { latitude: 6.4474, longitude: 3.4723, label: "Pickup" },
  destination = { latitude: 6.46, longitude: 3.48, label: "Destination" };
const route = async (start, end) => ({
  distanceMetres: 4200,
  durationSeconds: 600,
  geometry: {
    type: "LineString",
    coordinates: [
      [start.longitude, start.latitude],
      [end.longitude, end.latitude],
    ],
  },
  calculatedAt: Date.now(),
});
function setup(t) {
  const { ledger, store } = financialFixture(t),
    state = initialState();
  state.orders = [];
  state.drivers = [
    {
      ...state.drivers[0],
      role: "both",
      online: true,
      approved: true,
      suspended: false,
      userId: partner.id,
      location: { ...pickup, demo: false, updatedAt: Date.now() },
    },
  ];
  const partners = new PartnerEngine(
    store,
    [customer, partner],
    () => state,
    randomBytes(32),
  );
  partners.saveMember({
    userId: partner.id,
    driverId: "d1",
    services: ["TAXI_DRIVER", "DELIVERY_RIDER"],
    category: "INDEPENDENT_PARTNER",
    status: "ACTIVE",
  });
  const pricing = new FinancialPricing(ledger);
  pricing.publish("admin", {
    config: pricingFixture(),
    effectiveAt: "now",
    reason: "Configure isolated service lifecycle tests",
  });
  const payments = new PaymentEngine(store, {
    config: {
      mode: "mock",
      methods: ["card"],
      origin: "https://fixture.invalid",
      walletFirst: true,
    },
  });
  const finance = new FinancialRuntime(ledger, pricing, {
    store,
    getState: () => state,
    accounts: [customer, partner],
    partners,
    payments,
    route,
  });
  finance.save("rollout", { id: "active", status: "ACTIVE" });
  payments.finance = finance;
  const rides = new RideEngine(store, () => state, route),
    packages = new PackageEngine(store, () => state, route);
  const commit = (operation) =>
    store.transaction((financial) => {
      const result = operation(financial);
      finance.syncBookings(financial, state);
      return result;
    });
  payments.commit = rides.commit = packages.commit = commit;
  rides.finance = packages.finance = finance;
  rides.payments = packages.payments = payments;
  const workflow = new ServicePaymentWorkflow({
    store,
    payments,
    finance,
    rides,
    packages,
  });
  finance.servicePayments = workflow;
  const budgets = new ErrandBudgets(finance, { getOrders: () => state.orders });
  payments.paymentEligibility = (user, service, payload) => {
    if (["taxi", "package"].includes(service))
      workflow.eligible(user, service, payload?.serviceBookingId);
  };
  payments.quote = async (user, service, payload) => {
    if (["taxi", "package"].includes(service))
      return workflow.quote(user, service, payload);
    const quote = finance.orderQuoteOwned(user, payload);
    return {
      amount: (quote.snapshot.totalKobo + (quote.snapshot.purchaseBudgetKobo || 0)) / 100,
      payload,
      snapshot: quote,
      financialSnapshot: quote.snapshot,
      breakdown: quote.display,
    };
  };
  const checkouts = new WalletCheckouts(payments, {
    refreshQuote: async (_u, row) => row.payload,
    validate: async (user, row) => {
      if (row.payload.serviceBookingId)
        workflow.eligible(user, row.service, row.payload.serviceBookingId);
    },
    findBooking: async (user, row, payment) => {
      if (row.payload.serviceBookingId) {
        const booking = workflow.booking(
          store.read(),
          row.service,
          row.payload.serviceBookingId,
        );
        return booking.paymentId === payment.id ? booking : null;
      }
      return state.orders.find(
        (order) => order.requestId === row.requestId && order.paymentId === payment.id,
      );
    },
    confirm: async (user, row, payment) => {
      if (row.payload.serviceBookingId) return workflow.confirm(user, row, payment);
      return commit(() => {
        const quote = finance.orderQuoteOwned(user, row.payload, payment);
        const order = command(
          state,
          "create",
          { ...row.payload, customerId: user.id },
          { quote },
        );
        payments.bind(payment, order, row.service);
        return order;
      });
    },
  });
  const fund = async (amount = 10000) => {
    const value = await payments.initiate(customer, {
      purpose: "funding",
      requestId: "funding-" + randomBytes(10).toString("hex"),
      amount,
    });
    await payments.simulate(customer, value.id, "successful", "card");
  };
  return {
    store,
    state,
    ledger,
    finance,
    payments,
    workflow,
    budgets,
    checkouts,
    rides,
    packages,
    fund,
  };
}
async function request(f, service) {
  const engine = service === "taxi" ? f.rides : f.packages;
  const quote = await engine.quote(customer, {
    pickup,
    destination,
    package: {
      description: "Documents",
      category: "documents",
      size: "small",
      weightKg: 1,
      recipientName: "QA Recipient",
      recipientPhone: "08011112222",
      acceptedRestrictions: true,
    },
  });
  const row = await engine.create(customer, {
    quoteId: quote.id,
    category: "economy",
    paymentMethod: "wallet",
    requestId: "request-" + randomBytes(12).toString("hex"),
    requiresPayment: true,
  });
  return { engine, row };
}
for (const service of ["taxi", "package"])
  test(`${service} is dispatched unpaid, payment is GPS-gated and verified exactly once`, async (t) => {
    const f = setup(t),
      { engine, row } = await request(f, service);
    assert.equal(row.paymentStatus, "NOT_DUE");
    assert.equal(f.ledger.balance("CUSTOMER_WALLET", customer.id), 0);
    const payload = { requestId: "arrival-" + row.id, serviceBookingId: row.id };
    await assert.rejects(
      () => f.checkouts.open(customer, { service, payload }),
      /not available/,
    );
    await engine.action(partner, { id: row.id, action: "accept" });
    if (service === "taxi") {
      await engine.action(partner, { id: row.id, action: "arrive" });
      const current = f.store.read().rides[0];
      await engine.action(partner, { id: row.id, action: "start", pin: current.pin });
      await assert.rejects(
        () => engine.action(partner, { id: row.id, action: "complete" }),
        /200 metres/,
      );
      Object.assign(f.state.drivers[0].location, {
        ...destination,
        updatedAt: Date.now(),
      });
      await engine.action(partner, { id: row.id, action: "complete" });
    } else {
      Object.assign(f.state.drivers[0].location, {
        ...destination,
        updatedAt: Date.now(),
      });
      await assert.rejects(
        () => engine.action(partner, { id: row.id, action: "arrive-pickup" }),
        /200 metres/,
      );
      Object.assign(f.state.drivers[0].location, { ...pickup, updatedAt: Date.now() });
      await engine.action(partner, { id: row.id, action: "arrive-pickup" });
      await assert.rejects(
        () => engine.action(partner, { id: row.id, action: "collect" }),
        /Waiting for customer payment/,
      );
    }
    const current = f.workflow.booking(f.store.read(), service, row.id);
    assert.equal(current.paymentEligible, true);
    if (service === "taxi") await assert.rejects(() => request(f, "taxi"), /active ride/);
    await assert.rejects(
      () => f.checkouts.open({ ...customer, id: "stranger" }, { service, payload }),
      /not found/,
    );
    const checkout = await f.checkouts.open(customer, { service, payload });
    const sameInvoice = await f.checkouts.open(customer, {
      service,
      payload: { ...payload, requestId: "different-arrival-request-0001" },
    });
    assert.equal(sameInvoice.id, checkout.id);
    await assert.rejects(
      () => f.checkouts.complete(customer, checkout.id),
      /Insufficient/,
    );
    await f.fund();
    const before = f.ledger.balance("CUSTOMER_WALLET", customer.id);
    const [first, second] = await Promise.all([
      f.checkouts.complete(customer, checkout.id),
      f.checkouts.complete(customer, checkout.id),
    ]);
    assert.equal(first.bookingId, second.bookingId);
    assert.equal(
      f.ledger.balance("CUSTOMER_WALLET", customer.id),
      before - checkout.totalKobo,
    );
    assert.equal(
      f.workflow.booking(f.store.read(), service, row.id).paymentSecured,
      true,
    );
    if (service === "taxi") {
      assert.equal(f.store.read().rides[0].status, "TRIP_COMPLETED");
      assert.ok(f.ledger.balance("DRIVER_AVAILABLE", partner.id) > 0);
    } else {
      // A paid package can be reassigned without charging the customer again.
      f.store.transaction((state) => {
        state.packages[0].status = "RIDER_ASSIGNED";
      });
      await engine.action(partner, { id: row.id, action: "arrive-pickup" });
      assert.equal(f.store.read().packages[0].paymentEligible, false);
      await engine.action(partner, { id: row.id, action: "collect" });
      assert.equal(f.ledger.balance("RIDER_AVAILABLE", partner.id), 0);
      await engine.action(partner, { id: row.id, action: "start-transit" });
      Object.assign(f.state.drivers[0].location, {
        ...destination,
        updatedAt: Date.now(),
      });
      await engine.action(partner, { id: row.id, action: "arrive-destination" });
      await engine.action(partner, {
        id: row.id,
        action: "deliver",
        code: f.store.read().packages[0].deliveryCode,
      });
      assert.equal(f.store.read().packages[0].status, "DELIVERED");
      assert.ok(f.ledger.balance("RIDER_AVAILABLE", partner.id) > 0);
    }
  });

test("errand full wallet amount includes shopping reserve, additional consent and one unused-funds return", async (t) => {
  const f = setup(t),
    payload = {
      type: "errand",
      pickup: "Pickup",
      destination: "Destination",
      pickupCoordinates: pickup,
      destinationCoordinates: destination,
      description: "Buy groceries",
      instructions: "Call on arrival",
      budget: 5000,
      requestId: "errand-reservation-test-0001",
    };
  const quote = await f.finance.orderQuote(customer, "errand", payload);
  payload.quoteId = quote.quoteId;
  payload.expectedTotal = quote.total;
  const checkout = await f.checkouts.open(customer, { service: "errand", payload });
  assert.equal(f.state.orders.length, 0);
  assert.equal(checkout.totalKobo, quote.financeSnapshot.totalKobo + 500000);
  await assert.rejects(() => f.checkouts.complete(customer, checkout.id), /Insufficient/);
  assert.equal(f.state.orders.length, 0);
  await f.fund(10000);
  const done = await f.checkouts.complete(customer, checkout.id);
  const order = f.state.orders[0],
    id = order.paymentId;
  order.driverId = partner.driverId;
  order.status = "accepted";
  assert.equal(f.ledger.balance("ERRAND_BUDGET", id), 500000);
  assert.equal(f.ledger.balance("RIDER_AVAILABLE", partner.id), 0);
  const request = f.budgets.riderWrite(partner, {
    id,
    requestId: "additional-shopping-0001",
    action: "additional",
    amountKobo: 100000,
    reason: "Price changed at the store",
  });
  const before = f.ledger.balance("CUSTOMER_WALLET", customer.id);
  assert.equal(f.ledger.balance("CUSTOMER_WALLET", customer.id), before);
  assert.throws(
    () => f.budgets.approveAdditional(partner, { requestId: request.id, approve: true }),
    /Only the customer/,
  );
  f.budgets.approveAdditional(customer, { requestId: request.id, approve: true });
  f.budgets.approveAdditional(customer, { requestId: request.id, approve: true });
  assert.equal(f.ledger.balance("CUSTOMER_WALLET", customer.id), before - 100000);
  f.budgets.admin("admin", {
    id,
    action: "disburse",
    amountKobo: 400000,
    reference: "shopping-disbursement-0001",
    evidenceReference: "verified-business-bank-reference",
    reason: "Verified approved shopping funds disbursement",
  });
  assert.throws(() => f.budgets.release(id, "Finish"), /outstanding disbursements/);
  // Receipt contents and immutable expense evidence are scoped to this budget.
  f.finance.save("budgetReceipts", {
    id: "receipt-test",
    budgetId: id,
    ownerId: partner.id,
  });
  const expense = f.budgets.riderWrite(partner, {
    id,
    requestId: "purchase-expense-0001",
    action: "expense",
    amountKobo: 400000,
    reason: "Purchased agreed groceries",
    receiptId: "receipt-test",
  });
  f.budgets.admin("admin", {
    id,
    action: "approve-expense",
    expenseId: expense.id,
    amountKobo: 400000,
    reference: "shopping-expense-review-0001",
    evidenceReference: "verified-purchase-receipt-reference",
    reason: "Reviewed agreed groceries purchase receipt",
  });
  const available = f.ledger.balance("CUSTOMER_WALLET", customer.id);
  f.budgets.release(id, "Errand completed");
  f.budgets.release(id, "Errand completed");
  assert.equal(f.ledger.balance("CUSTOMER_WALLET", customer.id), available + 200000);
  assert.equal(f.ledger.balance("ERRAND_BUDGET", id), 0);
  assert.equal(f.ledger.balance("ERRAND_ADVANCE", id), 0);
  assert.equal(f.ledger.balance("PLATFORM_REVENUE"), 0);
  assert.equal(done.bookingId, order.id);
  assert.throws(() => f.budgets.view({ ...customer, id: "stranger" }, id), /not found/);
});

for (const spent of [0, 40000])
  test(`cancelled errand returns unused funds once and preserves ${spent} kobo of reviewed purchases`, async (t) => {
    const f = setup(t);
    const payload = {
      type: "errand",
      pickup: "Pickup",
      destination: "Destination",
      pickupCoordinates: pickup,
      destinationCoordinates: destination,
      description: "Buy groceries",
      budget: 1000,
      requestId: "cancel-budget-test-0001",
    };
    const quote = await f.finance.orderQuote(customer, "errand", payload);
    payload.quoteId = quote.quoteId;
    await f.fund(10000);
    const checkout = await f.checkouts.open(customer, { service: "errand", payload });
    await f.checkouts.complete(customer, checkout.id);
    const order = f.state.orders[0];
    order.driverId = partner.driverId;
    order.status = "accepted";
    if (spent) {
      const data =
        "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j6L8AAAAASUVORK5CYII=";
      const receipt = f.budgets.receipt(partner, { id: order.paymentId, data });
      assert.equal(
        f.budgets.receipt(partner, { id: order.paymentId, data }).id,
        receipt.id,
      );
      const expense = f.budgets.riderWrite(partner, {
        id: order.paymentId,
        action: "expense",
        amountKobo: spent,
        requestId: "cancel-expense-0001",
        reason: "Purchased agreed groceries",
        receiptId: receipt.id,
      });
      assert.equal(
        f.budgets.riderWrite(partner, {
          id: order.paymentId,
          action: "expense",
          amountKobo: spent,
          requestId: "cancel-expense-retry-0001",
          reason: "Purchased agreed groceries",
          receiptId: receipt.id,
        }).id,
        expense.id,
      );
      f.budgets.admin("admin", {
        id: order.paymentId,
        action: "disburse",
        amountKobo: spent,
        reference: "cancel-disbursement-0001",
        evidenceReference: "verified-bank-reference",
        reason: "Verified shopping disbursement before cancellation",
      });
      f.budgets.admin("admin", {
        id: order.paymentId,
        action: "approve-expense",
        expenseId: expense.id,
        amountKobo: spent,
        reference: "cancel-expense-approval-0001",
        evidenceReference: "verified-purchase-receipt",
        reason: "Independently reviewed purchase before cancellation",
      });
    }
    order.status = "cancelled";
    f.store.transaction((financial) => f.finance.syncBookings(financial, f.state));
    f.store.transaction((financial) => f.finance.syncBookings(financial, f.state));
    assert.equal(f.ledger.balance("CUSTOMER_WALLET", customer.id), 1000000 - spent);
    assert.equal(f.ledger.balance("ERRAND_BUDGET", order.paymentId), 0);
    assert.equal(f.ledger.balance("PLATFORM_REVENUE"), 0);
    assert.equal(
      f.payments.get(order.paymentId).status,
      spent ? "PARTIALLY_REFUNDED" : "REFUNDED",
    );
  });

for(const service of ["taxi","package"]) test(`unpaid ${service} cancellation leaves wallet and revenue untouched`,async t=>{
  const f=setup(t),{engine,row}=await request(f,service);
  const result=await engine.action(customer,{id:row.id,action:"cancel",reason:"Cancelled before service"});
  assert.equal(result.status,"CANCELLED");assert.equal(f.ledger.balance("CUSTOMER_WALLET",customer.id),0);assert.equal(f.ledger.balance("PLATFORM_REVENUE"),0);
});

test("arrival exceptions require admin evidence and fare write-off cannot fabricate a paid trip", async (t) => {
  const f = setup(t),
    { row } = await request(f, "taxi");
  f.store.transaction((state) => {
    state.rides[0].status = "TRIP_STARTED";
  });
  await assert.rejects(
    () =>
      f.workflow.exception(customer, {
        service: "taxi",
        id: row.id,
        reason: "GPS accuracy issue",
      }),
    /Authorized/,
  );
  await f.workflow.exception(
    { id: "admin", role: "admin" },
    {
      service: "taxi",
      id: row.id,
      reason: "Independently reviewed destination GPS failure",
    },
  );
  assert.equal(f.store.read().rides[0].paymentArrivalVerified.source, "ADMIN_REVIEW");
  const amountKobo = Math.round(f.store.read().rides[0].finalFare * 100);
  await f.workflow.writeOff(
    { id: "admin", role: "admin" },
    {
      id: row.id,
      amountKobo,
      confirmWriteOff: true,
      reason: "Reviewed customer dispute and uncollectible fare",
    },
  );
  assert.equal(f.store.read().rides[0].paymentStatus, "WRITTEN_OFF");
  assert.equal(f.ledger.balance("PLATFORM_REVENUE"), 0);
  assert.equal(f.ledger.balance("DRIVER_AVAILABLE", partner.id), 0);
});
test("receipts are found by fingerprint without listing files, capped per errand, and admins need the admin portal", async (t) => {
  const f = setup(t);
  const payload = {
    type: "errand",
    pickup: "Pickup",
    destination: "Destination",
    pickupCoordinates: pickup,
    destinationCoordinates: destination,
    description: "Buy groceries",
    budget: 1000,
    requestId: "receipt-cap-test-0001",
  };
  const quote = await f.finance.orderQuote(customer, "errand", payload);
  payload.quoteId = quote.quoteId;
  await f.fund(10000);
  const checkout = await f.checkouts.open(customer, { service: "errand", payload });
  await f.checkouts.complete(customer, checkout.id);
  const order = f.state.orders[0];
  order.driverId = partner.driverId;
  order.status = "accepted";
  // Receipt lookups must never load every stored receipt file.
  const originalList = f.finance.list.bind(f.finance);
  f.finance.list = (collection, ...rest) => {
    assert.notEqual(collection, "budgetReceipts", "receipt files must not be listed");
    return originalList(collection, ...rest);
  };
  const png = (n) => {
    const bytes = Buffer.concat([
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      Buffer.from(String(n)),
    ]);
    return "data:image/png;base64," + bytes.toString("base64");
  };
  const first = f.budgets.receipt(partner, { id: order.paymentId, data: png(0) });
  assert.equal(f.budgets.receipt(partner, { id: order.paymentId, data: png(0) }).id, first.id);
  for (let n = 1; n < ErrandBudgets.maxReceipts; n++)
    f.budgets.receipt(partner, { id: order.paymentId, data: png(n) });
  assert.throws(
    () => f.budgets.receipt(partner, { id: order.paymentId, data: png(999) }),
    /up to 20 receipts/,
  );
  // Re-sending an already stored receipt still works at the cap.
  assert.equal(f.budgets.receipt(partner, { id: order.paymentId, data: png(0) }).id, first.id);
  assert.equal(f.finance.get("budgets", order.paymentId).receiptCount, ErrandBudgets.maxReceipts);
  f.finance.list = originalList;
  // An admin account on the customer API gets no special access.
  const admin = { id: "admin-api-user", role: "admin" };
  assert.throws(() => f.budgets.view(admin, order.paymentId), /not found/);
  assert.throws(() => f.budgets.readReceipt(admin, first.id), /not found/);
  assert.equal(
    f.budgets.readReceipt({ ...admin, adminPortal: true }, first.id).data,
    png(0),
  );
  assert.equal(f.budgets.view(customer, order.paymentId).id, order.paymentId);
});
