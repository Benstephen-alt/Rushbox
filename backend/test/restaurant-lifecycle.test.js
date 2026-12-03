import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { totp } from "../src/admin-security.js";
import {
  applyLifecycle,
  applyProductFlags,
  publicationStatus,
  restaurantReadiness,
  restaurantSuspended,
  saveCategories,
} from "../src/restaurant-lifecycle.js";
import { restaurantPublished } from "../src/menu-import.js";
import { customerRestaurant } from "../src/restaurant-catalog.js";
import { vendorOpen } from "../src/vendor-hours.js";

const image =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6H0cAAAAASUVORK5CYII=";

const draftVendor = () => ({
  id: "v1",
  name: "Test Kitchen",
  category: "Nigerian",
  address: "",
  status: "DRAFT",
  active: true,
  items: [],
});

test("restaurants without a status keep their original live behaviour", () => {
  const legacy = { id: "old", name: "Old", active: true, items: [] };
  assert.equal(publicationStatus(legacy), "PUBLISHED");
  assert.equal(restaurantPublished(legacy), true);
  assert.equal(restaurantSuspended({ ...legacy, active: false }), true);
  // Imported drafts are stored inactive but are not suspended.
  assert.equal(
    restaurantSuspended({ ...legacy, importSource: {}, status: "DRAFT", active: false }),
    false,
  );
});

test("drafts stay hidden and publication enforces the mandatory checklist", () => {
  const vendor = draftVendor();
  assert.equal(restaurantPublished(vendor), false);
  const readiness = restaurantReadiness(vendor);
  assert.equal(readiness.ready, false);
  assert.deepEqual(readiness.blocking, [
    "Restaurant logo",
    "Location verification",
    "Menu items",
  ]);
  assert.equal(
    readiness.checks.find((row) => row.key === "identity").status,
    "NOT_APPLICABLE",
  );
  assert.throws(
    () => applyLifecycle(vendor, { action: "publish" }, "admin"),
    /Complete these before publishing: Restaurant logo, Location verification, Menu items/,
  );
  Object.assign(vendor, {
    profileImageId: "logo",
    address: "12 Allen Avenue, Ikeja",
    location: { latitude: 6.6, longitude: 3.35 },
    items: [{ id: "i1", name: "Jollof", category: "Rice", price: 2500, available: true }],
  });
  applyLifecycle(vendor, { action: "publish" }, "admin");
  assert.equal(vendor.status, "PUBLISHED");
  assert.equal(restaurantPublished(vendor), true);
  assert.equal(vendor.lifecycleHistory[0].action, "publish");
  assert.throws(
    () => applyLifecycle(vendor, { action: "unpublish", reason: "no" }, "admin"),
    /at least 5 characters/,
  );
  applyLifecycle(vendor, { action: "unpublish", reason: "Menu refresh" }, "admin");
  assert.equal(restaurantPublished(vendor), false);
});

test("review decisions never publish, and suspension blocks publication changes", () => {
  const vendor = draftVendor();
  applyLifecycle(vendor, { action: "submit" }, "maker");
  assert.equal(vendor.status, "PENDING_REVIEW");
  applyLifecycle(vendor, { action: "approve" }, "checker");
  assert.equal(vendor.status, "APPROVED");
  assert.equal(restaurantPublished(vendor), false);
  assert.throws(() => applyLifecycle(vendor, { action: "approve" }, "checker"), /cannot be moved/);
  applyLifecycle(vendor, { action: "suspend", reason: "Hygiene complaint" }, "admin");
  assert.equal(vendor.active, false);
  assert.equal(restaurantSuspended(vendor), true);
  assert.throws(
    () => applyLifecycle(vendor, { action: "publish" }, "admin"),
    /Reactivate this restaurant/,
  );
  applyLifecycle(vendor, { action: "reactivate" }, "admin");
  assert.equal(restaurantSuspended(vendor), false);
  assert.equal(vendor.active, true);
});

test("temporary closure keeps a restaurant published but closed for orders", () => {
  const vendor = {
    ...draftVendor(),
    status: "PUBLISHED",
    profileImageId: "logo",
    address: "1 Road",
    location: { latitude: 6, longitude: 3 },
  };
  assert.throws(
    () =>
      applyLifecycle(
        vendor,
        { action: "close", reason: "Kitchen repairs", until: "2000-01-01T00:00:00Z" },
        "admin",
      ),
    /future/,
  );
  applyLifecycle(vendor, { action: "close", reason: "Kitchen repairs" }, "admin");
  assert.equal(restaurantPublished(vendor), true);
  assert.equal(vendorOpen(vendor), false);
  const view = customerRestaurant(vendor);
  assert.equal(view.isOpen, false);
  assert.equal(view.temporarilyClosed, true);
  assert.equal(view.lifecycleHistory, undefined);
  applyLifecycle(vendor, { action: "reopen" }, "admin");
  assert.equal(vendorOpen(vendor), true);
});

