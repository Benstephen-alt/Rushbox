import { packageClosed } from "./package-rules.js";

export function operationalReports(
  delivery,
  financial,
  accounts,
  members,
  from = "0000-01-01",
  to = "9999-12-31",
) {
  const within = (value) => {
    const day = String(value || "").slice(0, 10);
    return /^\d{4}-\d{2}-\d{2}$/.test(day) && day >= from && day <= to;
  };
  const names = new Map(accounts.map((account) => [account.id, account.name]));
  const allJobs = [
    ...financial.rides.map((job) => ({
      job,
      service: "taxi",
      complete: job.status === "TRIP_COMPLETED",
      cancelled: job.status === "CANCELLED",
      closed: ["TRIP_COMPLETED", "CANCELLED"].includes(job.status),
      driverId: job.driverId,
    })),
    ...financial.packages.map((job) => ({
      job,
      service: "package",
      complete: job.status === "DELIVERED",
      cancelled: job.status === "CANCELLED",
      closed: packageClosed(job),
      driverId: job.riderId,
    })),
    ...delivery.orders.map((job) => ({
      job,
      service: job.type,
      complete: job.status === "completed",
      cancelled: job.status === "cancelled",
      closed: ["completed", "cancelled"].includes(job.status),
      driverId: job.driverId,
    })),
  ];
  const jobs = allJobs.filter(({ job }) => within(job.createdAt));
  const jobsById = new Map(allJobs.map((item) => [item.job.id, item.job]));
  const companyFor = (entry) =>
    entry.companyId ||
    jobsById.get(entry.rideId || entry.packageId || entry.orderId || entry.reference)
      ?.compensationPolicy?.companyId;
  const ledger = financial.ledger.filter((entry) => within(entry.createdAt || entry.at));
  const serviceRows = ["taxi", "package", "food", "errand"].map((service) => {
    const selected = jobs.filter((item) => item.service === service);
    const times = selected
      .filter((item) => item.complete)
      .map(({ job }) => {
        const event = [...(job.events || [])]
          .reverse()
          .find((event) => event.status === job.status);
        const end = Date.parse(event?.at || job.updatedAt);
        const start = Date.parse(
          job.timestamps?.TRIP_STARTED ||
            job.timestamps?.PACKAGE_PICKED_UP ||
            job.createdAt,
        );
        return Number.isFinite(end) && Number.isFinite(start) && end >= start
          ? (end - start) / 60000
          : null;
      })
      .filter((value) => value !== null);
    return {
      id: service,
      service,
      requests: selected.length,
      completed: selected.filter((item) => item.complete).length,
      cancelled: selected.filter((item) => item.cancelled).length,
      active: selected.filter((item) => !item.closed).length,
      averageFulfilmentMinutes: times.length
        ? Math.round((times.reduce((sum, value) => sum + value, 0) / times.length) * 10) /
          10
        : null,
      timingSamples: times.length,
    };
  });
  const partnerRows = members.map((member) => {
    let offered = 0;
    let accepted = 0;
    for (const { job, service } of jobs) {
      if (!["taxi", "package"].includes(service) || job.paymentMethod === "legacy")
        continue;
      for (const event of job.events || []) {
        if (
          (event.action === "OFFERED" && event.driverId === member.driverId) ||
          (event.action === "RIDER_OFFERED" && event.riderId === member.driverId)
        )
          offered++;
        if (
          event.actor === member.userId &&
          ["DRIVER_ASSIGNED", "RIDER_ASSIGNED"].includes(event.status) &&
          event.action !== "OFFERED" &&
          event.action !== "RIDER_OFFERED"
        )
          accepted++;
      }
    }
    return {
      id: member.driverId,
      name: member.name || names.get(member.userId),
      category: member.category,
      offered,
      accepted,
      acceptancePercent: offered ? Math.round((accepted / offered) * 1000) / 10 : null,
      completed: jobs.filter((item) => item.driverId === member.driverId && item.complete)
        .length,
    };
  });
  const revenueRows = ["taxi", "package", "food", "errand"].map((service) => {
    const entries = ledger.filter((entry) => entry.service === service);
    const sum = (kind) =>
      entries
        .filter((entry) => entry.kind === kind)
        .reduce((sum, entry) => sum + entry.amount, 0);
    return {
      id: service,
      service,
      fulfilledValue: sum("gross_booking_value"),
      accruedRevenue: sum("platform_revenue"),
    };
  });
  const customerRows = accounts
    .filter((account) => account.role !== "admin")
    .map((account) => {
      const selected = jobs.filter((item) => item.job.customerId === account.id);
      return {
        id: account.id,
        name: account.name,
        requests: selected.length,
        completed: selected.filter((item) => item.complete).length,
        cancelled: selected.filter((item) => item.cancelled).length,
      };
    });
  const companies = [
    ...new Set(
      [
        ...members.map((member) => member.companyId),
        ...allJobs.map((item) => item.job.compensationPolicy?.companyId),
        ...ledger.map(companyFor),
      ].filter(Boolean),
    ),
  ];
  const fleetRows = companies.map((companyId) => {
    const sum = (kind) =>
      ledger
        .filter((entry) => companyFor(entry) === companyId && entry.kind === kind)
        .reduce((sum, entry) => sum + entry.amount, 0);
    return {
      id: companyId,
      company: companyId,
      completed: jobs.filter(
        (item) => item.job.compensationPolicy?.companyId === companyId && item.complete,
      ).length,
      accruedRevenue: sum("platform_revenue"),
      postedVehicleCosts: sum("company_operating_cost"),
      fixedCompensation: sum("company_compensation"),
      jobCompensation: sum("driver_earning"),
    };
  });
  const asOf = financial.ledger.filter(
    (entry) => String(entry.createdAt || entry.at || "").slice(0, 10) <= to,
  );
  const sum = (kinds) =>
    asOf
      .filter((entry) => kinds.includes(entry.kind))
      .reduce((sum, entry) => sum + entry.amount, 0);
  const financialSummary = {
    walletLiability: sum(["wallet_credit"]) - sum(["wallet_debit", "wallet_capture"]),
    reservedWalletFunds: sum(["wallet_hold"]) - sum(["wallet_release"]),
    cashUncollected: sum(["cash_due"]) - sum(["cash_collected"]),
    cashCollected: sum(["cash_collected"]),
    outstandingRemittance:
      sum(["commission_receivable", "company_cash_receivable"]) -
      sum(["commission_settled", "company_cash_settled"]),
    refundsInPeriod: ledger
      .filter((entry) => entry.source === "REFUND" && entry.kind === "wallet_credit")
      .reduce((sum, entry) => sum + entry.amount, 0),
    paymentGatewayFees: null,
  };
  return {
    serviceRows,
    partnerRows,
    revenueRows,
    customerRows,
    fleetRows,
    financialSummary,
    from,
    to,
  };
}
