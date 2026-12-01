import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { arrivalEstimate, currentApproach } from "../../frontend/ui.js";
import { RideEngine } from "../src/ride-engine.js";
import { PackageEngine } from "../src/package-engine.js";

test("arrival UI never presents stale GPS or route ETA as live", () => {
  const now = Date.now();
  const route = { calculatedAt: now, durationSeconds: 180, distanceMetres: 1300 };
  assert.match(arrivalEstimate(route, { updatedAt: now }), /Live road estimate/);
  assert.match(
    arrivalEstimate(route, { updatedAt: now - 121000 }),
    /Waiting for live location/,
  );
  assert.doesNotMatch(
    arrivalEstimate(route, { updatedAt: now - 121000 }),
    /Live road estimate/,
  );
  assert.match(
    arrivalEstimate({ ...route, calculatedAt: now - 61000 }, { updatedAt: now }),
    /Updating arrival estimate/,
  );
  assert.match(
    arrivalEstimate(route, { updatedAt: now, demo: true }),
    /Waiting for live location/,
  );
});

test("starting a trip suppresses the previous pickup ETA until the destination route refreshes", () => {
  const now = Date.now();
  const trip = {
    status: "TRIP_STARTED",
    timestamps: { TRIP_STARTED: new Date(now).toISOString() },
    approach: { calculatedAt: now - 1000, durationSeconds: 60 },
  };
  assert.equal(currentApproach(trip), null);
  trip.approach = { calculatedAt: now + 1000, durationSeconds: 1200 };
  assert.equal(currentApproach(trip).durationSeconds, 1200);
});

test("customer display names are available only to an assigned partner after acceptance", () => {
  const user = { id: "partner", role: "partner", driverId: "driver" };
  const dependencies = {
    deliveryState: () => ({ drivers: [] }),
    customerProfile: () => ({ name: "Fixture customer" }),
  };
  const ride = {
    id: "ride",
    customerId: "customer",
    driverId: "driver",
    status: "SEARCHING_DRIVER",
    events: [],
    estimatedFare: 1000,
    commissionRate: 0.15,
  };
  assert.equal(
    RideEngine.prototype.visibleRide.call(dependencies, ride, user).customer,
    undefined,
  );
  ride.status = "DRIVER_ASSIGNED";
  assert.equal(
    RideEngine.prototype.visibleRide.call(dependencies, ride, user).customer.name,
    "Fixture customer",
  );
  assert.equal(
    RideEngine.prototype.visibleRide.call(dependencies, ride, {
      ...user,
      driverId: "other",
    }).customer,
    undefined,
  );
  ride.status = "TRIP_COMPLETED";
  assert.equal(
    RideEngine.prototype.visibleRide.call(dependencies, ride, user).customer,
    undefined,
  );
  const delivery = {
    ...ride,
    riderId: "driver",
    status: "SEARCHING_RIDER",
    package: {},
    estimatedFee: 1000,
  };
  assert.equal(
    PackageEngine.prototype.visible.call(dependencies, delivery, user).customer,
    undefined,
  );
  delivery.status = "RIDER_ASSIGNED";
  delivery.timestamps = { RIDER_ASSIGNED: new Date().toISOString() };
  assert.equal(
    PackageEngine.prototype.visible.call(dependencies, delivery, user).customer.name,
    "Fixture customer",
  );
});

test("earnings reports count earnings and compensation, not gross cash collections", () => {
  const source = readFileSync(
    new URL("../../frontend/partner-workspace.js", import.meta.url),
    "utf8",
  )
    .replace(/^import[\s\S]*?;\r?\n/gm, "")
    .replaceAll("export ", "");
  const context = { Date };
  runInNewContext(`${source}\nglobalThis.report = partnerEarnings;`, context);
  const now = new Date(2026, 9, 21, 12);
  const at = new Date(2026, 9, 21, 10).toISOString();
  const report = context.report(
    [
      { kind: "driver_earning", amount: 800, createdAt: at },
      { kind: "company_compensation", amount: 300, createdAt: at },
      { kind: "cash_collected", amount: 4000, createdAt: at },
      { kind: "commission_receivable", amount: 200, createdAt: at },
      { kind: "commission_settled", amount: 50, createdAt: at },
      { kind: "partner_payout", amount: 500, createdAt: at },
    ],
    now,
  );
  assert.equal(report.today, 1100);
  assert.equal(report.week, 1100);
  assert.equal(report.cash, 4000);
  assert.equal(report.outstanding, 150);
  assert.equal(report.daily.at(-1).amount, 1100);
});

test("bottom sheet supports accessible snap positions and releases map drag lock", () => {
  const source = readFileSync(
    new URL("../../frontend/bottom-sheet.js", import.meta.url),
    "utf8",
  ).replaceAll("export ", "");
  const attributes = {};
  const properties = {};
  const screen = {
    style: {
      setProperty: (key, value) => {
        properties[key] = value;
      },
    },
  };
  const sheet = {
    dataset: {},
    style: screen.style,
    classList: { add() {}, remove() {} },
  };
  const handle = {
    id: "fixture-sheet",
    dataset: {},
    parentElement: sheet,
    closest: () => screen,
    setAttribute: (key, value) => {
      attributes[key] = value;
    },
    setPointerCapture() {},
  };
  const context = {
    window: { addEventListener() {}, dispatchEvent() {} },
    document: { body: { dataset: {} }, documentElement: { style: screen.style } },
    history: {
      state: {},
      pushState(value) {
        this.state = value;
      },
    },
    location: { href: "https://fixture.invalid/#service/taxi" },
    innerHeight: 800,
    Event: class {},
  };
  runInNewContext(`${source}\nglobalThis.bind = bindBottomSheet;`, context);
  context.bind(handle, { initial: 34 });
  handle.onkeydown({ key: "ArrowUp", preventDefault() {} });
  assert.equal(properties["--sheet-height"], "48svh");
  handle.onkeydown({ key: "ArrowUp", preventDefault() {} });
  assert.equal(properties["--sheet-height"], "82svh");
  handle.onpointerdown({ clientY: 500, pointerId: 1, stopPropagation() {} });
  handle.onpointermove({ clientY: 780, stopPropagation() {} });
  handle.onpointercancel();
  assert.equal(properties["--sheet-height"], "48svh");
  assert.equal(context.document.body.dataset.rideSheetDragging, undefined);
  handle.onkeydown({ key: "Escape", preventDefault() {} });
  assert.equal(properties["--sheet-height"], "26svh");
  assert.equal(attributes["aria-expanded"], "false");
});
