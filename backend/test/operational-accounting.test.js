import test from "node:test";
import assert from "node:assert/strict";
import {
  postOperationalAccruals,
  operationalAccruals,
} from "../src/operational-accounting.js";
import { walletBalance } from "../src/finance.js";

test("food accruals record vendor payables and platform revenue without inventing customer payments", () => {
  const state = { ledger: [] };
  const job = {
    id: "food-fixture",
    status: "completed",
    subtotal: 10000,
    fee: 2000,
    total: 12000,
    vendorId: "v1",
    vendorCommissionRate: 0.1,
    events: [{ status: "completed", at: "2026-10-16T10:00:00Z" }],
  };
  postOperationalAccruals(state, job, "food");
  postOperationalAccruals(state, job, "food");
  assert.equal(state.ledger.length, 3);
  assert.equal(
    state.ledger.find((entry) => entry.kind === "vendor_earning").amount,
    9000,
  );
  assert.equal(
    state.ledger.find((entry) => entry.kind === "platform_revenue").amount,
    3000,
  );
  assert.equal(
    state.ledger.find((entry) => entry.kind === "gross_booking_value").amount,
    12000,
  );
  assert.equal(
    state.ledger.some((entry) =>
      ["wallet_capture", "cash_collected", "vendor_payout"].includes(entry.kind),
    ),
    false,
  );
  assert.equal(walletBalance(state, "customer-fixture"), 0);
  const legacy = { ...job, vendorCommissionRate: undefined };
  assert.deepEqual(
    operationalAccruals(legacy, "food").map((entry) => entry.kind),
    ["gross_booking_value"],
  );
});
test("legacy unrecorded trips never generate revenues and company cash accruals are distinct from receipts", () => {
  const trip = {
    id: "taxi-fixture",
    status: "TRIP_COMPLETED",
    paymentMethod: "cash",
    finalFare: 5000,
    commissionRate: 0.15,
    compensationPolicy: {
      category: "COMPANY_FLEET",
      companyId: "company-fixture",
      vehicleId: "vehicle-fixture",
    },
  };
  const entries = operationalAccruals(trip, "taxi");
  assert.equal(entries.find((entry) => entry.kind === "platform_revenue").amount, 5000);
  assert.equal(entries[0].vehicleId, "vehicle-fixture");
  assert.equal(
    entries.some((entry) => entry.kind === "cash_collected"),
    false,
  );
  assert.deepEqual(operationalAccruals({ ...trip, paymentMethod: "legacy" }, "taxi"), []);
});
