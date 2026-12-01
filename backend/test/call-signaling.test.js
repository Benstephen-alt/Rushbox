import test from "node:test";
import assert from "node:assert/strict";
import { createCallSignaling } from "../src/call-signaling.js";

test("call ringing is participant scoped, recoverable, expiring and cleared on answer/end", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 100000 });
  const customer = { id: "customer", name: "Customer" };
  const partner = { id: "partner", name: "Partner" };
  const stranger = { id: "stranger" };
  const booking = { id: "delivery", customerId: customer.id, active: true };
  const events = [];
  const io = {
    sockets: {
      sockets: new Map(
        [customer, partner, stranger].map((user) => [
          user.id,
          {
            data: { token: user.id },
            emit: (name, payload) => events.push({ to: user.id, name, payload }),
          },
        ]),
      ),
    },
  };
  const signaling = createCallSignaling({
    io,
    prefix: "package",
    idKey: "deliveryId",
    authentication: {
      userForToken: (token) =>
        [customer, partner, stranger].find((user) => user.id === token),
    },
    find: (id) => (id === booking.id ? booking : null),
    allowed: (item, user) => item.active && [customer.id, partner.id].includes(user.id),
  });
  signaling.start(booking, customer, false);
  assert.equal(events.length, 1);
  assert.equal(events[0].to, partner.id);
  assert.equal(events[0].payload.deliveryId, booking.id);
  assert.equal(signaling.incoming(stranger).length, 0);
  assert.equal(signaling.incoming(customer).length, 0);
  assert.equal(signaling.incoming(partner).length, 1);
  assert.equal(signaling.incoming(partner)[0].callerId, undefined);
  signaling.start(booking, partner, true);
  assert.equal(signaling.incoming(partner).length, 0);
  signaling.start(booking, partner, false);
  t.mock.timers.tick(60001);
  assert.equal(signaling.incoming(customer).length, 0);
  signaling.start(booking, customer, false);
  signaling.end(booking);
  assert.equal(signaling.incoming(partner).length, 0);
  assert.deepEqual(
    events
      .filter((event) => event.name === "package:call-ended")
      .map((event) => event.to),
    [customer.id, partner.id],
  );
  signaling.start(booking, customer, false);
  booking.active = false;
  assert.equal(signaling.incoming(partner).length, 0);
});
