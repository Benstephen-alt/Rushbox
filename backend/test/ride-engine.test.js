import test from "node:test";
import assert from "node:assert/strict";
import { RideStore } from "../src/ride-store.js";
import { RideEngine, walletBalance, canCommunicate } from "../src/ride-engine.js";
import { initialState } from "../src/domain.js";
import { DriverGeoIndex } from "../src/ride-providers.js";

const customer = { id: "customer-1", role: "customer", name: "Test customer" };
const driver = { id: "partner-1", role: "partner", driverId: "d1", name: "Test driver" };
const admin = { id: "admin-1", role: "admin" };
const pickup = { latitude: 6.4474, longitude: 3.4723, label: "Test pickup" };
const destination = { latitude: 6.46, longitude: 3.48, label: "Test destination" };
const routed = async (start, end) => ({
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
  const delivery = initialState();
  delivery.drivers[0].location = {
    ...pickup,
    accuracy: 10,
    updatedAt: Date.now(),
    demo: false,
  };
  return { store, delivery, engine: new RideEngine(store, () => delivery, routed) };
}

async function book(engine, paymentMethod = "cash", requestId = "one") {
  const quote = await engine.quote(customer, { pickup, destination });
  const ride = await engine.create(customer, {
    quoteId: quote.id,
    category: "economy",
    paymentMethod,
    requestId,
  });
  return { quote, ride };
}

async function complete(engine, ride) {
  await engine.action(driver, { id: ride.id, action: "accept" });
  await engine.action(driver, { id: ride.id, action: "approach" });
  await engine.action(driver, { id: ride.id, action: "arrive" });
  await engine.action(driver, {
    id: ride.id,
    action: "start",
    pin: engine.view(customer).rides[0].pin,
  });
  await engine.action(driver, { id: ride.id, action: "complete" });
}

test("route pricing, approximate discovery, direct booking and accepted driver privacy", async (t) => {
  const { engine } = setup(t);
  const { quote, ride } = await book(engine);
  assert.equal(quote.categories[0].total, 2528);
  assert.equal(quote.nearby[0].name, undefined);
  assert.notEqual(quote.nearby[0].id, "d1");
  assert.equal(ride.driverId, null);
  assert.equal(ride.driver, undefined);
  assert.equal(engine.view(driver).rides[0].pin, undefined);
  assert.equal(engine.view({ id: "stranger", role: "customer" }).rides.length, 0);
  await engine.action(driver, { id: ride.id, action: "accept" });
  assert.equal(engine.view(customer).rides[0].driver.id, "d1");
  assert.equal(engine.view(customer).rides[0].driver.location.latitude, pickup.latitude);
  await engine.action(customer, { id: ride.id, action: "cancel" });
  assert.equal(engine.view(customer).rides[0].driver, undefined);
});

test("wallet reserves, captures once and cannot overspend or mutate the ledger", async (t) => {
  const { engine, store } = setup(t);
  await assert.rejects(book(engine, "wallet"), /Insufficient/);
  engine.credit(admin, {
    customerId: customer.id,
    amount: 10000,
    reference: "verified-transfer",
  });
  engine.credit(admin, {
    customerId: customer.id,
    amount: 10000,
    reference: "verified-transfer",
  });
  assert.throws(
    () =>
      engine.credit(admin, {
        customerId: customer.id,
        amount: 10001,
        reference: "verified-transfer",
      }),
    /already used/,
  );
  const { ride } = await book(engine, "wallet");
  assert.equal(walletBalance(store.read(), customer.id), 7472);
  await complete(engine, ride);
  await engine.action(driver, { id: ride.id, action: "complete" });
  assert.equal(walletBalance(store.read(), customer.id), 7472);
  assert.equal(
    store.read().ledger.filter((entry) => entry.kind === "wallet_capture").length,
    1,
  );
  assert.throws(
    () => store.database.prepare("UPDATE ride_ledger SET document = '{}' ").run(),
    /immutable/,
  );
  assert.equal(engine.view(customer).rides[0].paymentStatus, "PAID");
});

test("cancellation releases wallet hold exactly once", async (t) => {
  const { engine, store } = setup(t);
  engine.credit(admin, { customerId: customer.id, amount: 10000, reference: "fund" });
  const { ride } = await book(engine, "wallet");
  await engine.action(customer, { id: ride.id, action: "cancel" });
  await assert.rejects(engine.action(customer, { id: ride.id, action: "cancel" }));
  assert.equal(walletBalance(store.read(), customer.id), 10000);
  assert.equal(
    store.read().ledger.filter((entry) => entry.kind === "wallet_release").length,
    1,
  );
});

test("completed cash ride remains due until explicit collection and admin settlement", async (t) => {
  const { engine, store } = setup(t);
  const { ride } = await book(engine);
  await complete(engine, ride);
  assert.equal(engine.view(customer).rides[0].paymentStatus, "CASH_DUE");
  assert.equal(
    store.read().ledger.filter((entry) => entry.kind === "commission_receivable").length,
    0,
  );
  await assert.rejects(
    engine.action(customer, { id: ride.id, action: "cash-collected" }),
  );
  await engine.action(driver, { id: ride.id, action: "cash-collected" });
  await engine.action(driver, { id: ride.id, action: "cash-collected" });
  assert.equal(
    store.read().ledger.filter((entry) => entry.kind === "cash_collected").length,
    1,
  );
  assert.equal(walletBalance(store.read(), customer.id), 0);
  await engine.action(admin, {
    id: ride.id,
    action: "reconcile-cash",
    reason: "Bank transfer ref 001",
  });
  assert.equal(
    store.read().ledger.filter((entry) => entry.kind === "commission_settled").length,
    1,
  );
});

test("arrival proximity, trip PIN, actor permissions and chat membership are enforced", async (t) => {
  const { engine, delivery } = setup(t);
  const { ride } = await book(engine);
  assert.throws(() =>
    engine.message(customer, { rideId: ride.id, body: "Hi", requestId: "msg" }),
  );
  await engine.action(driver, { id: ride.id, action: "accept" });
  assert(canCommunicate(engine.store.read().rides[0], customer));
  engine.message(customer, {
    rideId: ride.id,
    body: "Meet at the gate",
    requestId: "message-one",
  });
  assert.equal(engine.view(driver).messages[0].body, "Meet at the gate");
  assert.throws(() =>
    engine.message(
      { id: "other", role: "customer" },
      { rideId: ride.id, body: "No", requestId: "other" },
    ),
  );
  delivery.drivers[0].location.latitude = 7;
  await assert.rejects(
    engine.action(driver, { id: ride.id, action: "arrive" }),
    /200 metres/,
  );
  delivery.drivers[0].location.latitude = pickup.latitude;
  await engine.action(driver, { id: ride.id, action: "arrive" });
  await assert.rejects(
    engine.action(driver, { id: ride.id, action: "start", pin: "bad" }),
  );
  await assert.rejects(
    engine.action(admin, { id: ride.id, action: "start", pin: ride.pin }),
  );
});

test("idempotency and concurrent requests cannot double-book a driver or customer", async (t) => {
  const { engine, store } = setup(t);
  const quote = await engine.quote(customer, { pickup, destination });
  const payload = {
    quoteId: quote.id,
    category: "economy",
    paymentMethod: "cash",
    requestId: "same",
  };
  const responses = await Promise.all([
    engine.create(customer, payload),
    engine.create(customer, payload),
  ]);
  assert.equal(responses[0].id, responses[1].id);
  assert.equal(store.read().rides.length, 1);
  const other = { id: "customer-2", role: "customer" };
  const otherQuote = await engine.quote(other, { pickup, destination });
  await engine.create(other, { ...payload, quoteId: otherQuote.id });
  assert.equal(store.read().rides.filter((ride) => ride.driverId === "d1").length, 1);
  assert.throws(
    () =>
      store.transaction((state) => {
        state.rides[1].driverId = "d1";
      }),
    /unique/i,
  );
});

test("expired offers and declines move to the next eligible driver", async (t) => {
  const { engine, delivery, store } = setup(t);
  delivery.drivers[2] = {
    ...delivery.drivers[0],
    id: "d3",
    location: { ...pickup, updatedAt: Date.now() },
  };
  const { ride } = await book(engine);
  await engine.action(driver, { id: ride.id, action: "decline" });
  await engine.reconcile();
  assert.equal(store.read().rides[0].driverId, "d3");
  await assert.rejects(engine.action(driver, { id: ride.id, action: "accept" }));
});

test("geospatial discovery removes demo, stale, suspended and offline drivers", (t) => {
  const { delivery } = setup(t);
  assert.equal(new DriverGeoIndex(delivery.drivers).near(pickup).length, 1);
  delivery.drivers[0].location.updatedAt -= 130000;
  assert.equal(new DriverGeoIndex(delivery.drivers).near(pickup).length, 0);
  delivery.drivers[0].location.updatedAt = Date.now();
  delivery.drivers[0].suspended = true;
  assert.equal(new DriverGeoIndex(delivery.drivers).near(pickup).length, 0);
});

test("migrations are idempotent and preserve legacy history without inventing payment", (t) => {
  const { engine, store } = setup(t);
  const orders = [
    {
      id: "legacy",
      type: "taxi",
      customerId: customer.id,
      status: "completed",
      pickup: "Old pickup",
      destination: "Old destination",
      total: 2000,
      createdAt: new Date().toISOString(),
      events: [],
    },
  ];
  engine.migrateLegacy(orders);
  engine.migrateLegacy(orders);
  assert.equal(store.read().rides.length, 1);
  assert.equal(store.read().rides[0].status, "TRIP_COMPLETED");
  assert.equal(store.read().rides[0].paymentStatus, "UNRECORDED");
  assert.equal(store.read().ledger.length, 0);
});

test("matching ranks driving ETA instead of straight-line proximity", async (t) => {
  const { engine, delivery, store } = setup(t);
  delivery.drivers[2] = {
    ...delivery.drivers[0],
    id: "d3",
    location: { latitude: 6.46, longitude: 3.48, updatedAt: Date.now() },
  };
  engine.route = async (start, end) => ({
    ...(await routed(start, end)),
    durationSeconds: start.latitude === 6.46 ? 60 : 600,
  });
  await book(engine);
  assert.equal(store.read().rides[0].driverId, "d3");
});

test("expired offers reassign safely and only the current driver can accept", async (t) => {
  const { engine, delivery, store } = setup(t);
  delivery.drivers[2] = {
    ...delivery.drivers[0],
    id: "d3",
    location: { ...pickup, updatedAt: Date.now() },
  };
  const { ride } = await book(engine);
  store.transaction((state) => {
    state.rides[0].offerExpiresAt = Date.now() - 1;
  });
  await assert.rejects(engine.action(driver, { id: ride.id, action: "accept" }));
  await engine.reconcile();
  assert.equal(store.read().rides[0].driverId, "d3");
  await engine.action(admin, { id: ride.id, action: "assign", driverId: "d1" });
  assert.equal(store.read().rides[0].driverId, "d1");
  await assert.rejects(
    engine.action(
      { id: "partner-3", role: "partner", driverId: "d3" },
      { id: ride.id, action: "accept" },
    ),
  );
  await engine.action(driver, { id: ride.id, action: "accept" });
  await assert.rejects(engine.action(driver, { id: ride.id, action: "accept" }));
});

test("service zones and pricing settings require admin and affect server quotes", async (t) => {
  const { engine } = setup(t);
  assert.throws(() => engine.settings(customer, { commission: 0.1 }), /Admin/);
  assert.throws(() => engine.settings(admin, { commission: 0.9 }));
  engine.settings(admin, {
    zones: [{ ...pickup, name: "Pickup district", radiusMetres: 500 }],
  });
  await assert.rejects(engine.quote(customer, { pickup, destination }), /outside/);
  engine.settings(admin, {
    zones: [],
    fares: { economy: { base: 1000, perKm: 500, bookingFee: 100 } },
  });
  assert.equal(
    (await engine.quote(customer, { pickup, destination })).categories[0].total,
    3200,
  );
});

test("routing failures never produce fabricated fares or ride records", async (t) => {
  const { engine, store } = setup(t);
  engine.route = async () => {
    throw new Error("Routing unavailable");
  };
  await assert.rejects(book(engine), /Routing unavailable/);
  assert.equal(store.read().rides.length, 0);
});

test("company trip compensation is separate from fleet cash receipts", async (t) => {
  const { engine, delivery, store } = setup(t);
  delivery.drivers[0].fleetProfile = {
    category: "COMPANY_FLEET",
    commissionRate: 0,
    payoutPolicy: "WEEKLY",
    compensation: { type: "PER_JOB", amount: 500, share: 0 },
  };
  const { ride } = await book(engine);
  await complete(engine, ride);
  await engine.action(driver, { id: ride.id, action: "cash-collected" });
  assert.equal(
    store.read().ledger.find((entry) => entry.kind === "driver_earning").amount,
    500,
  );
  assert.equal(
    store.read().ledger.find((entry) => entry.kind === "company_cash_receivable").amount,
    store.read().rides[0].finalFare,
  );
  await engine.action(admin, {
    id: ride.id,
    action: "reconcile-cash",
    reason: "Fixture fleet remittance",
  });
  assert.equal(
    store.read().ledger.filter((entry) => entry.kind === "company_cash_settled").length,
    1,
  );
});

test("configured per-minute and minimum taxi fares are calculated by the backend and restricted zones reject endpoints", async (t) => {
  const { engine } = setup(t);
  engine.settings(admin, {
    fares: {
      economy: { base: 100, perKm: 100, bookingFee: 50, perMinute: 20, minimumFare: 900 },
    },
    zones: [
      {
        id: "city",
        name: "City",
        ...pickup,
        radiusMetres: 10000,
        adjustment: 100,
        enabled: true,
      },
    ],
  });
  let quote = await engine.quote(customer, { pickup, destination });
  assert.equal(quote.categories.find((category) => category.id === "economy").total, 900);
  engine.settings(admin, {
    fares: {
      economy: { base: 100, perKm: 100, bookingFee: 50, perMinute: 40, minimumFare: 0 },
    },
  });
  quote = await engine.quote(customer, { pickup, destination });
  assert.equal(
    quote.categories.find((category) => category.id === "economy").total,
    1070,
  );
  assert.throws(
    () =>
      engine.settings(admin, {
        fares: { economy: { base: 100, perKm: 100, bookingFee: 50, perMinute: -1 } },
      }),
    /Invalid/,
  );
  engine.settings(admin, {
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
  await assert.rejects(engine.quote(customer, { pickup, destination }), /outside/);
  engine.settings(admin, {
    zones: [{ id: "city", name: "City", ...pickup, radiusMetres: 10000, enabled: false }],
  });
  await assert.rejects(engine.quote(customer, { pickup, destination }), /outside/);
});

test("waiting charges are quoted, capped, reserved and captured once without overspending", async (t) => {
  const { engine, store } = setup(t);
  engine.settings(admin, {
    fares: {
      economy: {
        base: 1000,
        perKm: 0,
        bookingFee: 0,
        waitingPerMinute: 50,
        freeWaitingMinutes: 3,
        maximumWaitingFee: 200,
        cancellationFee: 150,
      },
    },
  });
  engine.credit(admin, {
    customerId: customer.id,
    amount: 5000,
    reference: "waiting-test",
  });
  const quote = await engine.quote(customer, { pickup, destination });
  const category = quote.categories.find((category) => category.id === "economy");
  assert.equal(category.walletReserve, 1200);
  const ride = await engine.create(customer, {
    quoteId: quote.id,
    category: "economy",
    paymentMethod: "wallet",
    requestId: "waiting-one",
  });
  assert.equal(walletBalance(store.read(), customer.id), 3800);
  await engine.action(driver, { id: ride.id, action: "accept" });
  await engine.action(driver, { id: ride.id, action: "arrive" });
  store.transaction((state) => {
    state.rides[0].timestamps.DRIVER_ARRIVED = new Date(
      Date.now() - 10 * 60000,
    ).toISOString();
  });
  engine.settings(admin, {
    fares: {
      economy: {
        base: 1000,
        perKm: 0,
        bookingFee: 0,
        waitingPerMinute: 0,
        maximumWaitingFee: 0,
      },
    },
  });
  await engine.action(driver, {
    id: ride.id,
    action: "start",
    pin: engine.view(customer).rides[0].pin,
  });
  await engine.action(driver, { id: ride.id, action: "complete" });
  const saved = store.read();
  assert.equal(saved.rides[0].waitingFee, 200);
  assert.equal(saved.rides[0].finalFare, 1200);
  assert.equal(walletBalance(saved, customer.id), 3800);
  assert.equal(saved.ledger.filter((entry) => entry.kind === "wallet_capture").length, 1);
  assert.equal(
    saved.ledger.find((entry) => entry.kind === "wallet_release").amount,
    1200,
  );
});

test("cancellation fees apply only after driver acceptance and cash collection remains separate", async (t) => {
  const { engine, store } = setup(t);
  engine.settings(admin, {
    fares: { economy: { base: 1000, perKm: 0, bookingFee: 0, cancellationFee: 150 } },
  });
  engine.credit(admin, {
    customerId: customer.id,
    amount: 5000,
    reference: "cancellation-test",
  });
  let booking = await book(engine, "wallet", "cancel-before-accept");
  await engine.action(customer, { id: booking.ride.id, action: "cancel" });
  assert.equal(walletBalance(store.read(), customer.id), 5000);
  booking = await book(engine, "wallet", "cancel-after-accept");
  await engine.action(driver, { id: booking.ride.id, action: "accept" });
  await engine.action(customer, { id: booking.ride.id, action: "cancel" });
  assert.equal(walletBalance(store.read(), customer.id), 4850);
  assert.equal(
    store.read().ledger.find((entry) => entry.kind === "driver_earning").amount,
    127,
  );
  booking = await book(engine, "cash", "cancel-cash");
  await engine.action(driver, { id: booking.ride.id, action: "accept" });
  await engine.action(customer, { id: booking.ride.id, action: "cancel" });
  assert.equal(
    store.read().rides.find((ride) => ride.id === booking.ride.id).paymentStatus,
    "CASH_DUE",
  );
  await assert.rejects(
    engine.action(admin, {
      id: booking.ride.id,
      action: "reconcile-cash",
      reason: "Uncollected cash fixture",
    }),
    /collected cash/,
  );
  await engine.action(driver, { id: booking.ride.id, action: "cash-collected" });
  const entries = store.read().ledger.filter((entry) => entry.rideId === booking.ride.id);
  assert.equal(entries.find((entry) => entry.kind === "cash_collected").amount, 150);
  assert.equal(
    entries.find((entry) => entry.kind === "driver_earning").amount +
      entries.find((entry) => entry.kind === "commission_receivable").amount,
    150,
  );
});
