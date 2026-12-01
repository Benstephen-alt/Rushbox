import test from "node:test";
import assert from "node:assert/strict";
import { RideStore } from "../src/ride-store.js";
import { PartnerEngine } from "../src/partners.js";
import { AdminAssets, decodeAdminUpload } from "../src/admin-assets.js";
import { randomBytes } from "node:crypto";
import { vendorOpen } from "../src/vendor-hours.js";

test("fleet documents are encrypted and cannot be read through public catalog scope", () => {
  const store = new RideStore(":memory:");
  try {
    const encryption = new PartnerEngine(
      store,
      [],
      () => ({ orders: [], drivers: [] }),
      randomBytes(32),
    );
    const assets = new AdminAssets(store.database, encryption);
    const source = "%PDF-1.4 fixture private vehicle document";
    const record = assets.save(
      "FLEET_DOCUMENT",
      "fixture-vehicle",
      "data:application/pdf;base64," + Buffer.from(source).toString("base64"),
      { purpose: "INSURANCE", expiresAt: "2030-01-01" },
    );
    const raw = store.database
      .prepare("SELECT content FROM admin_assets WHERE id=?")
      .get(record.id);
    assert.equal(Buffer.from(raw.content).includes(Buffer.from(source)), false);
    assert.equal(assets.read(record.id, "FLEET_DOCUMENT").bytes.toString(), source);
    assert.throws(() => assets.read(record.id, "VENDOR_IMAGE"), /not found/);
    assert.throws(
      () =>
        decodeAdminUpload(
          "data:image/png;base64," + Buffer.from("not an image file").toString("base64"),
        ),
      /invalid/,
    );
    assert.throws(
      () =>
        decodeAdminUpload(
          "data:application/pdf;base64," + Buffer.from(source).toString("base64"),
        ),
      /Choose/,
    );
  } finally {
    store.close();
  }
});
test("vendor opening hours use Lagos time, handle overnight shifts and respect weekdays", () => {
  const vendor = { hours: { enabled: true, open: "22:00", close: "03:00", days: [1] } };
  assert.equal(vendorOpen(vendor, new Date("2026-10-12T22:00:00Z")), true);
  assert.equal(vendorOpen(vendor, new Date("2026-10-13T01:00:00Z")), true);
  assert.equal(vendorOpen(vendor, new Date("2026-10-13T03:00:00Z")), false);
  assert.equal(vendorOpen(vendor, new Date("2026-10-13T22:00:00Z")), false);
  assert.equal(vendorOpen({ hours: { enabled: false } }), true);
});