test("categories rename items, keep their order and refuse deleting non-empty ones", () => {
  const vendor = {
    ...draftVendor(),
    items: [
      { id: "a", name: "Suya", category: "Grills", price: 1000 },
      { id: "b", name: "Zobo", category: "Drinks", price: 500 },
    ],
  };
  const [grills, drinks] = saveCategories(vendor, [{ name: "Grills" }, { name: "Drinks" }]);
  saveCategories(vendor, [
    { id: drinks.id, name: "Cold drinks" },
    { id: grills.id, name: "Grills" },
    { name: "Desserts" },
  ]);
  assert.equal(vendor.items[1].category, "Cold drinks");
  assert.deepEqual(
    customerRestaurant(vendor).items.map((item) => item.name),
    ["Zobo", "Suya"],
  );
  assert.throws(
    () => saveCategories(vendor, [{ id: grills.id, name: "Grills" }]),
    /Move or remove the items in “Cold drinks”/,
  );
  assert.throws(() => saveCategories(vendor, [{ name: "A" }, { name: "a" }]), /unique/);
});

test("hidden and sold-out items are not offered to customers", () => {
  const vendor = {
    ...draftVendor(),
    items: [
      { id: "a", name: "Suya", category: "Grills", price: 1000 },
      { id: "b", name: "Pending", category: "Grills", price: null, available: false },
    ],
  };
  assert.throws(
    () => applyProductFlags(vendor, { ids: ["b"], available: true }),
    /needs a confirmed price/,
  );
  applyProductFlags(vendor, { ids: ["a"], hidden: true });
  assert.equal(customerRestaurant(vendor).items.length, 1);
  assert.equal(
    restaurantReadiness(vendor).checks.find((row) => row.key === "items").status,
    "INCOMPLETE",
  );
});

