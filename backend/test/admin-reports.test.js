import test from "node:test";
import assert from "node:assert/strict";
import { operationalReports } from "../src/admin-reports.js";

test("admin reports filter event dates and retain historical fleet attribution", () => {
  const financial = {
    rides: [
      {
        id: "trip",
        customerId: "customer",
        driverId: "driver",
        status: "TRIP_COMPLETED",
        createdAt: "2026-10-15T10:00:00Z",
        compensationPolicy: { companyId: "original-fleet" },
      },
    ],
    packages: [],
    ledger: [
      {
        kind: "platform_revenue",
        service: "taxi",
        rideId: "trip",
        amount: 1000,
        createdAt: "2026-10-16T10:00:00Z",
      },
      { kind: "wallet_credit", amount: 5000, createdAt: "2026-10-14T10:00:00Z" },
      { kind: "wallet_capture", amount: 2000, createdAt: "2026-10-17T10:00:00Z" },
    ],
  };
  const result = operationalReports(
    { orders: [] },
    financial,
    [{ id: "customer", name: "Customer", role: "customer" }],
    [{ driverId: "driver", companyId: "new-fleet", category: "COMPANY_FLEET" }],
    "2026-10-16",
    "2026-10-16",
  );
  assert.equal(result.serviceRows.find((row) => row.service === "taxi").requests, 0);
  assert.equal(
    result.revenueRows.find((row) => row.service === "taxi").accruedRevenue,
    1000,
  );
  assert.equal(
    result.fleetRows.find((row) => row.company === "original-fleet").accruedRevenue,
    1000,
  );
  assert.equal(
    result.fleetRows.find((row) => row.company === "new-fleet").accruedRevenue,
    0,
  );
  assert.equal(result.financialSummary.walletLiability, 5000);
  assert.equal(result.financialSummary.cashCollected, 0);
  assert.equal(result.financialSummary.paymentGatewayFees, null);
});
