import test from "node:test";
import assert from "node:assert/strict";
import { deliveryRecommendations } from "../src/delivery-matching.js";
import { initialState } from "../src/domain.js";

test("food and errand matching uses fresh GPS, road ETA, fleet priority and cross-service availability", async () => {
  const state = initialState();
  const pickup = { latitude: 6.4474, longitude: 3.4723 };
  state.drivers = ["independent", "company", "stale", "busy", "taxi"].map(
    (id, index) => ({
      id,
      role: id === "taxi" ? "taxi" : "delivery",
      approved: true,
      online: true,
      location: {
        ...pickup,
        longitude: pickup.longitude + index * 0.0001,
        updatedAt: Date.now() - (id === "stale" ? 130000 : 0),
        demo: false,
      },
      fleetProfile: {
        category: id === "company" ? "COMPANY_FLEET" : "INDEPENDENT_PARTNER",
        prioritizeDelivery: false,
      },
    }),
  );
  const financial = {
    rides: [{ driverId: "busy", status: "DRIVER_ASSIGNED" }],
    packages: [],
  };
  const route = async (start) => ({
    distanceMetres: 1000,
    durationSeconds: start.longitude === pickup.longitude ? 200 : 300,
  });
  const result = await deliveryRecommendations(
    state,
    financial,
    { id: "fixture-order" },
    pickup,
    route,
  );
  assert.deepEqual(
    result.map((rider) => rider.id),
    ["independent", "company"],
  );
  state.drivers.forEach((driver) => (driver.fleetProfile.prioritizeDelivery = true));
  assert.equal(
    (
      await deliveryRecommendations(
        state,
        financial,
        { id: "fixture-order" },
        pickup,
        route,
      )
    )[0].id,
    "company",
  );
});
