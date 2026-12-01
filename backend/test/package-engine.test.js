import test from "node:test";
import assert from "node:assert/strict";
import { RideStore } from "../src/ride-store.js";
import { RideEngine } from "../src/ride-engine.js";
import { PackageEngine } from "../src/package-engine.js";
import { walletBalance } from "../src/finance.js";
import { initialState } from "../src/domain.js";
import { packageClosed } from "../src/package-rules.js";

const customer = { id: "package-customer", role: "customer" };
const rider = { id: "package-rider", driverId: "d1", role: "partner" };
const admin = { id: "package-admin", role: "admin" };
const pickup = { latitude: 6.4474, longitude: 3.4723, label: "Fixture pickup" };
const destination = { latitude: 6.46, longitude: 3.48, label: "Fixture destination" };
const details = {
  description: "Sealed documents",
  category: "documents",
  size: "small",
  weightKg: 1,
  recipientName: "Fixture recipient",
  recipientPhone: "08011112222",
  acceptedRestrictions: true,
};
const route = async (start, end) => ({
  distanceMetres: 4200,
  durationSeconds: 600,
  calculatedAt: Date.now(),
  geometry: {
    type: "LineString",
    coordinates: [
      [start.longitude, start.latitude],
      [end.longitude, end.latitude],
    ],
  },
});

function setup(t) {
  const store = new RideStore(":memory:");
  t.after(() => store.close());
  const state = initialState();
  state.orders = [];
  state.drivers = [state.drivers[0]];
  Object.assign(state.drivers[0], {
    role: "both",
    online: true,
    approved: true,
    suspended: false,
    location: { ...pickup, accuracy: 10, updatedAt: Date.now(), demo: false },
  });
  return {
    store,
    state,
    engine: new PackageEngine(store, () => state, route),
    taxi: new RideEngine(store, () => state, route),
  };
}
async function book(
  engine,
  paymentMethod = "cash",
  requestId = "fixture-one",
  changes = {},
) {
  const quote = await engine.quote(customer, {
    pickup,
    destination,
    package: { ...details, ...changes },
  });
  const delivery = await engine.create(customer, {
    quoteId: quote.id,
    paymentMethod,
    cashPayer: "recipient",
    requestId,
  });
  return { quote, delivery };
}
async function collect(engine, id) {
  for (const action of [
    "accept",
    "approach",
    "arrive-pickup",
    "collect",
    "start-transit",
  ])
    await engine.action(rider, { id, action });
}
async function arrive(engine, state, id) {
  await collect(engine, id);
  state.drivers[0].location = {
    ...destination,
    accuracy: 10,
    updatedAt: Date.now(),
    demo: false,
  };
  await engine.action(rider, { id, action: "arrive-destination" });
}

test("package quotes use configured road pricing, restrictions and expiring policies", async (t) => {
  const { engine } = setup(t);
  const quote = await engine.quote(customer, {
    pickup,
    destination,
    package: { ...details, size: "medium", weightKg: 4 },
  });
  assert.equal(quote.total, 2116);
  assert.equal(quote.route.distanceMetres, 4200);
  await assert.rejects(
    engine.quote(customer, {
      pickup,
      destination,
      package: { ...details, description: "A firearm" },
    }),
    /restricted/,
  );
  await assert.rejects(
    engine.quote(customer, {
      pickup,
      destination,
      package: { ...details, weightKg: 100 },
    }),
    /weight/,
  );
  engine.configure(admin, { base: 900 });
  await assert.rejects(
    engine.create(customer, {
      quoteId: quote.id,
      paymentMethod: "cash",
      cashPayer: "recipient",
      requestId: "old-rate",
    }),
    /changed/,
  );
  const current = await engine.quote(customer, { pickup, destination, package: details });
  engine.quotes.get(current.id).expiresAt = 0;
  await assert.rejects(
    engine.create(customer, {
      quoteId: current.id,
      paymentMethod: "cash",
      cashPayer: "recipient",
      requestId: "expired",
    }),
    /expired/,
  );
});

test("package wallet shares taxi funds, captures once, and releases cancellation holds", async (t) => {
  const { store, engine, taxi } = setup(t);
  taxi.credit(admin, {
    customerId: customer.id,
    amount: 2000,
    reference: "fixture-transfer",
  });
  const { delivery, quote } = await book(engine, "wallet");
  assert.equal(walletBalance(store.read(), customer.id), 2000 - quote.total);
  await assert.rejects(book(engine, "wallet", "overspend"), /Insufficient/);
  await engine.action(customer, { id: delivery.id, action: "cancel" });
  assert.equal(walletBalance(store.read(), customer.id), 2000);
  const next = await book(engine, "wallet", "complete");
  const state = engine.deliveryState();
  await arrive(engine, state, next.delivery.id);
  const code = engine
    .view(customer)
    .deliveries.find((item) => item.id === next.delivery.id).deliveryCode;
  await engine.action(rider, { id: next.delivery.id, action: "deliver", code });
  await engine.action(rider, { id: next.delivery.id, action: "deliver", code });
  assert.equal(walletBalance(store.read(), customer.id), 2000 - next.quote.total);
  assert.equal(
    store.read().ledger.filter((entry) => entry.kind === "wallet_capture").length,
    1,
  );
});

