import { randomUUID } from "node:crypto";

export const financialEnvironment = () => process.env.PAYMENTS_MODE || "legacy";
export const inFinancialEnvironment = (entry, environment = financialEnvironment()) =>
  (entry.environment || "legacy") === environment;

export function walletBalance(state, customerId, environment = financialEnvironment()) {
  const signs = {
    wallet_credit: 1,
    wallet_hold: -1,
    wallet_release: 1,
    wallet_capture: -1,
    wallet_debit: -1,
  };
  return (
    state.ledger
      .filter(
        (entry) =>
          entry.customerId === customerId && inFinancialEnvironment(entry, environment),
      )
      .reduce(
        (sum, entry) => sum + (signs[entry.kind] || 0) * Math.round(entry.amount * 100),
        0,
      ) / 100
  );
}

export function postLedger(state, operationKey, values) {
  if (state.ledger.some((entry) => entry.operationKey === operationKey)) return;
  const booking =
    state.rides?.find((item) => item.id === values.rideId) ||
    state.packages?.find((item) => item.id === values.packageId);
  state.ledger.push({
    id: randomUUID(),
    operationKey,
    environment: booking
      ? booking.paymentEnvironment || "legacy"
      : financialEnvironment(),
    ...values,
    createdAt: new Date().toISOString(),
  });
}
