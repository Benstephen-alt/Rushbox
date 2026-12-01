import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { randomBytes } from "node:crypto";
import { TokenVerifier } from "livekit-server-sdk";
import { createRideApi } from "../src/ride-api.js";
import { createPackageApi } from "../src/package-api.js";
import { createOrderCommunications } from "../src/order-communications.js";

test("ride and package call tokens are signed, microphone-only and booking-scoped", async (t) => {
  const values = {
    LIVEKIT_URL: "wss://voice.test.invalid",
    LIVEKIT_API_KEY: "fixture-key",
    LIVEKIT_API_SECRET: randomBytes(32).toString("hex"),
  };
  const previous = Object.fromEntries(
    Object.keys(values).map((key) => [key, process.env[key]]),
  );
  Object.assign(process.env, values);
  t.after(() => {
    for (const key of Object.keys(values)) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  });
  const customer = { id: "fixture-customer", name: "Fixture customer", role: "customer" };
  const partner = {
    id: "fixture-partner",
    name: "Fixture partner",
    role: "partner",
    driverId: "d1",
  };
  const stranger = { id: "stranger", role: "customer" };
  const at = new Date().toISOString();
  const trip = {
    id: "trip-fixture",
    customerId: customer.id,
    driverId: "d1",
    status: "DRIVER_ASSIGNED",
    timestamps: { DRIVER_ASSIGNED: at },
  };
  const delivery = {
    id: "package-fixture",
    customerId: customer.id,
    riderId: "d1",
    status: "RIDER_ASSIGNED",
    timestamps: { RIDER_ASSIGNED: at },
  };
  const authentication = { userForToken: () => null };
  const server = http.createServer();
  const ride = createRideApi(
    server,
    authentication,
    { store: { read: () => ({ rides: [trip] }) } },
    (operation) => operation(),
    () => {},
  );
  t.after(() => ride.io.close());
  const packages = createPackageApi({
    io: ride.io,
    authentication,
    engine: { store: { read: () => ({ packages: [delivery] }) } },
    enqueue: (operation) => operation(),
    notify: () => {},
  });
  const verifier = new TokenVerifier(values.LIVEKIT_API_KEY, values.LIVEKIT_API_SECRET);
  const order = {
    id: "food-fixture",
    type: "food",
    customerId: customer.id,
    driverId: partner.driverId,
    status: "accepted",
  };
  const orders = createOrderCommunications({
    store: { database: { prepare: () => ({ all: () => [] }) } },
    getState: () => ({ orders: [order] }),
    io: ride.io,
    authentication,
    enqueue: (operation) => operation(),
    notify: () => {},
  });
  for (const user of [customer, partner]) {
    const tripToken = await ride.handle(user, "call-token", { rideId: trip.id });
    const packageToken = await packages.handle(user, "call-token", {
      deliveryId: delivery.id,
    });
    const orderToken = await orders.handle(user, "call-token", { orderId: order.id });
    for (const [result, prefix] of [
      [tripToken, "ride-"],
      [packageToken, "package-"],
      [orderToken, "order-"],
    ]) {
      const claims = await verifier.verify(result.token);
      assert.equal(result.url, values.LIVEKIT_URL);
      assert.equal(claims.sub, user.id);
      assert(claims.video.room.startsWith(prefix));
      assert.deepEqual(claims.video.canPublishSources, ["microphone"]);
      assert.equal(claims.video.roomJoin, true);
      assert(claims.exp - claims.nbf <= 300);
    }
  }
  await assert.rejects(
    orders.handle(stranger, "call-token", { orderId: order.id }),
    /assigned partner/,
  );
  await assert.rejects(
    ride.handle(customer, "call-token", { rideId: trip.id }, () => false),
    /Session expired/,
  );
  await assert.rejects(
    packages.handle(customer, "call-token", { deliveryId: delivery.id }, () => false),
    /Session expired/,
  );
  await orders.handle(customer, "call-token", { orderId: order.id });
  assert.equal(orders.view(partner).incomingCalls.length, 1);
  await assert.rejects(
    orders.handle(stranger, "call-end", { orderId: order.id }),
    /assigned partner/,
  );
  await orders.handle(partner, "call-end", { orderId: order.id });
  assert.equal(orders.view(partner).incomingCalls.length, 0);
  order.driverId = "reassigned-driver";
  await assert.rejects(
    orders.handle(partner, "call-token", { orderId: order.id }),
    /assigned partner/,
  );
  await assert.rejects(
    ride.handle(stranger, "call-token", { rideId: trip.id }),
    /accepted ride/,
  );
  await ride.handle(customer, "call-token", { rideId: trip.id });
  assert.equal(ride.incomingCalls(partner).length, 1);
  assert.equal(ride.incomingCalls(customer).length, 0);
  assert.equal(ride.incomingCalls(stranger).length, 0);
  await assert.rejects(
    ride.handle(stranger, "call-end", { rideId: trip.id }),
    /Active ride access/,
  );
  await ride.handle(partner, "call-token", { rideId: trip.id, answering: true });
  assert.equal(ride.incomingCalls(partner).length, 0);
  await ride.handle(customer, "call-token", { rideId: trip.id });
  await ride.handle(customer, "call-end", { rideId: trip.id });
  assert.equal(ride.incomingCalls(partner).length, 0);
  await assert.rejects(
    packages.handle(stranger, "call-token", { deliveryId: delivery.id }),
    /assigned rider/,
  );
  await packages.handle(customer, "call-token", { deliveryId: delivery.id });
  assert.equal(packages.incomingCalls(partner).length, 1);
  await assert.rejects(
    packages.handle(stranger, "call-end", { deliveryId: delivery.id }),
    /Active delivery/,
  );
  await packages.handle(partner, "call-end", { deliveryId: delivery.id });
  assert.equal(packages.incomingCalls(partner).length, 0);
  trip.status = "TRIP_COMPLETED";
  delivery.status = "DELIVERED";
  await assert.rejects(
    ride.handle(customer, "call-token", { rideId: trip.id }),
    /accepted ride/,
  );
  await assert.rejects(
    packages.handle(customer, "call-token", { deliveryId: delivery.id }),
    /assigned rider/,
  );
});
