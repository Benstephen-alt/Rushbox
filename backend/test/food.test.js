import test from "node:test";
import assert from "node:assert/strict";
import { initialState, command } from "../src/domain.js";
import { quoteFood } from "../src/food.js";

test("cart quote uses catalog prices and quantities, ignoring client totals", () => {
  const state = initialState();
  const quote = quoteFood(state, {
    items: [
      { productId: "p1", quantity: 2, unitPrice: 1 },
      { productId: "p2", quantity: 1 },
    ],
    total: 1,
  });
  assert.equal(quote.subtotal, 11200);
  assert.equal(quote.deliveryFee, 1700);
  assert.equal(quote.serviceFee, 200);
  assert.equal(quote.total, 13100);
  assert.equal(state.orders.length, 0);
});

test("cart rejects invalid quantities, duplicates, mixed vendors and unavailable items", () => {
  const state = initialState();
  for (const quantity of [0, -1, 1.5, 21, "2"]) {
    assert.throws(() => quoteFood(state, { items: [{ productId: "p1", quantity }] }));
  }
  assert.throws(() => quoteFood(state, { items: [] }));
  assert.throws(() =>
    quoteFood(state, { items: [{ productId: "missing", quantity: 1 }] }),
  );
  assert.throws(() =>
    quoteFood(state, {
      items: [
        { productId: "p1", quantity: 1 },
        { productId: "p3", quantity: 1 },
      ],
    }),
  );
  assert.throws(() =>
    quoteFood(state, {
      items: [
        { productId: "p1", quantity: 1 },
        { productId: "p1", quantity: 1 },
      ],
    }),
  );
  state.vendors[0].items[0].available = false;
  assert.throws(() => quoteFood(state, { productId: "p1" }));
});

test("checkout snapshots items, recalculates changed prices and prevents duplicate submission", () => {
  const state = initialState();
  const payload = {
    type: "food",
    destination: "24 Akin Adesola",
    instructions: "Call at the gate",
    items: [{ productId: "p1", quantity: 2 }],
    requestId: "checkout-1",
    total: 1,
  };
  state.vendors[0].items[0].price = 5000;
  const order = command(state, "create", payload);
  assert.equal(order.total, 11900);
  assert.equal(order.pickup, "The Good Bowl");
  assert.equal(order.instructions, payload.instructions);
  state.vendors[0].items[0].price = 6000;
  assert.equal(order.items[0].unitPrice, 5000);
  assert.equal(command(state, "create", payload).id, order.id);
  assert.equal(state.orders.length, 1);
});

test("mobile checkout refuses a changed expected total before creating an order", () => {
  const state = initialState();
  const payload = {
    type: "food",
    customerId: "fixture-1",
    destination: "Fixture address",
    items: [{ productId: "p1", quantity: 1 }],
    requestId: "mobile-price",
    expectedTotal: 1,
  };
  assert.throws(
    () => command(state, "create", payload),
    (error) => error.status === 409 && error.code === "FOOD_PRICE_CHANGED",
  );
  assert.equal(state.orders.length, 0);
  payload.expectedTotal = quoteFood(state, payload).total;
  const result = command(state, "create", payload);
  state.vendors[0].items[0].price += 1000;
  assert.equal(command(state, "create", payload).id, result.id);
  assert.equal(state.orders.length, 1);
  assert.throws(
    () => command(state, "create", { ...payload, destination: "Another address" }),
    (error) => error.status === 409,
  );
  state.pricing.service += 0.5;
  const fractionalQuote = quoteFood(state, payload);
  assert.equal(
    command(state, "create", {
      ...payload,
      requestId: "fractional-total",
      expectedTotal: fractionalQuote.total,
    }).total,
    fractionalQuote.total,
  );
});

test("food checkout request IDs stay scoped to their customer", () => {
  const state = initialState();
  const payload = {
    type: "food",
    destination: "Fixture address",
    items: [{ productId: "p1", quantity: 1 }],
    requestId: "same-key",
  };
  const first = command(state, "create", { ...payload, customerId: "first" });
  const second = command(state, "create", { ...payload, customerId: "second" });
  assert.notEqual(first.id, second.id);
  assert.throws(() =>
    command(state, "create", { ...payload, requestId: { invalid: true } }),
  );
});

test("food delivery coordinates are validated, retained and immutable on retries", () => {
  const state = initialState();
  const payload = {
    type: "food",
    requestId: "coordinate-test",
    customerId: "customer",
    destination: "Selected map pin",
    items: [{ productId: "p1", quantity: 1 }],
    destinationCoordinates: { latitude: 6.8469, longitude: 7.4188 },
  };
  assert.throws(() =>
    command(state, "create", {
      ...payload,
      destinationCoordinates: { latitude: 999, longitude: 7 },
    }),
  );
  const order = command(state, "create", payload);
  assert.deepEqual(order.destinationCoordinates, payload.destinationCoordinates);
  assert.equal(order.distanceSource, "provisional");
  assert.equal(command(state, "create", payload).id, order.id);
  assert.throws(
    () =>
      command(state, "create", {
        ...payload,
        destinationCoordinates: { latitude: 6.8, longitude: 7.4 },
      }),
    /already belongs/,
  );
});