test("recipient confirmation, GPS, actor scope and cash collection are separately enforced", async (t) => {
  const { engine, state, store } = setup(t);
  const { delivery } = await book(engine);
  assert.equal(delivery.riderId, null);
  assert.equal(engine.view(rider).deliveries[0].deliveryCode, undefined);
  await assert.rejects(
    engine.action(customer, { id: delivery.id, action: "accept" }),
    /no longer available/,
  );
  await assert.rejects(
    engine.action(rider, { id: delivery.id, action: "deliver", code: "123456" }),
    /destination/,
  );
  await arrive(engine, state, delivery.id);
  await assert.rejects(
    engine.action(rider, { id: delivery.id, action: "submit-proof", reason: "No image" }),
    /photo is required/,
  );
  await assert.rejects(
    engine.action(rider, { id: delivery.id, action: "deliver", code: "１２３４５６" }),
    /incorrect/,
  );
  assert.equal(store.read().packages[0].codeAttempts, 1);
  const code = engine.view(customer).deliveries[0].deliveryCode;
  await engine.action(rider, { id: delivery.id, action: "deliver", code });
  assert.equal(store.read().packages[0].paymentStatus, "CASH_DUE");
  assert.equal(
    store.read().ledger.some((entry) => entry.kind === "cash_collected"),
    false,
  );
  await engine.action(rider, { id: delivery.id, action: "cash-collected" });
  await engine.action(rider, { id: delivery.id, action: "cash-collected" });
  await engine.action(admin, {
    id: delivery.id,
    action: "reconcile-cash",
    reason: "Fixture settlement",
  });
  assert.equal(
    store.read().ledger.filter((entry) => entry.kind === "cash_collected").length,
    1,
  );
  assert.equal(walletBalance(store.read(), customer.id), 0);
  assert.equal(
    store.read().ledger.filter((entry) => entry.kind === "commission_settled").length,
    1,
  );
});

test("failed collected packages reserve the rider through return and release wallet funds", async (t) => {
  const { engine, taxi, store } = setup(t);
  taxi.credit(admin, {
    customerId: customer.id,
    amount: 3000,
    reference: "fixture-funding",
  });
  const { delivery } = await book(engine, "wallet");
  await collect(engine, delivery.id);
  await engine.action(rider, {
    id: delivery.id,
    action: "fail",
    reason: "Recipient unreachable",
  });
  assert.equal(walletBalance(store.read(), customer.id), 3000);
  assert.equal(packageClosed(store.read().packages[0]), false);
  assert.equal(engine.eligible(store.read(), pickup, details).length, 0);
  await engine.action(rider, { id: delivery.id, action: "start-return" });
  await assert.rejects(
    engine.action(rider, { id: delivery.id, action: "confirm-return" }),
    /sender/,
  );
  await engine.action(customer, { id: delivery.id, action: "confirm-return" });
  assert.equal(packageClosed(store.read().packages[0]), true);
  assert.equal(engine.eligible(store.read(), pickup, details).length, 1);
});

test("cash toggle, duplicate requests and shared rider assignment prevent conflicting jobs", async (t) => {
  const { engine, taxi, store } = setup(t);
  engine.configure(admin, { cashEnabled: false });
  await assert.rejects(book(engine), /disabled/);
  engine.configure(admin, { cashEnabled: true });
  const { delivery } = await book(engine);
  const repeated = await engine.create(customer, { requestId: "fixture-one" });
  assert.equal(delivery.id, repeated.id);
  const next = await book(engine, "cash", "second");
  assert.equal(
    store.read().packages.find((item) => item.id === next.delivery.id).riderId,
    null,
  );
  const rideQuote = await taxi.quote(customer, { pickup, destination });
  const trip = await taxi.create(customer, {
    quoteId: rideQuote.id,
    category: "economy",
    paymentMethod: "cash",
    requestId: "taxi-overlap",
  });
  assert.equal(store.read().rides.find((item) => item.id === trip.id).driverId, null);
  assert.throws(
    () =>
      store.transaction((state) => {
        state.rides[0].driverId = "d1";
      }),
    /package/,
  );
});

