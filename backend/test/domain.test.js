import test from "node:test";
import assert from "node:assert/strict";
import { initialState, command, candidates } from "../src/domain.js";
const request = {
  type: "package",
  pickup: "Lekki",
  destination: "Victoria Island",
};
test("delivery is manually dispatched; busy and unapproved partners excluded", () => {
  const state = initialState();
  const order = command(state, "create", request);
  assert.equal(order.status, "placed");
  command(state, "assign", { id: order.id, driverId: "d1" });
  assert(!candidates(state, "taxi").some((driver) => driver.id === "d1"));
  assert.throws(() => command(state, "online", { id: "d3", online: true }));
  assert.throws(() => command(state, "assign", { id: order.id, driverId: "d2" }));
});
test("delivery requires PIN and posts earnings only once", () => {
  const state = initialState();
  const order = command(state, "create", request);
  command(state, "assign", { id: order.id, driverId: "d1" });
  for (let step = 0; step < 3; step++) command(state, "advance", { id: order.id });
  assert.throws(() => command(state, "advance", { id: order.id, pin: "wrong" }));
  assert.equal(state.ledger.length, 0);
  command(state, "advance", { id: order.id, pin: order.pin });
  assert.equal(state.ledger.length, 1);
  assert.throws(() => command(state, "advance", { id: order.id, pin: order.pin }));
  assert.equal(state.ledger.length, 1);
});
test("taxi matches eligible partner and requires PIN before start", () => {
  const state = initialState();
  command(state, "driver-location", { id: "d1", latitude: 6.448, longitude: 3.474 });
  const order = command(state, "create", {
    ...request,
    type: "taxi",
    pickupCoordinates: { latitude: 6.4474, longitude: 3.4723 },
  });
  assert.equal(order.driverId, "d1");
  command(state, "advance", { id: order.id });
  command(state, "advance", { id: order.id });
  assert.throws(() => command(state, "advance", { id: order.id, pin: "0000" }));
  command(state, "advance", { id: order.id, pin: order.pin });
  assert.equal(order.status, "in_progress");
});
test("pricing is server controlled and menu values cannot be overridden", () => {
  const state = initialState();
  assert.throws(() => command(state, "pricing", { base: -1, perKm: 1, service: 1 }));
  const order = command(state, "create", {
    ...request,
    type: "food",
    productId: "p1",
    total: 1,
  });
  assert.equal(order.total, 6100);
});