test(
  "admin onboarding, review, publication, closure, suspension and customer visibility over HTTP",
  { timeout: 30000 },
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "rushbox-restaurant-lifecycle-"));
    const child = spawn(
      process.execPath,
      [fileURLToPath(new URL("../src/server.js", import.meta.url))],
      {
        env: {
          ...process.env,
          PORT: "0",
          NODE_ENV: "test",
          ADMIN_ORIGIN: "http://127.0.0.1:3200",
          RUSHBOX_DATA_DIRECTORY: directory,
          RUSHBOX_DEMO_PASSWORD: "Lifecycle-test!2026",
          TERMII_MODE: "mock",
          PAYMENTS_MODE: "mock",
        },
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    try {
      const base = await new Promise((resolve, reject) => {
        let text = "";
        const timer = setTimeout(() => reject(Error("Test backend start timeout")), 8000);
        child.stdout.on("data", (chunk) => {
          text += chunk;
          const url = text.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
          if (url) {
            clearTimeout(timer);
            resolve(url);
          }
        });
        child.on("error", reject);
      });
      const request = (path, body, session) =>
        fetch(base + path, {
          method: body ? "POST" : "GET",
          headers: {
            ...(path.startsWith("/api/admin/") ? { Origin: "http://127.0.0.1:3200" } : {}),
            ...(body ? { "Content-Type": "application/json" } : {}),
            ...(session ? { Cookie: session.cookie, "X-CSRF-Token": session.csrf } : {}),
          },
          body: body ? JSON.stringify(body) : undefined,
        });
      const challenge = await (
        await request("/api/admin/login", {
          phone: "08010000002",
          password: "Lifecycle-test!2026",
        })
      ).json();
      const verified = await request("/api/admin/verify", {
        challenge: challenge.challenge,
        code: totp(challenge.secret),
      });
      const session = {
        ...(await verified.json()),
        cookie: verified.headers.get("set-cookie").split(";")[0],
      };
      const admin = async (path, body, expected = 200) => {
        const response = await request("/api/admin/" + path, body, session);
        const value = await response.json();
        assert.equal(response.status, expected, JSON.stringify(value));
        return value;
      };
      const login = await request("/api/mobile/auth/login", {
        phone: "08010000001",
        password: "Lifecycle-test!2026",
        deviceId: "lifecycle_http_customer_installation",
      });
      const credentials = await login.json();
      const customerVendors = async () =>
        (
          await (
            await fetch(base + "/api/state", {
              headers: { Authorization: "Bearer " + credentials.accessToken },
            })
          ).json()
        ).vendors;
      const before = (await admin("vendor-directory")).restaurants.length;

      const draft = await admin("vendors/save", {
        name: "Lifecycle Kitchen",
        category: "Nigerian",
        address: "",
        eta: 25,
        status: "DRAFT",
        description: "Saved as a draft without a logo",
      });
      assert.equal(draft.status, "DRAFT");
      assert.ok(draft.createdAt);
      await admin(
        "vendors/save",
        { name: "lifecycle  kitchen", category: "Grill", address: "", eta: 25, status: "DRAFT" },
        409,
      );
      await admin(
        "vendors/save",
        { id: draft.id, name: draft.name, category: "Nigerian", address: "", eta: 25, status: "PUBLISHED" },
        400,
      );
      assert.ok(!(await customerVendors()).some((vendor) => vendor.id === draft.id));

      const blocked = await admin("vendors/lifecycle", { id: draft.id, action: "publish" }, 400);
      assert.match(blocked.error, /Restaurant logo/);

      await admin("vendors/save", {
        id: draft.id,
        name: draft.name,
        category: "Nigerian",
        address: "12 Allen Avenue, Ikeja",
        eta: 25,
        profileImage: image,
        coverImage: image,
        location: { latitude: 6.6, longitude: 3.35 },
        hours: { enabled: true, open: "00:00", close: "00:00", days: [0, 1, 2, 3, 4, 5, 6] },
      });
      await admin("vendors/categories", {
        vendorId: draft.id,
        categories: [{ name: "Rice" }, { name: "Drinks" }],
      });
      const product = await admin("vendors/product", {
        vendorId: draft.id,
        name: "Jollof rice",
        category: "Rice",
        price: 2500,
        variations: [],
        available: true,
      });
      await admin("vendors/image", {
        vendorId: draft.id,
        productId: product.id,
        dataUrl: image,
      });

      await admin("vendors/lifecycle", { id: draft.id, action: "submit" });
      await admin("vendors/lifecycle", { id: draft.id, action: "approve" });
      let detail = await admin("vendor-detail?id=" + draft.id);
      assert.equal(detail.summary.publication, "APPROVED");
      assert.equal(detail.readiness.ready, true);
      assert.ok(!(await customerVendors()).some((vendor) => vendor.id === draft.id));

      await admin("vendors/lifecycle", { id: draft.id, action: "publish" });
      let visible = (await customerVendors()).find((vendor) => vendor.id === draft.id);
      assert.ok(visible);
      assert.equal(visible.items.length, 1);
      assert.equal(visible.lifecycleHistory, undefined);

      // Editing the profile of a published restaurant keeps it published.
      await admin("vendors/save", {
        id: draft.id,
        name: "Lifecycle Kitchen Ikeja",
        category: "Nigerian",
        address: "12 Allen Avenue, Ikeja",
        eta: 30,
        coverImage: null,
      });
      detail = await admin("vendor-detail?id=" + draft.id);
      assert.equal(detail.summary.publication, "PUBLISHED");
      assert.equal(detail.restaurant.coverImageId, undefined);

      await admin("vendors/product-flags", {
        vendorId: draft.id,
        ids: [product.id],
        available: false,
      });
      visible = (await customerVendors()).find((vendor) => vendor.id === draft.id);
      assert.equal(visible.items[0].available, false);
      await admin("vendors/product-flags", { vendorId: draft.id, ids: [product.id], available: true });

      await admin("vendors/lifecycle", { id: draft.id, action: "close", reason: "Gas refill" });
      visible = (await customerVendors()).find((vendor) => vendor.id === draft.id);
      assert.equal(visible.isOpen, false);
      await admin("vendors/lifecycle", { id: draft.id, action: "reopen" });

      await admin("vendors/lifecycle", { id: draft.id, action: "unpublish", reason: "Menu refresh" });
      assert.ok(!(await customerVendors()).some((vendor) => vendor.id === draft.id));
      await admin("vendors/lifecycle", { id: draft.id, action: "publish" });
      await admin("vendors/lifecycle", { id: draft.id, action: "suspend", reason: "Hygiene review" });
      assert.ok(!(await customerVendors()).some((vendor) => vendor.id === draft.id));
      const suspended = (await admin("vendor-directory")).restaurants.find(
        (row) => row.id === draft.id,
      );
      assert.equal(suspended.operational, "SUSPENDED");
      assert.equal(suspended.suspension.reason, "Hygiene review");
      await admin("vendors/lifecycle", { id: draft.id, action: "reactivate" });
      assert.ok((await customerVendors()).some((vendor) => vendor.id === draft.id));

      detail = await admin("vendor-detail?id=" + draft.id);
      const actions = detail.restaurant.lifecycleHistory.map((entry) => entry.action);
      assert.deepEqual(actions.slice(0, 4), ["reactivate", "suspend", "publish", "unpublish"]);
      assert.ok(detail.activity.some((event) => event.action === "vendors/product"));
      assert.ok(detail.activity.some((event) => event.action === "vendors/categories"));
      assert.equal((await admin("vendor-directory")).restaurants.length, before + 1);
    } finally {
      child.kill();
      await new Promise((resolve) => child.once("exit", resolve));
      await rm(directory, { recursive: true, force: true });
    }
  },
);
