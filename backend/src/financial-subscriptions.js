import { financialError, kobo } from "./financial-ledger.js";

const WEEK = 7 * 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;

export class FinancialSubscriptions {
  constructor(operations) {
    this.operations = operations;
    this.ledger = operations.ledger;
    this.pricing = operations.pricing;
  }
  ensure(ownerId, group, { companyFleet = false } = {}) {
    if (!["taxi", "rider"].includes(group))
      throw financialError("Invalid subscription service");
    if (group === "rider" && companyFleet)
      return { status: "EXEMPT", allowedNewJobs: true };
    return this.ledger.atomic(() => {
      const rules = this.pricing.require();
      let configuration = rules.config.subscriptions[group];
      if (!configuration.enabled) return { status: "DISABLED", allowedNewJobs: true };
      const history = this.operations
        .list("subscriptions", ownerId)
        .filter((row) => row.group === group)
        .sort((a, b) => b.startAt - a.startAt);
      const last = history[0];
      const now = this.ledger.now();
      if (last && now < last.endAt) return this.status(last);
      // Unpaid periods remain collectible; no new job can evade an old invoice.
      if (
        history.some(
          (row) =>
            !["PAID", "WAIVED"].includes(row.paymentStatus) && now > row.graceUntil,
        )
      )
        return this.status(
          history.find(
            (row) =>
              !["PAID", "WAIVED"].includes(row.paymentStatus) && now > row.graceUntil,
          ),
        );
      const startAt = last ? last.endAt : now;
      const periodPricing = this.pricing.current(startAt) || rules;
      configuration = periodPricing.config.subscriptions[group];
      const id = `${ownerId}:${group}:${startAt}`;
      const period = this.operations.save("subscriptions", {
        id,
        ownerId,
        group,
        startAt,
        endAt: startAt + WEEK,
        dueAt: startAt,
        graceUntil: startAt + configuration.graceHours * HOUR,
        amountKobo: configuration.amountKobo,
        pricingId: periodPricing.id,
        enforcement: configuration.enforcement,
        reminderHours: configuration.reminderHours,
        paymentStatus: configuration.amountKobo === 0 ? "WAIVED" : "UNPAID",
      });
      if (period.amountKobo)
        this.ledger.post(
          `subscription-invoice:${id}`,
          [
            {
              kind: "SUBSCRIPTION_RECEIVABLE",
              owner: ownerId,
              debitKobo: period.amountKobo,
            },
            { kind: "SUBSCRIPTION_DEFERRED", owner: id, creditKobo: period.amountKobo },
          ],
          { subscriptionId: id, pricingId: periodPricing.id, group },
        );
      return this.status(period);
    });
  }
  status(period) {
    const now = this.ledger.now();
    const paid = ["PAID", "WAIVED"].includes(period.paymentStatus);
    const overdue = !paid && now > period.graceUntil;
    const status =
      period.paymentStatus === "WAIVED"
        ? "WAIVED"
        : !paid
          ? overdue
            ? "OVERDUE"
            : "GRACE_PERIOD"
          : now >= period.endAt - period.reminderHours * HOUR
            ? "DUE_SOON"
            : "ACTIVE";
    return {
      ...period,
      status,
      allowedNewJobs: !overdue || !period.enforcement,
      reminderDue: paid && now >= period.endAt - period.reminderHours * HOUR,
    };
  }
  payFromEarnings(ownerId, id) {
    // Authentication and explicit deduction consent must be checked by the API.
    return this.ledger.atomic(() => {
      const period = this.operations.get("subscriptions", id);
      if (!period || period.ownerId !== ownerId)
        throw financialError("Subscription not found", 404);
      if (period.paymentStatus === "PAID") return this.status(period);
      if (period.paymentStatus !== "UNPAID")
        throw financialError("Subscription cannot be charged", 409);
      kobo(period.amountKobo, { positive: true });
      this.ledger.post(
        `subscription-paid:${id}`,
        [
          {
            kind: period.group === "taxi" ? "DRIVER_AVAILABLE" : "RIDER_AVAILABLE",
            owner: ownerId,
            debitKobo: period.amountKobo,
          },
          {
            kind: "SUBSCRIPTION_RECEIVABLE",
            owner: ownerId,
            creditKobo: period.amountKobo,
          },
          { kind: "SUBSCRIPTION_DEFERRED", owner: id, debitKobo: period.amountKobo },
          { kind: "SUBSCRIPTION_REVENUE", creditKobo: period.amountKobo },
        ],
        { subscriptionId: id, method: "EARNINGS" },
      );
      return this.status(
        this.operations.save("subscriptions", {
          ...period,
          paymentStatus: "PAID",
          paidAt: this.ledger.now(),
          method: "EARNINGS",
        }),
      );
    });
  }
  payVerified(payment) {
    const period = this.operations.get("subscriptions", payment.payload.subscriptionId);
    if (
      !period ||
      period.ownerId !== payment.customerId ||
      period.amountKobo !== payment.amountMinor
    )
      throw financialError("Subscription payment requires reconciliation", 409);
    const alreadyPaid = period.paymentStatus !== "UNPAID";
    const lines = [{ kind: "PAYMENT_CLEARING", debitKobo: payment.amountMinor }];
    if (alreadyPaid) {
      lines.push({
        kind: "REFUND_PAYABLE",
        owner: payment.id,
        creditKobo: payment.amountMinor,
      });
      payment.refundDueMinor = payment.amountMinor;
      payment.status = "REFUND_DUE";
    } else {
      lines.push(
        {
          kind: "SUBSCRIPTION_RECEIVABLE",
          owner: period.ownerId,
          creditKobo: period.amountKobo,
        },
        { kind: "SUBSCRIPTION_DEFERRED", owner: period.id, debitKobo: period.amountKobo },
        { kind: "SUBSCRIPTION_REVENUE", creditKobo: period.amountKobo },
      );
    }
    this.ledger.post(`subscription-provider:${payment.id}`, lines, {
      subscriptionId: period.id,
      paymentId: payment.id,
    });
    if (!alreadyPaid)
      this.operations.save("subscriptions", {
        ...period,
        paymentStatus: "PAID",
        paidAt: this.ledger.now(),
        method: (payment.provider || "flutterwave").toUpperCase(),
        paymentId: payment.id,
      });
  }
  review(actorId, id, { action, reason, graceUntil }) {
    return this.ledger.atomic(() => {
      const previous = this.operations.get("subscriptions", id);
      if (!previous || previous.paymentStatus !== "UNPAID")
        throw financialError("Unpaid subscription not found", 404);
      let next;
      if (action === "WAIVE") {
        if (previous.amountKobo)
          this.ledger.post(
            `subscription-waiver:${id}`,
            [
              {
                kind: "SUBSCRIPTION_DEFERRED",
                owner: id,
                debitKobo: previous.amountKobo,
              },
              {
                kind: "SUBSCRIPTION_RECEIVABLE",
                owner: previous.ownerId,
                creditKobo: previous.amountKobo,
              },
            ],
            { subscriptionId: id, actorId },
          );
        next = { ...previous, paymentStatus: "WAIVED" };
      } else if (
        action === "EXTEND" &&
        Number.isSafeInteger(graceUntil) &&
        graceUntil > Math.max(previous.graceUntil, this.ledger.now())
      ) {
        next = { ...previous, graceUntil };
      } else throw financialError("Choose a waiver or a later deadline");
      this.ledger.audit(actorId, `SUBSCRIPTION_${action}`, id, previous, next, reason);
      return this.status(this.operations.save("subscriptions", next));
    });
  }
}
