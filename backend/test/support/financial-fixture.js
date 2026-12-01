import { RideStore } from "../../src/ride-store.js";
import { FinancialLedger } from "../../src/financial-ledger.js";
export function financialFixture(t) {
  const store = new RideStore(":memory:");
  t.after(() => store.close());
  const ledger = new FinancialLedger(store);
  return { store, ledger };
}
export const pricingFixture = () => {
  const charge = {
    enabled: true,
    type: "fixed",
    fixedKobo: 20000,
    rateBps: 0,
    minKobo: 0,
    maxKobo: null,
  };
  const subscription = {
    enabled: true,
    amountKobo: 100000,
    enforcement: true,
    graceHours: 24,
    reminderHours: 24,
  };
  return {
    currency: "NGN",
    enabled: true,
    taxi: { ...charge },
    package: { ...charge },
    errand: { ...charge },
    food: {
      enabled: true,
      serviceRateBps: 500,
      restaurantCommissionBps: 0,
      bandPriceKobo: 150000,
      maxDistanceMetres: 50000,
      deliveryServiceCharge: { ...charge, enabled: false },
    },
    subscriptions: {
      taxi: { ...subscription },
      rider: { ...subscription, amountKobo: 50000 },
    },
    withdrawal: {
      enabled: true,
      mode: "MANUAL",
      minKobo: 10000,
      maxKobo: 1000000,
      feeKobo: 1000,
      dailyLimitKobo: 2000000,
    },
    cash: { enabled: true, blockWithdrawalsForDebt: true },
  };
};
