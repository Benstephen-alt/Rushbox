import test from "node:test";
import assert from "node:assert/strict";
import { RideStore } from "../src/ride-store.js";
import { RideEngine, canCommunicate } from "../src/ride-engine.js";
import { initialState } from "../src/domain.js";
import { createRideSharing } from "../src/ride-sharing.js";
const customer = { id: "customer-1", role: "customer" };
const driver = { id: "partner-1", role: "partner", driverId: "d1" };
const stranger = { id: "other", role: "customer" };
const point = { latitude: 6.4474, longitude: 3.4723, label: "Fixture pickup" };
async function setup(t) {
  const store = new RideStore(":memory:");
  t.after(() => store.close());
  const data = initialState();
  data.drivers[0].location = {
    ...point,
    updatedAt: Date.now(),
    accuracy: 10,
    demo: false,
  };
  const engine = new RideEngine(
    store,
    () => data,
    async () => ({
      distanceMetres: 4200,
      durationSeconds: 600,
      calculatedAt: Date.now(),
      geometry: {
        type: "LineString",
        coordinates: [
          [3.4723, 6.4474],
          [3.48, 6.46],
        ],
      },
    }),
  );
  const quote = await engine.quote(customer, {
    pickup: point,
    destination: { latitude: 6.46, longitude: 3.48, label: "Fixture destination" },
  });
  const ride = await engine.create(customer, {
    quoteId: quote.id,
    requestId: "experience-test",
    category: "economy",
    paymentMethod: "cash",
  });
  return { engine, store, data, ride };
}
test("shared trip links require an accepted owner, hash tokens, expire, revoke, hide private fields and end with the ride", async (t) => {
  const { engine, store, data, ride } = await setup(t);
  let now = Date.now();
  const sharing = createRideSharing(engine, () => now);
  assert.throws(() => sharing.create(customer, ride.id), /after driver acceptance/);
  await engine.action(driver, { id: ride.id, action: "accept" });
  assert.throws(() => sharing.create(stranger, ride.id), /access/);
  assert.throws(() => sharing.create(driver, ride.id), /access/);
  const first = sharing.create(customer, ride.id);
  const token = first.path.split("/").at(-1);
  const saved = store.database.prepare("SELECT * FROM ride_share_links").get();
  assert.notEqual(saved.token_hash, token);
  assert.equal(JSON.stringify(saved).includes(token), false);
  const value = sharing.read(token);
  assert.equal(value.status, "DRIVER_ASSIGNED");
  assert.equal(value.location.latitude, point.latitude);
  assert.equal(value.pin, undefined);
  assert.equal(value.customerId, undefined);
  assert.equal(value.driverId, undefined);
  assert.equal(value.driver, undefined);
  data.drivers[0].location.updatedAt = now - 31000;
  assert.equal(sharing.read(token).location, null);
  data.drivers[0].location.updatedAt = now;
  const second = sharing.create(customer, ride.id);
  assert.equal(sharing.read(token), null);
  assert.ok(sharing.read(second.path.split("/").at(-1)));
  sharing.revoke(customer, ride.id);
  assert.equal(sharing.read(second.path.split("/").at(-1)), null);
  const expired = sharing.create(customer, ride.id);
  now = expired.expiresAt;
  assert.equal(sharing.read(expired.path.split("/").at(-1)), null);
  now = Date.now();
  const cancelled = sharing.create(customer, ride.id);
  await engine.action(customer, { id: ride.id, action: "cancel" });
  assert.equal(sharing.read(cancelled.path.split("/").at(-1)), null);
});
test("feedback follows authoritative completion, is owner-only, recorded once, and never changes the financial ledger", async (t) => {
  const { engine, store, ride } = await setup(t);
  await assert.rejects(
    engine.feedback(customer, { rideId: ride.id, rating: 5 }),
    /completed/,
  );
  await engine.action(driver, { id: ride.id, action: "accept" });
  await engine.action(driver, { id: ride.id, action: "approach" });
  await engine.action(driver, { id: ride.id, action: "arrive" });
  await assert.rejects(engine.action(customer, { id: ride.id, action: "complete" }));
  await engine.action(driver, {
    id: ride.id,
    action: "start",
    pin: engine.view(customer).rides[0].pin,
  });
  const shared = createRideSharing(engine).create(customer, ride.id);
  await engine.action(driver, { id: ride.id, action: "complete" });
  assert.equal(createRideSharing(engine).read(shared.path.split("/").at(-1)), null);
  assert.equal(canCommunicate(engine.view(customer).rides[0], customer), false);
  await assert.rejects(
    engine.feedback(stranger, { rideId: ride.id, rating: 5 }),
    /completed/,
  );
  await assert.rejects(engine.feedback(driver, { rideId: ride.id, rating: 5 }), /rating/);
  await assert.rejects(
    engine.feedback(customer, { rideId: ride.id, rating: 6 }),
    /rating/,
  );
  const ledger = store.read().ledger;
  const result = await engine.feedback(customer, {
    rideId: ride.id,
    rating: 4,
    comment: "Good trip",
  });
  assert.equal(result.feedback.rating, 4);
  await assert.rejects(
    engine.feedback(customer, { rideId: ride.id, rating: 4 }),
    /already/,
  );
  assert.deepEqual(store.read().ledger, ledger);
});
