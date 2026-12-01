import test from "node:test";
import assert from "node:assert/strict";
import { initialState, command } from "../src/domain.js";
import { nearbyDrivers, demoPickup, rideOptions, reconcileRides } from "../src/rides.js";
import { authorizeAction, stateForUser } from "../src/auth.js";

function liveState() {
  const state = initialState();
  for (const driver of state.drivers) if (driver.location) driver.location.demo = false;
  return state;
}

const ride = {
  pickupCoordinates: { latitude: 6.4474, longitude: 3.4723 },
  type: "taxi",
  pickup: "Admiralty Way",
  destination: "Victoria Island",
  customerId: "customer-1",
  vehicleType: "economy",
};

test("ride options use configured fares and vehicle category eligibility", () => {
  const state = liveState();
  const options = rideOptions(state, ride);
  assert.deepEqual(
    options.categories.map((category) => category.total),
    [2800, 3800, 5000],
  );
  assert.deepEqual(
    options.categories.map((category) => category.nearbyCount),
    [1, 0, 0],
  );
  assert.equal(options.demoLocation, false);
  assert.throws(() =>
    rideOptions(state, { ...ride, pickupCoordinates: { latitude: 500, longitude: 3 } }),
  );
});

test("matching excludes stale, offline, unapproved, distant and busy drivers", () => {
  for (const change of [
    (driver) => (driver.location.updatedAt = Date.now() - 130000),
    (driver) => (driver.online = false),
    (driver) => (driver.approved = false),
    (driver) => (driver.location.latitude = 10),
  ]) {
    const state = liveState();
    change(state.drivers[0]);
    assert.equal(nearbyDrivers(state, "economy", demoPickup).length, 0);
  }
  const state = liveState();
  command(state, "create", ride);
  assert.equal(nearbyDrivers(state, "economy", demoPickup).length, 0);
});

test("request reserves a driver, sends scoped notifications and prevents manual dispatch", () => {
  const state = liveState();
  const order = command(state, "create", { ...ride, requestId: "one-ride" });
  assert.equal(order.status, "assigned");
  assert.equal(
    state.notifications.filter((notification) => notification.driverId === "d1").length,
    1,
  );
  assert.equal(command(state, "create", { ...ride, requestId: "one-ride" }).id, order.id);
  assert.throws(() => command(state, "create", { ...ride, requestId: "another-ride" }));
  assert.throws(() => command(state, "assign", { id: order.id, driverId: "d1" }));
  assert.equal(
    authorizeAction({ role: "admin" }, "advance", { id: order.id }, state),
    false,
  );
  const driverState = stateForUser(state, { role: "partner", driverId: "d1" }, {});
  assert.equal(driverState.orders[0].pin, undefined);
  assert.equal(driverState.notifications[0].title, "New ride request");
});

test("declined and expired offers move to another eligible driver", () => {
  for (const expire of [false, true]) {
    const state = liveState();
    state.drivers[2].approved = true;
    state.drivers[2].online = true;
    const order = command(state, "create", ride);
    assert.equal(order.driverId, "d1");
    if (expire) reconcileRides(state, order.offerExpiresAt + 1);
    else command(state, "reject", { id: order.id });
    assert.equal(order.driverId, "d3");
    assert.equal(order.status, "assigned");
    assert(order.declinedDriverIds.includes("d1"));
  }
});

test("driver acceptance notifies customer and cancellation releases the driver", () => {
  const state = liveState();
  const order = command(state, "create", ride);
  command(state, "advance", { id: order.id });
  assert.equal(order.status, "accepted");
  assert(
    state.notifications.some(
      (notification) =>
        notification.customerId === "customer-1" &&
        notification.title === "Your driver accepted",
    ),
  );
  assert.equal(
    authorizeAction(
      { role: "customer", id: "other-user" },
      "cancel-ride",
      { id: order.id },
      state,
    ),
    false,
  );
  command(state, "cancel-ride", { id: order.id });
  assert.equal(order.status, "cancelled");
  assert.equal(nearbyDrivers(state, "economy", demoPickup).length, 1);
});

test("sample GPS is excluded and inaccurate locations are rejected", () => {
  const state = initialState();
  assert.equal(nearbyDrivers(state, "economy", demoPickup).length, 0);
  assert.throws(() => rideOptions(state, { pickup: "Here", destination: "There" }));
  assert.throws(() =>
    command(state, "driver-location", {
      id: "d1",
      latitude: 6.448,
      longitude: 3.474,
      accuracy: 500,
    }),
  );
  command(state, "driver-location", {
    id: "d1",
    latitude: 6.448,
    longitude: 3.474,
    accuracy: 10,
  });
  assert.equal(nearbyDrivers(state, "economy", demoPickup).length, 1);
  command(state, "driver-location", { id: "d1", stop: true });
  assert.equal(nearbyDrivers(state, "economy", demoPickup).length, 0);
});
