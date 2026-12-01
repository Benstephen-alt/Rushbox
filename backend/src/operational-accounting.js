import { postLedger } from "./finance.js";

// Accruals describe fulfilled contractual value and amounts owed. They never
// assert that customer cash was collected or that a bank payout succeeded.
export function operationalAccruals(job, service) {
  if (job.financeSnapshot) return [];
  const completed =
    service === "taxi"
      ? job.status === "TRIP_COMPLETED"
      : service === "package"
        ? job.status === "DELIVERED"
        : job.status === "completed";
  const cancellation =
    service === "taxi" && job.status === "CANCELLED" && job.cancellationFee > 0;
  if (!completed && !cancellation) return [];
  if (
    !["food", "errand"].includes(service) &&
    !["cash", "wallet", "paystack", "flutterwave", "prepaid_wallet"].includes(
      job.paymentMethod,
    )
  )
    return [];
  const amount =
    service === "taxi" ? job.finalFare : service === "package" ? job.finalFee : job.total;
  if (!Number.isSafeInteger(amount) || amount < 0) return [];
  const event = [...(job.events || [])]
    .reverse()
    .find((event) => event.status === job.status);
  const earnedAt = event?.at || job.updatedAt || null;
  const values = {
    environment: job.paymentEnvironment || "legacy",
    source: "CONFIRMED_JOB_ACCRUAL",
    service,
    earnedAt,
    createdAt: earnedAt || new Date().toISOString(),
    recordedAt: new Date().toISOString(),
    companyId: job.compensationPolicy?.companyId || undefined,
    vehicleId: job.compensationPolicy?.vehicleId || undefined,
    ...(service === "taxi"
      ? { rideId: job.id }
      : service === "package"
        ? { packageId: job.id }
        : { orderId: job.id }),
  };
  const entries = completed
    ? [
        {
          operationKey: `${service}:${job.id}:gross-value`,
          kind: "gross_booking_value",
          amount,
          ...values,
        },
      ]
    : [];
  let revenue;
  if (service === "food") {
    if (
      !Number.isSafeInteger(job.subtotal) ||
      job.subtotal < 0 ||
      !Number.isSafeInteger(job.fee) ||
      job.fee < 0 ||
      job.subtotal + job.fee !== amount ||
      !job.vendorId ||
      !Number.isFinite(job.vendorCommissionRate) ||
      job.vendorCommissionRate < 0 ||
      job.vendorCommissionRate > 0.5
    )
      return entries;
    const commission = Math.round(job.subtotal * job.vendorCommissionRate);
    entries.push({
      operationKey: `food:${job.id}:vendor-earning`,
      kind: "vendor_earning",
      vendorId: job.vendorId,
      amount: job.subtotal - commission,
      accrual: true,
      ...values,
    });
    revenue = job.fee + commission;
  } else {
    const company =
      job.compensationPolicy?.category === "COMPANY_FLEET" || job.fleetType === "company";
    const commission = job.commissionRate ?? job.compensationPolicy?.commissionRate;
    if (!company && (!Number.isFinite(commission) || commission < 0 || commission > 0.5))
      return entries;
    revenue = company ? amount : Math.round(amount * commission);
  }
  entries.push({
    operationKey: `${service}:${job.id}:platform-revenue`,
    kind: "platform_revenue",
    amount: revenue,
    accrual: true,
    ...values,
  });
  return entries;
}

export function postOperationalAccruals(state, job, service) {
  for (const { operationKey, ...values } of operationalAccruals(job, service))
    postLedger(state, operationKey, values);
}
