import test from "node:test";
import assert from "node:assert/strict";
import {
  changeCustomerErrand,
  errandTracking,
  errandRoute,
} from "../src/errand-experience.js";
const user = { id: "c1", role: "customer" };
const pickup = { latitude: 6.44, longitude: 3.47 },
  destination = { latitude: 6.45, longitude: 3.48 };
function state(status = "placed") {
  return {
    audit: [],
    ledger: [{ kind: "existing", amount: 100 }],
    orders: [
      {
        id: "e1",
        type: "errand",
        status,
        customerId: "c1",
        driverId: "d1",
        pickupCoordinates: pickup,
        destinationCoordinates: destination,
        pin: "1234",
        events: [],
        serviceDetails: { budget: 5000 },
        total: 1900,
      },
    ],
    drivers: [{ id: "d1", online: true, location: { ...pickup, updatedAt: 100000 } }],
  };
}
test("errand cancellation and feedback enforce ownership and lifecycle without charging budgets or changing ledger", () => {
  const s = state();
  const ledger = structuredClone(s.ledger);
  assert.throws(() =>
    changeCustomerErrand(s, { ...user, id: "other" }, "cancel", { id: "e1" }),
  );
  assert.throws(() =>
    changeCustomerErrand(s, { id: "p1", role: "partner", driverId: "d1" }, "cancel", {
      id: "e1",
    }),
  );
  changeCustomerErrand(s, user, "cancel", { id: "e1" });
  assert.equal(s.orders[0].status, "cancelled");
  changeCustomerErrand(s, user, "cancel", { id: "e1" });
  assert.equal(s.orders[0].events.length, 1);
  for (const status of ["at_pickup", "in_progress", "completed"])
    assert.throws(() =>
      changeCustomerErrand(state(status), user, "cancel", { id: "e1" }),
    );
  const complete = state("completed");
  assert.throws(() =>
    changeCustomerErrand(complete, user, "feedback", { id: "e1", rating: 6 }),
  );
  changeCustomerErrand(complete, user, "feedback", {
    id: "e1",
    rating: 5,
    comment: "Helpful",
  });
  assert.equal(complete.orders[0].feedback.rating, 5);
  assert.throws(() =>
    changeCustomerErrand(complete, user, "feedback", { id: "e1", rating: 4 }),
  );
  assert.deepEqual(s.ledger, ledger);
  assert.deepEqual(complete.ledger, ledger);
});
test("errand road tracking uses accepted fresh real GPS, correct target and rejects reassignment races", async () => {
  const s = state("assigned");
  const calls = [];
  const provider = async (a, b) => {
    calls.push([a, b]);
    return {
      distanceMetres: 1200,
      durationSeconds: 180,
      calculatedAt: 100000,
      geometry: {
        type: "LineString",
        coordinates: [
          [a.longitude, a.latitude],
          [b.longitude, b.latitude],
        ],
      },
    };
  };
  await assert.rejects(errandTracking(() => s, user, { id: "e1" }, provider, 100000));
  s.orders[0].status = "accepted";
  const r = await errandTracking(() => s, user, { id: "e1" }, provider, 100000);
  assert.equal(r.driverId, "d1");
  assert.deepEqual(calls[0][1], pickup);
  s.orders[0].status = "in_progress";
  await errandTracking(() => s, user, { id: "e1" }, provider, 100000);
  assert.deepEqual(calls[1][1], destination);
  const stale = await errandTracking(() => s, user, { id: "e1" }, provider, 140001);
  assert.equal(stale.route, null);
  s.drivers[0].location.demo = true;
  assert.equal(
    (await errandTracking(() => s, user, { id: "e1" }, provider, 100000)).route,
    null,
  );
  s.drivers[0].location.demo = false;
  await assert.rejects(
    errandTracking(
      () => s,
      user,
      { id: "e1" },
      async () => {
        s.orders[0].driverId = "another";
        return {};
      },
      100000,
    ),
  );
  await assert.rejects(
    errandRoute(
      s,
      user,
      { pickup: { latitude: 999, longitude: 0 }, destination },
      provider,
    ),
  );
});
