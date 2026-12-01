import { parentPort, workerData } from "node:worker_threads";
import { RideStore } from "../../src/ride-store.js";
import { FinancialLedger } from "../../src/financial-ledger.js";
import { FinancialPricing } from "../../src/financial-pricing.js";
import { FinancialOperations } from "../../src/financial-operations.js";

const store = new RideStore(workerData.database);
const ledger = new FinancialLedger(store);
const operations = new FinancialOperations(ledger, new FinancialPricing(ledger));
const barrier = new Int32Array(workerData.barrier);
parentPort.postMessage({ ready: true });
Atomics.wait(barrier, 0, 0, 10000);
try {
  const result = operations.reserveWithdrawal(
    "driver",
    "DRIVER_AVAILABLE",
    {
      requestId: workerData.requestId,
      amountKobo: 80000,
    },
    { id: "verified-bank", ownerId: "driver", version: 1, status: "VERIFIED" },
  );
  parentPort.postMessage({ success: true, id: result.id });
} catch (error) {
  parentPort.postMessage({ success: false, error: error.message });
} finally {
  store.close();
}
