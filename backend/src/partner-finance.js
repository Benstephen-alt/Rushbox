import { inFinancialEnvironment } from "./finance.js";
export function compensationSnapshot(driver, fallbackCommission) {
  const profile = driver?.fleetProfile;
  if (!profile && driver?.deliveryProfile?.fleetType === "company")
    return {
      category: "COMPANY_FLEET",
      commissionRate: 0,
      payoutPolicy: "MANUAL",
      compensation: { type: "FIXED_PERIOD", amount: 0, share: 0 },
    };
  return profile
    ? structuredClone(profile)
    : {
        category: "INDEPENDENT_PARTNER",
        commissionRate: fallbackCommission,
        payoutPolicy: "MANUAL",
        compensation: { type: "REVENUE_SHARE", share: 1 - fallbackCommission, amount: 0 },
      };
}

export function partnerEarning(policy, fare, fallbackCommission) {
  if (!policy || policy.category !== "COMPANY_FLEET")
    return fare - Math.round(fare * (policy?.commissionRate ?? fallbackCommission));
  if (policy.compensation?.type === "PER_JOB")
    return Math.round(policy.compensation.amount);
  if (policy.compensation?.type === "REVENUE_SHARE")
    return Math.round(fare * policy.compensation.share);
  // Fixed-period compensation is accrued separately by admin with an audited period reference.
  return 0;
}

export function payoutAvailable(ledger, driverId, environment) {
  ledger = ledger.filter((entry) => inFinancialEnvironment(entry, environment));
  return ledger
    .filter((entry) => entry.driverId === driverId)
    .reduce(
      (sum, entry) =>
        sum +
        (["driver_earning", "company_compensation"].includes(entry.kind) &&
        entry.payable !== false &&
        !(
          entry.payable === undefined &&
          entry.kind === "driver_earning" &&
          ledger.some(
            (cash) =>
              cash.kind === "commission_receivable" &&
              ((entry.rideId && cash.rideId === entry.rideId) ||
                (entry.packageId && cash.packageId === entry.packageId)),
          )
        )
          ? entry.amount
          : ["partner_payout", "partner_earning_adjustment_debit"].includes(entry.kind)
            ? -entry.amount
            : 0),
      0,
    );
}
