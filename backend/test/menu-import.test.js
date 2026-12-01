import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { initialState } from "../src/domain.js";
import {
  prepareMenuImport,
  importSummary,
  restaurantPublished,
} from "../src/menu-import.js";
import { quoteFood } from "../src/food.js";
import { customerRestaurant } from "../src/restaurant-catalog.js";
import { stateForUser } from "../src/auth.js";
import { FinancialRuntime } from "../src/financial-runtime.js";
const source = JSON.parse(
  readFileSync(new URL("./fixtures/extracted-menu.json", import.meta.url), "utf8"),
);
const customer = { id: "customer-1", role: "customer" };

test("all PDF restaurants/categories/products/prices are imported once without altering existing data", () => {
  const original = initialState(),
    before = structuredClone(original.vendors);
  const first = prepareMenuImport(original, source, "2026-11-08T10:00:00Z");
  assert.equal(first.summary.restaurantsImported, 9);
  assert.equal(first.summary.productsImported, 263);
  assert.equal(first.summary.categoriesImported, 60);
  assert.equal(first.summary.missingPrices, 7);
  assert.equal(first.summary.priceReview, 28);
  assert.deepEqual(first.state.vendors.slice(0, 3), before);
  assert.deepEqual(original.vendors, before);
  for (const restaurant of source.restaurants) {
    const vendor = first.state.vendors.find((v) => v.name === restaurant.name);
    assert.equal(vendor.items.length, restaurant.expectedProducts);
    assert.equal(vendor.address, "");
    assert.equal(vendor.location, null);
    assert.equal(vendor.profileImageId, null);
    assert.equal(vendor.status, "DRAFT");
    assert.equal(
      new Set(vendor.menuCategories.map((c) => c.id)).size,
      vendor.menuCategories.length,
    );
    for (const item of restaurant.products) {
      const imported = vendor.items.find(
        (p) => p.name === item.name && p.category === item.category,
      );
      assert.equal(imported.price, item.price);
      assert.deepEqual(
        imported.variations.map((v) => ({ label: v.label, price: v.price })),
        item.variations.map((v) => ({ label: v.label, price: v.price })),
      );
      assert.ok(vendor.menuCategories.some((c) => c.id === imported.categoryId));
      assert.equal(imported.restaurantId, vendor.id);
      assert.equal(imported.importSource.priceText, item.sourcePrice);
    }
  }
  const manuallyEdited = first.state.vendors[3];
  manuallyEdited.address = "Manually entered address";
  manuallyEdited.items[0].price = 12345;
  manuallyEdited.items[0].imageId = "manual-photo";
  const second = prepareMenuImport(first.state, source);
  assert.equal(second.state.vendors.length, 12);
  assert.equal(importSummary(second.state).productsImported, 263);
  assert.deepEqual(second.state.vendors[3], manuallyEdited);
});
test("name conflicts are reported and never overwrite an existing restaurant", () => {
  const state = initialState();
  state.vendors[0].name = source.restaurants[0].name;
  const result = prepareMenuImport(state, source);
  assert.equal(result.summary.failedImports.length, 1);
  assert.equal(result.state.vendors[0].id, "v1");
  assert.deepEqual(result.state.vendors[0].items, state.vendors[0].items);
  assert.equal(result.summary.restaurantsImported, 8);
});
test("drafts, missing locations and unresolved product prices are never publicly orderable", () => {
  const { state } = prepareMenuImport(initialState(), source);
  const imported = state.vendors[3];
  assert.equal(restaurantPublished(imported), false);
  assert.equal(stateForUser(state, customer, {}).vendors.length, 3);
  assert.throws(() => quoteFood(state, { productId: imported.items[0].id }));
  imported.active = true;
  imported.status = "PUBLISHED";
  imported.profileImageId = "test-photo";
  assert.equal(restaurantPublished(imported), false);
  imported.address = "55 Orba Road";
  imported.location = { latitude: 6.846, longitude: 7.418 };
  assert.equal(restaurantPublished(imported), true);
  const unresolved = imported.items.find((p) => p.priceStatus === "REVIEW");
  assert.throws(() => quoteFood(state, { productId: unresolved.id }));
  assert.ok(!customerRestaurant(imported).items.some((p) => p.id === unresolved.id));
});
test("named portion choices use exact catalogue prices and preserve separate cart identities", () => {
  const { state } = prepareMenuImport(initialState(), source);
  const vendor = state.vendors.find((v) => v.name === "Cheesybite Pizza");
  Object.assign(vendor, {
    active: true,
    status: "PUBLISHED",
    profileImageId: "fixture",
    address: "55 Orba Road",
    location: { latitude: 6.846, longitude: 7.418 },
  });
  const pizza = vendor.items.find((p) => p.name === "Chicken Tikka");
  assert.throws(
    () => quoteFood(state, { items: [{ productId: pizza.id, quantity: 1 }] }),
    /portion/,
  );
  assert.throws(
    () =>
      quoteFood(state, {
        items: [{ productId: pizza.id, variationId: "forged", quantity: 1 }],
      }),
    /portion/,
  );
  const quote = quoteFood(state, {
    items: [
      {
        productId: pizza.id,
        variationId: pizza.variations[0].id,
        quantity: 2,
        unitPrice: 1,
      },
      { productId: pizza.id, variationId: pizza.variations[2].id, quantity: 1 },
    ],
  });
  assert.equal(quote.subtotal, 33500);
  assert.equal(quote.items[0].unitPrice, 8500);
  assert.equal(quote.items[1].unitPrice, 16500);
  assert.ok(quote.items[0].name.endsWith("Small"));
  assert.equal(quote.items[0].variationId, pizza.variations[0].id);
  assert.throws(
    () =>
      quoteFood(state, {
        items: [
          { productId: pizza.id, variationId: pizza.variations[0].id, quantity: 1 },
          { productId: pizza.id, variationId: pizza.variations[0].id, quantity: 1 },
        ],
      }),
    /once/,
  );
});
test("finance quote binding prevents swapping a portion after a quote is issued", () => {
  const destination = { latitude: 6.846, longitude: 7.418 };
  const quote = {
    items: [{ productId: "pizza", variationId: "small", quantity: 1 }],
    destination,
  };
  const context = { quotes: { owned: () => quote } };
  assert.equal(
    FinancialRuntime.prototype.orderQuoteOwned.call(context, customer, {
      type: "food",
      quoteId: "q",
      items: [{ productId: "pizza", variationId: "small", quantity: 1 }],
      destinationCoordinates: destination,
    }),
    quote,
  );
  assert.throws(
    () =>
      FinancialRuntime.prototype.orderQuoteOwned.call(context, customer, {
        type: "food",
        quoteId: "q",
        items: [{ productId: "pizza", variationId: "large", quantity: 1 }],
        destinationCoordinates: destination,
      }),
    /does not match/,
  );
});
