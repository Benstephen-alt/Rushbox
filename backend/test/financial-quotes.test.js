import test from "node:test";
import assert from "node:assert/strict";
import { FinancialQuotes, routeFareKobo } from "../src/financial-quotes.js";
import { FinancialOperations } from "../src/financial-operations.js";
import { FinancialPricing } from "../src/financial-pricing.js";
import { financialFixture, pricingFixture } from "./support/financial-fixture.js";
import { initialState } from "../src/domain.js";

test("food quote uses catalogue prices and real restaurant-to-customer road distance", async (t) => {
  const { ledger } = financialFixture(t);
  const pricing = new FinancialPricing(ledger);
  pricing.publish("admin", {
    config: pricingFixture(),
    effectiveAt: "now",
    reason: "Configure financial quote test fixtures",
  });
  const operations = new FinancialOperations(ledger, pricing);
  const state = initialState();
  state.vendors[0].location = { latitude: 6.85, longitude: 7.41 };
  const destination = { latitude: 6.84, longitude: 7.4 };
  const engine = new FinancialQuotes(operations, {
    route: async (from, to) => {
      assert.deepEqual(from, state.vendors[0].location);
      assert.deepEqual(to, destination);
      return { distanceMetres: 5000.1, durationSeconds: 900, geometry: {} };
    },
  });
  const user = { id: "customer", role: "customer" };
  const payload = {
    items: [{ productId: "p1", quantity: 2, unitPrice: 0.01 }],
    destinationCoordinates: destination,
    subtotalKobo: 1,
    totalKobo: 1,
    roadDistanceMetres: 1,
  };
  const quote = await engine.food(user, state, payload);
  assert.equal(quote.snapshot.subtotalKobo, state.vendors[0].items[0].price * 200);
  assert.equal(quote.snapshot.partnerKobo, 300000);
  assert.equal(quote.snapshot.bands, 2);
  assert.equal(quote.snapshot.distanceSource, "driving");
  assert.equal(engine.owned(user, quote.id, "food").id, quote.id);
  assert.throws(() => engine.owned({ id: "other" }, quote.id, "food"), /not found/);
  ledger.now = () => quote.expiresAt + 1;
  assert.throws(() => engine.owned(user, quote.id, "food"), /expired/);
});

test("food checkout cannot obtain a financial quote after a route failure", async (t) => {
  const { ledger } = financialFixture(t);
  const pricing = new FinancialPricing(ledger);
  pricing.publish("admin", {
    config: pricingFixture(),
    effectiveAt: "now",
    reason: "Configure financial route failure test",
  });
  const operations = new FinancialOperations(ledger, pricing);
  const state = initialState();
  state.vendors[0].location = { latitude: 6.85, longitude: 7.41 };
  const engine = new FinancialQuotes(operations, {
    route: async () => {
      throw new Error("Google route unavailable");
    },
  });
  const user = { id: "customer", role: "customer" };
  await assert.rejects(
    engine.food(user, state, {
      items: [{ productId: "p1", quantity: 1 }],
      destinationCoordinates: { latitude: 6.84, longitude: 7.4 },
    }),
    /route unavailable/,
  );
  assert.equal(operations.list("quotes").length, 0);
  assert.equal(ledger.journals().length, 0);
});

test("route fare rounds exact integer kobo once, respects minimum and rejects invalid routes", () => {
  const policy = { base: "100.05", perKm: "2.15", perMinute: "0.03", minimumFare: "0" };
  assert.equal(
    routeFareKobo(policy, { distanceMetres: 1000, durationSeconds: 60 }),
    10223,
  );
  assert.equal(
    routeFareKobo(
      { ...policy, minimumFare: "1000.01" },
      { distanceMetres: 1, durationSeconds: 1 },
    ),
    100001,
  );
  assert.throws(
    () => routeFareKobo(policy, { distanceMetres: -1, durationSeconds: 1 }),
    /valid driving/,
  );
  assert.throws(
    () =>
      routeFareKobo(
        { ...policy, perKm: "0.001" },
        { distanceMetres: 1, durationSeconds: 1 },
      ),
    /decimals/,
  );
});