test("company preference, capacity, stale GPS and delivery zones filter matching", async (t) => {
  const { engine, state, store } = setup(t);
  state.drivers.push({
    ...structuredClone(state.drivers[0]),
    id: "company",
    deliveryProfile: { fleetType: "company", sizes: ["small"], maxWeightKg: 2 },
  });
  engine.configure(admin, { prioritizeCompany: true });
  const ranked = await engine.ranked(store.read(), pickup, details);
  assert.equal(ranked[0].rider.id, "company");
  assert.equal(
    engine
      .eligible(store.read(), pickup, { ...details, weightKg: 3 })
      .some((item) => item.id === "company"),
    false,
  );
  state.drivers[0].location.updatedAt = Date.now() - 130000;
  assert.equal(engine.discovery({ pickup }).length, 1);
  engine.configure(admin, {
    zones: [
      {
        id: "pickup",
        name: "Pickup zone",
        ...pickup,
        radiusMetres: 500,
        adjustment: 100,
      },
    ],
  });
  await assert.rejects(
    engine.quote(customer, { pickup, destination, package: details }),
    /outside/,
  );
});

test("photo proof requires the assigned delivery, recipient acknowledgement and admin approval", async (t) => {
  const { engine, store, state } = setup(t);
  const { delivery } = await book(engine);
  await arrive(engine, state, delivery.id);
  store.database
    .prepare("INSERT INTO package_photos VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(
      "proof-fixture",
      rider.id,
      delivery.id,
      "proof",
      "image/jpeg",
      Buffer.from("fixture image bytes"),
      new Date().toISOString(),
    );
  await assert.rejects(
    engine.action(customer, {
      id: delivery.id,
      action: "submit-proof",
      photoId: "proof-fixture",
      reason: "Recipient acknowledged",
    }),
    /assigned delivery|destination/,
  );
  await assert.rejects(
    engine.action(rider, {
      id: delivery.id,
      action: "submit-proof",
      photoId: "other-photo",
      reason: "Recipient acknowledged",
    }),
    /unavailable/,
  );
  await engine.action(rider, {
    id: delivery.id,
    action: "submit-proof",
    photoId: "proof-fixture",
    reason: "Recipient acknowledged receipt; code unavailable",
  });
  assert.equal(store.read().packages[0].status, "ARRIVED_AT_DESTINATION");
  await assert.rejects(
    engine.action(rider, {
      id: delivery.id,
      action: "approve-proof",
      reason: "Self approval",
    }),
    /Admin/,
  );
  await engine.action(admin, {
    id: delivery.id,
    action: "approve-proof",
    reason: "Checked recipient acknowledgement and photo",
  });
  assert.equal(store.read().packages[0].status, "DELIVERED");
  assert.equal(store.read().packages[0].proof.method, "admin_approved_photo");
});

test("declined and expired package offers move to another eligible rider", async (t) => {
  const { engine, state, store } = setup(t);
  state.drivers.push({ ...structuredClone(state.drivers[0]), id: "d2" });
  const { delivery } = await book(engine);
  await engine.action(rider, { id: delivery.id, action: "decline" });
  await engine.reconcile();
  assert.equal(store.read().packages[0].riderId, "d2");
  await assert.rejects(
    engine.action(rider, { id: delivery.id, action: "accept" }),
    /access/,
  );
  store.transaction((current) => {
    current.packages[0].offerExpiresAt = 0;
  });
  await engine.reconcile();
  assert.equal(store.read().packages[0].riderId, null);
});

test("legacy package migration is repeatable and invents no payments or GPS", (t) => {
  const { engine, store } = setup(t);
  const orders = [
    {
      id: "old",
      type: "package",
      status: "completed",
      total: 1500,
      pickup: "Old pickup",
      destination: "Old destination",
      createdAt: new Date().toISOString(),
    },
  ];
  engine.migrateLegacy(orders);
  engine.migrateLegacy(orders);
  assert.equal(store.read().packages.length, 1);
  assert.equal(store.read().ledger.length, 0);
  assert.equal(store.read().packages[0].route, null);
  assert.equal(store.read().packages[0].paymentStatus, "UNRECORDED");
});

test("package minimum fees, disabled areas and restricted pickup/drop-off areas are backend rules", async (t) => {
  const { engine } = setup(t);
  engine.configure(admin, { minimumFee: 5000 });
  const quote = await engine.quote(customer, { pickup, destination, package: details });
  assert.equal(quote.total, 5000);
  assert(quote.breakdown.minimumAdjustment > 0);
  engine.configure(admin, {
    zones: [
      { id: "city", name: "City", ...pickup, radiusMetres: 10000 },
      {
        id: "restricted",
        name: "Restricted",
        ...destination,
        radiusMetres: 500,
        restricted: true,
      },
    ],
  });
  await assert.rejects(
    engine.quote(customer, { pickup, destination, package: details }),
    /outside/,
  );
  engine.configure(admin, {
    zones: [{ id: "city", name: "City", ...pickup, radiusMetres: 10000, enabled: false }],
  });
  await assert.rejects(
    engine.quote(customer, { pickup, destination, package: details }),
    /outside/,
  );
});
