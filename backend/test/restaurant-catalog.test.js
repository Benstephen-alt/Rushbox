import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { RideStore } from "../src/ride-store.js";
import { PartnerEngine } from "../src/partners.js";
import { AdminAssets } from "../src/admin-assets.js";
import {
  restaurantProfile,
  customerRestaurant,
  validateCatalogImage,
} from "../src/restaurant-catalog.js";
const image =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6H0cAAAAASUVORK5CYII=";
function setup(t) {
  const store = new RideStore(":memory:");
  t.after(() => store.close());
  const engine = new PartnerEngine(
    store,
    [],
    () => ({ orders: [], drivers: [] }),
    randomBytes(32),
  );
  return { engine, assets: new AdminAssets(store.database, engine) };
}
test("restaurant picture is mandatory, preserved on update and replaceable only with a valid owned upload", (t) => {
  const { assets } = setup(t);
  const vendor = { id: "fixture-restaurant" };
  assert.throws(() => restaurantProfile(vendor, {}, assets, "admin"), /Please upload/);
  assert.throws(
    () =>
      restaurantProfile(
        vendor,
        { profileImage: "https://example.com/image.png" },
        assets,
        "admin",
      ),
    /Choose/,
  );
  restaurantProfile(vendor, { profileImage: image }, assets, "admin");
  const previous = vendor.profileImageId;
  restaurantProfile(vendor, { description: "Updated" }, assets, "admin");
  assert.equal(vendor.profileImageId, previous);
  assert.throws(
    () => restaurantProfile(vendor, { profileImage: null }, assets, "admin"),
    /Replace/,
  );
  assert.throws(
    () =>
      restaurantProfile({ id: "other", profileImageId: previous }, {}, assets, "admin"),
    /Please upload/,
  );
  restaurantProfile(vendor, { profileImage: image, coverImage: image }, assets, "admin");
  assert.notEqual(vendor.profileImageId, previous);
  assert.ok(vendor.coverImageId);
  assert.throws(
    () =>
      validateCatalogImage(
        "data:image/png;base64," + Buffer.alloc(200).toString("base64"),
      ),
    /invalid/,
  );
  assert.throws(
    () =>
      validateCatalogImage(
        "data:image/png;base64," + Buffer.alloc(1000001).toString("base64"),
      ),
    /invalid|exceeds/,
  );
});
test("legacy restaurants remain intact, flagged; fake aggregate ratings are not published", () => {
  const source = {
    id: "legacy",
    active: true,
    rating: 4.9,
    items: [{ id: "meal", price: 4000 }],
  };
  const projected = customerRestaurant(source);
  assert.equal(projected.needsProfileImage, true);
  assert.equal(projected.profileImage, null);
  assert.equal(projected.rating, null);
  assert.equal(source.rating, 4.9);
  assert.equal(projected.items[0].price, 4000);
  assert.equal(
    customerRestaurant({
      ...source,
      reviews: [
        { verified: true, rating: 4, comment: "Stored review" },
        { rating: 5, comment: "Unverified" },
      ],
    }).rating,
    4,
  );
});
test("customer picture is optional and private, and removal/replacement keeps authentication identity", (t) => {
  const { engine, assets } = setup(t);
  const user = { id: "customer-fixture", name: "Fixture User", role: "customer" };
  engine.handle(user, "profile", { name: "Fixture User" });
  assert.equal(engine.resolveUser(user).profileImage, null);
  engine.handle(user, "profile", { photo: image });
  const first = engine.profile(user.id).profileImageId;
  assert.equal(assets.read(first, "CUSTOMER_IMAGE").mime, "image/png");
  assert.throws(() => assets.read(first, "VENDOR_IMAGE"), /not found/);
  engine.handle(user, "profile", { photo: image });
  assert.notEqual(engine.profile(user.id).profileImageId, first);
  assert.throws(() => assets.read(first, "CUSTOMER_IMAGE"), /not found/);
  engine.handle(user, "profile", { photo: null });
  assert.equal(engine.resolveUser(user).id, user.id);
  assert.equal(engine.resolveUser(user).profileImage, null);
});
