import test from "node:test";
import assert from "node:assert/strict";
import { Worker } from "node:worker_threads";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RideStore } from "../src/ride-store.js";
import { FinancialLedger } from "../src/financial-ledger.js";
import { FinancialPricing } from "../src/financial-pricing.js";
import { pricingFixture } from "./support/financial-fixture.js";

test(
  "separate concurrent database connections cannot reserve the same cleared earnings",
  { timeout: 20000 },
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "rushbox-finance-concurrency-"));
    const database = join(directory, "finance.sqlite");
    const store = new RideStore(database);
    const workers = [];
    try {
      const ledger = new FinancialLedger(store);
      new FinancialPricing(ledger).publish("admin", {
        config: pricingFixture(),
        effectiveAt: "now",
        reason: "Configure concurrent withdrawal security test",
      });
      ledger.post("cleared-concurrent-earnings", [
        { kind: "PAYMENT_CLEARING", debitKobo: 100000 },
        { kind: "DRIVER_AVAILABLE", owner: "driver", creditKobo: 100000 },
      ]);
      const barrier = new SharedArrayBuffer(4);
      const preparations = [];
      const results = [];
      for (const requestId of ["concurrent-request-0001", "concurrent-request-0002"]) {
        const worker = new Worker(
          new URL("./support/financial-withdraw-worker.js", import.meta.url),
          { workerData: { database, requestId, barrier } },
        );
        workers.push(worker);
        preparations.push(
          new Promise((resolve, reject) => {
            worker.on("message", (message) => {
              if (message.ready) resolve();
            });
            worker.on("error", reject);
          }),
        );
        results.push(
          new Promise((resolve, reject) => {
            worker.on("message", (message) => {
              if (!message.ready) resolve(message);
            });
            worker.on("error", reject);
          }),
        );
      }
      await Promise.all(preparations);
      Atomics.store(new Int32Array(barrier), 0, 1);
      Atomics.notify(new Int32Array(barrier), 0, 2);
      const completed = await Promise.all(results);
      assert.equal(completed.filter((result) => result.success).length, 1);
      assert.match(
        completed.find((result) => !result.success).error,
        /Insufficient cleared balance/,
      );
      assert.equal(ledger.balance("DRIVER_AVAILABLE", "driver"), 19000);
      assert.equal(
        ledger.journals().filter((row) => row.reference.startsWith("withdraw-reserve:"))
          .length,
        1,
      );
      assert.equal(
        store.database
          .prepare(
            "SELECT count(*) AS count FROM finance_records WHERE collection='withdrawals'",
          )
          .get().count,
        1,
      );
    } finally {
      await Promise.all(workers.map((worker) => worker.terminate()));
      store.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);
