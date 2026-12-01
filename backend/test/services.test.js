import test from "node:test";
import assert from "node:assert/strict";
import { initialState, command } from "../src/domain.js";
import { quoteService } from "../src/services.js";
import { stateForUser } from "../src/auth.js";

const route = { pickup: "Lekki", destination: "Ikoyi" };

test("errand retries are scoped, immutable and refuse changed fees before creating an order", () => {
  const state = initialState();
  const payload = {
    ...route,
    type: "errand",
    customerId: "errand-customer",
    description: "Collect groceries",
    budget: 5000,
    instructions: "Call at gate",
    requestId: "errand-retry",
    expectedTotal: 1900,
  };
  assert.throws(
    () => command(state, "create", { ...payload, expectedTotal: 1 }),
    (error) => error.code === "ERRAND_PRICE_CHANGED",
  );
  assert.equal(state.orders.length, 0);
  const order = command(state, "create", payload);
  state.pricing.base += 100;
  assert.equal(command(state, "create", payload).id, order.id);
  assert.throws(
    () => command(state, "create", { ...payload, budget: 6000 }),
    (error) => error.status === 409,
  );
  assert.throws(() => command(state, "create", { ...payload, requestId: "invalid id" }));
  assert.equal(state.orders.length, 1);
  assert.equal(order.total, 1900);
  assert.equal(order.serviceDetails.budget, 5000);
});

test("errand coordinate metadata is validated and retained without changing estimate pricing", () => {
  const state = initialState();
  const payload = {
    ...route,
    type: "errand",
    pickupCoordinates: { latitude: 6.4474, longitude: 3.4723, label: "Ignored metadata" },
    destinationCoordinates: { latitude: 6.448, longitude: 3.473 },
  };
  const quote = quoteService(state, payload);
  assert.deepEqual(quote.pickupCoordinates, { latitude: 6.4474, longitude: 3.4723 });
  assert.equal(quote.distanceKm, 5);
  assert.equal(command(state, "create", payload).pickupCoordinates.latitude, 6.4474);
  assert.throws(() =>
    quoteService(state, {
      ...payload,
      destinationCoordinates: { latitude: 95, longitude: 3 },
    }),
  );
});

test("errand customers see exact rider GPS only during their accepted assignment", () => {
  const state = initialState();
  const order = command(state, "create", {
    ...route,
    type: "errand",
    customerId: "errand-customer",
  });
  const driver = state.drivers.find((row) => row.id === "d1");
  driver.online = true;
  driver.location = { latitude: 6.4474, longitude: 3.4723, updatedAt: Date.now() };
  order.driverId = driver.id;
  order.status = "assigned";
  const view = () => stateForUser(state, { id: "errand-customer", role: "customer" }, {});
  assert.equal(view().drivers[0].location, null);
  order.status = "accepted";
  assert.equal(view().drivers[0].location.latitude, 6.4474);
  assert.equal(
    stateForUser(state, { id: "unrelated", role: "customer" }, {}).drivers.length,
    0,
  );
  order.status = "completed";
  assert.equal(view().drivers[0].location, null);
});

test("service quotes use server pricing and exclude shopping budgets", () => {
  const state = initialState();
  const quote = quoteService(state, {
    ...route,
    type: "errand",
    description: "Collect groceries",
    budget: 25000,
    total: 1,
  });
  assert.equal(quote.total, 1900);
  assert.equal(quote.serviceDetails.budget, 25000);
  assert.equal(state.orders.length, 0);
  assert.throws(() => quoteService(state, { ...route, type: "errand", budget: -1 }));
  assert.throws(() =>
    quoteService(state, { ...route, type: "taxi", vehicleType: "invalid-category" }),
  );
  assert.throws(() => quoteService(state, { ...route, type: "package", pickup: " " }));
});

test("package checkout retains recipient and handling details for operations", () => {
  const state = initialState();
  const order = command(state, "create", {
    ...route,
    type: "package",
    description: "Documents",
    senderName: "Alex",
    receiverName: "Ada",
    receiverPhone: "08000000000",
    packageSize: "small",
    fragile: true,
  });
  assert.equal(order.status, "placed");
  assert.equal(order.serviceDetails.receiverName, "Ada");
  assert.equal(order.serviceDetails.fragile, true);
  assert.equal(order.total, 1900);
});

test("ride checkout remains automatically matched and retry-safe", () => {
  const state = initialState();
  command(state, "driver-location", { id: "d1", latitude: 6.448, longitude: 3.474 });
  const payload = {
    ...route,
    pickupCoordinates: { latitude: 6.4474, longitude: 3.4723 },
    type: "taxi",
    vehicleType: "economy",
    requestId: "ride-retry",
  };
  const order = command(state, "create", payload);
  assert.equal(order.driverId, "d1");
  assert.equal(order.status, "assigned");
  assert.equal(command(state, "create", payload).id, order.id);
  assert.equal(state.orders.length, 1);
});
