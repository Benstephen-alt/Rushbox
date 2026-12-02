// Isolated integration fixtures only. Never accepts a production data directory.
import { resolve, join, sep } from "node:path";
import { tmpdir } from "node:os";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { RideStore } from "../../src/ride-store.js";
import { FinancialLedger } from "../../src/financial-ledger.js";
import { FinancialPricing } from "../../src/financial-pricing.js";
import { FinancialOperations } from "../../src/financial-operations.js";
import { initialState } from "../../src/domain.js";
import { pricingFixture } from "./financial-fixture.js";
export function seedServiceFinance(directory) {
  if (
    !resolve(directory)
      .toLowerCase()
      .startsWith((resolve(tmpdir()) + sep).toLowerCase()) ||
    process.env.DATABASE_URL ||
    process.env.RUSHBOX_TEST_POSTGRES_URL
  )
    throw Error(
      "Service fixture seeding requires an isolated temporary SQLite directory",
    );
  const file = join(directory, "state.json");
  const state = existsSync(file)
    ? JSON.parse(readFileSync(file, "utf8"))
    : initialState();
  for (const vendor of state.vendors)
    vendor.location ||= { latitude: 6.4474, longitude: 3.4723 };
  writeFileSync(file, JSON.stringify(state));
  const store = new RideStore(join(directory, "rides.sqlite"));
  try {
    const ledger = new FinancialLedger(store, { environment: "mock" });
    const pricing = new FinancialPricing(ledger);
    pricing.publish("isolated-test-admin", {
      config: pricingFixture(),
      effectiveAt: "now",
      reason: "Publish isolated integration fixture prices",
    });
    new FinancialOperations(ledger, pricing).save("rollout", {
      id: "active",
      status: "ACTIVE",
    });
  } finally {
    store.close();
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  seedServiceFinance(process.argv[2]);
