import { createHash, randomUUID, scryptSync, timingSafeEqual } from "node:crypto";
import {
  financialError,
  kobo,
  nairaToKobo,
  canonical,
  basisPoints,
} from "./financial-ledger.js";
import { allocateRefund } from "./financial-pricing.js";
import { FinancialOperations } from "./financial-operations.js";
import { FinancialSubscriptions } from "./financial-subscriptions.js";
import { FinancialQuotes } from "./financial-quotes.js";
import { walletBalance } from "./finance.js";
import { payoutAvailable } from "./partner-finance.js";
import { quoteService } from "./services.js";
import { drivingRoute, coordinates } from "./ride-providers.js";

export class FinancialRuntime extends FinancialOperations {
  constructor(
    ledger,
    pricing,
    { store, getState, accounts, partners, payments, route = drivingRoute },
  ) {
    super(ledger, pricing);
    Object.assign(this, { store, getState, accounts, partners, payments, route });
    this.subscriptions = new FinancialSubscriptions(this);
    this.quotes = new FinancialQuotes(this, { route });
    this.livePayoutsApproved =
      (process.env.FINANCE_PAYOUT_PROVIDER === "manual_bank" &&
        process.env.FINANCE_MANUAL_PAYOUTS_APPROVED === "true") ||
      (process.env.FINANCE_PAYOUT_PROVIDER === "paystack" &&
        process.env.PAYSTACK_TRANSFERS_ENABLED === "true" &&
        process.env.PAYSTACK_LIVE_TRANSFERS_ENABLED === "true");
  }
  active() {
    return this.get("rollout", "active")?.status === "ACTIVE";
  }
  requireFulfillmentPayment(order) {
    if (
      !order ||
      !["food", "errand"].includes(order.type) ||
      order.paymentWorkflowVersion !== 3
    )
      return;
    const payment = this.payments.get(order.paymentId);
    if (!order.paymentSecured || !payment?.paidAt || payment.status !== "PAID")
      throw financialError(
        "Verified full payment is required before this order can be fulfilled",
        409,
      );
  }
  activationSnapshot() {
    if (this.active()) return null;
    try {
      return this.migrationSnapshot();
    } catch (error) {
      return {
        accounts: [],
        blockers: [error.message],
        requiresIndividualReconciliation: true,
      };
    }
  }
  requireActive() {
    if (!this.active())
      throw financialError(
        "Finance activation requires reconciled opening balances and administrator approval",
        409,
      );
  }
  reauthenticate(user, password) {
    const key = `reauth:${user.id}:${Math.floor(this.ledger.now() / 60000)}`;
    const attempts = this.get("security", key) || { id: key, count: 0 };
    if (attempts.count >= 5)
      throw financialError(
        "Too many financial authorization attempts. Wait a minute",
        429,
      );
    this.save("security", { ...attempts, count: attempts.count + 1 });
    const account = this.accounts.find((item) => item.id === user.id);
    if (
      !account ||
      typeof password !== "string" ||
      password.length > 200 ||
      !timingSafeEqual(
        scryptSync(password, account.salt, 64),
        Buffer.from(account.passwordHash, "hex"),
      )
    )
      throw financialError("Your current password is incorrect", 403);
  }
  member(user, restaurantId = null) {
    if (restaurantId !== null) {
      const restaurant = this.getState().vendors.find(
        (vendor) =>
          vendor.ownerUserId === user.id &&
          vendor.active !== false &&
          (restaurantId === "owned" || vendor.id === restaurantId),
      );
      if (!restaurant)
        throw financialError("Restaurant settlement access is not authorized", 403);
      return {
        userId: user.id,
        restaurantId: restaurant.id,
        services: ["RESTAURANT"],
        status: "ACTIVE",
        category: "INDEPENDENT_PARTNER",
      };
    }
    const member =
      this.partners.membership(user.id) ||
      (this.getState().vendors.some(
        (vendor) => vendor.ownerUserId === user.id && vendor.active !== false,
      )
        ? {
            userId: user.id,
            restaurantId: this.getState().vendors.find(
              (vendor) => vendor.ownerUserId === user.id && vendor.active !== false,
            ).id,
            services: ["RESTAURANT"],
            status: "ACTIVE",
            category: "INDEPENDENT_PARTNER",
          }
        : null);
    if (!member || !["ACTIVE", "SUSPENDED", "INACTIVE"].includes(member.status))
      throw financialError("Approved partner account required", 403);
    return member;
  }
  migrationSnapshot() {
    const state = this.store.read();
    const rows = state.ledger.filter(
      (row) => (row.environment || "legacy") === this.ledger.environment,
    );
    const accounts = [];
    for (const owner of new Set(rows.map((row) => row.customerId).filter(Boolean))) {
      const value = walletBalance(state, owner, this.ledger.environment);
      if (value < 0)
        throw financialError(
          "Historical wallet debt requires individual reconciliation",
          409,
        );
      if (value)
        accounts.push({ kind: "CUSTOMER_WALLET", owner, amountKobo: nairaToKobo(value) });
    }
    for (const member of this.partners.documents("partner_memberships")) {
      const value = payoutAvailable(rows, member.driverId, this.ledger.environment);
      if (value < 0)
        throw financialError(
          "Historical partner debt requires individual reconciliation",
          409,
        );
      if (value)
        accounts.push({
          kind: member.services.includes("TAXI_DRIVER")
            ? "DRIVER_AVAILABLE"
            : "RIDER_AVAILABLE",
          owner: member.userId,
          amountKobo: nairaToKobo(value),
        });
    }
    for (const vendor of this.getState().vendors) {
      const value = rows
        .filter((row) => row.vendorId === vendor.id)
        .reduce(
          (sum, row) =>
            sum +
            (row.kind === "vendor_earning"
              ? nairaToKobo(row.amount)
              : row.kind === "vendor_payout"
                ? -nairaToKobo(row.amount)
                : 0),
          0,
        );
      if (value < 0)
        throw financialError(
          "Historical restaurant debt requires individual reconciliation",
          409,
        );
      if (value)
        accounts.push({
          kind: "RESTAURANT_AVAILABLE",
          owner: vendor.id,
          amountKobo: value,
        });
    }
    for (const member of this.partners.documents("partner_memberships")) {
      const amountKobo = rows
        .filter((row) => row.driverId === member.driverId)
        .reduce(
          (sum, row) =>
            sum +
            (["commission_receivable", "company_cash_receivable"].includes(row.kind)
              ? nairaToKobo(row.amount)
              : ["commission_settled", "company_cash_settled"].includes(row.kind)
                ? -nairaToKobo(row.amount)
                : 0),
          0,
        );
      if (amountKobo > 0)
        accounts.push({
          kind: "CASH_CHARGE_RECEIVABLE",
          owner: member.userId,
          amountKobo,
          debit: true,
        });
    }
    const blockers = [];
    if (
      this.db
        .prepare(
          "SELECT document FROM admin_records WHERE collection='financial-requests'",
        )
        .all()
        .some((row) =>
          ["PENDING", "APPROVED", "PROCESSING"].includes(JSON.parse(row.document).status),
        )
    )
      blockers.push("Resolve pending legacy finance approvals before cutover");
    if (
      state.rides.some(
        (row) => row.customerId && !["CANCELLED", "TRIP_COMPLETED"].includes(row.status),
      ) ||
      state.packages.some(
        (row) =>
          row.customerId &&
          !["CANCELLED", "DELIVERED", "FAILED_DELIVERY"].includes(row.status),
      ) ||
      this.getState().orders.some(
        (row) => row.customerId && !["completed", "cancelled"].includes(row.status),
      )
    )
      blockers.push("Finish or cancel active customer bookings before cutover");
    if (
      this.payments
        .all()
        .some(
          (row) =>
            row.environment === this.ledger.environment &&
            ([
              "PENDING",
              "INITIALIZING",
              "REFUND_PENDING",
              "REFUND_REQUESTING",
              "ADJUSTMENT_DUE",
              "REVERSAL_REVIEW",
            ].includes(row.status) ||
              (row.purpose === "checkout" && row.status === "PAID" && !row.orderId)),
        )
    )
      blockers.push(
        "Reconcile pending, unbound paid and disputed payment intents before cutover",
      );
    const fingerprint = createHash("sha256")
      .update(canonical({ rows, accounts, blockers }))
      .digest("hex");
    return { fingerprint, accounts, blockers };
  }
  proposeActivation(actor, { reason, evidenceReference }) {
    if (this.active()) throw financialError("Finance is already activated", 409);
    this.pricing.require();
    if (typeof evidenceReference !== "string" || evidenceReference.trim().length < 10)
      throw financialError("Opening-balance reconciliation evidence is required");
    return this.ledger.atomic(() => {
      const snapshot = this.migrationSnapshot();
      if (snapshot.blockers.length)
        throw financialError(snapshot.blockers.join(". "), 409);
      const proposal = {
        id: randomUUID(),
        ...snapshot,
        proposedBy: actor,
        evidenceReference,
        status: "PENDING",
        createdAt: this.ledger.now(),
      };
      this.ledger.audit(
        actor,
        "FINANCE_ACTIVATION_PROPOSED",
        proposal.id,
        null,
        proposal,
        reason,
      );
      return this.save("activations", proposal);
    });
  }
  approveActivation(actor, { id, reason }) {
    return this.ledger.atomic(() => {
      if (this.active()) throw financialError("Finance is already activated", 409);
      const proposal = this.get("activations", id);
      if (!proposal || proposal.status !== "PENDING")
        throw financialError("Select a pending finance activation proposal", 403);
      const current = this.migrationSnapshot();
      if (current.blockers.length || current.fingerprint !== proposal.fingerprint)
        throw financialError(
          "Financial records changed. Reconcile and propose again",
          409,
        );
      for (const [index, row] of proposal.accounts.entries())
        this.ledger.post(
          `opening:${id}:${index}`,
          [
            {
              kind: "RECONCILIATION_SUSPENSE",
              ...(row.debit
                ? { creditKobo: row.amountKobo }
                : { debitKobo: row.amountKobo }),
            },
            {
              kind: row.kind,
              owner: row.owner,
              ...(row.debit
                ? { debitKobo: row.amountKobo }
                : { creditKobo: row.amountKobo }),
            },
          ],
          {
            proposalId: id,
            evidenceReference: proposal.evidenceReference,
            approvedBy: actor,
          },
        );
      this.ledger.audit(actor, "FINANCE_ACTIVATED", id, proposal, current, reason);
      this.save("activations", { ...proposal, status: "APPROVED", approvedBy: actor });
      return this.save("rollout", {
        id: "active",
        status: "ACTIVE",
        activatedAt: this.ledger.now(),
        proposalId: id,
      });
    });
  }
  canReceive(driver, service) {
    if (!this.active()) return true;
    if (!driver.userId) return false;
    const member = this.partners.membership(driver.userId);
    if (!member || member.status !== "ACTIVE") return false;
    return this.subscriptions.ensure(
      member.userId,
      service === "taxi" ? "taxi" : "rider",
      { companyFleet: member.category === "COMPANY_FLEET" },
    ).allowedNewJobs;
  }
  taxiQuote(quote, fares) {
    if (!this.active()) return;
    for (const category of quote.categories) {
      const partnerFareKobo =
        nairaToKobo(category.total) - nairaToKobo(fares[category.id].bookingFee);
      category.financeSnapshot = this.pricing.quote("taxi", { partnerFareKobo });
      category.total = category.financeSnapshot.totalKobo / 100;
      category.breakdown = {
        subtotal: partnerFareKobo / 100,
        deliveryFee: 0,
        serviceFee: category.financeSnapshot.platformKobo / 100,
        total: category.total,
      };
      category.walletReserve = Math.max(
        category.total + category.policy.maximumWaitingFee,
        category.policy.cancellationFee,
      );
    }
  }
  packageQuote(quote) {
    if (!this.active()) return;
    quote.financeSnapshot = this.pricing.quote("package", {
      partnerFareKobo: nairaToKobo(quote.total) - nairaToKobo(quote.breakdown.serviceFee),
    });
    quote.total = quote.financeSnapshot.totalKobo / 100;
    quote.breakdown.serviceFee = quote.financeSnapshot.platformKobo / 100;
  }
  async orderQuote(user, service, payload) {
    this.requireActive();
    if (service === "food") {
      const quote = await this.quotes.food(user, this.getState(), payload);
      const { quoteFood } = await import("./food.js");
      const original = quoteFood(this.getState(), payload);
      quote.display = {
        ...original,
        subtotal: quote.snapshot.subtotalKobo / 100,
        deliveryFee: quote.snapshot.partnerKobo / 100,
        serviceFee:
          (quote.snapshot.foodFeeKobo + quote.snapshot.deliveryServiceChargeKobo) / 100,
        fee:
          (quote.snapshot.partnerKobo +
            quote.snapshot.foodFeeKobo +
            quote.snapshot.deliveryServiceChargeKobo) /
          100,
        total: quote.snapshot.totalKobo / 100,
        distanceKm: quote.snapshot.roadDistanceMetres / 1000,
        distanceSource: "driving",
        financeSnapshot: quote.snapshot,
      };
      this.save("quotes", quote);
      return { ...quote.display, quoteId: quote.id };
    }
    const original = quoteService(this.getState(), payload);
    const route = await this.route(
      coordinates(payload.pickupCoordinates),
      coordinates(payload.destinationCoordinates),
    );
    if (!Number.isFinite(route.distanceMetres) || route.distanceMetres < 0)
      throw financialError("A verified road route is required", 409);
    const partnerFareKobo = kobo(
      nairaToKobo(this.getState().pricing.base) +
        Math.round(
          (route.distanceMetres * nairaToKobo(this.getState().pricing.perKm)) / 1000,
        ),
    );
    const snapshot = this.pricing.quote("errand", {
      partnerFareKobo,
      purchaseBudgetKobo: nairaToKobo(payload.budget ?? 0),
    });
    snapshot.budgetWorkflowVersion = 2;
    const id = randomUUID();
    const display = {
      ...original,
      deliveryFee: snapshot.partnerKobo / 100,
      serviceFee: snapshot.platformKobo / 100,
      fee: snapshot.totalKobo / 100,
      total: (snapshot.totalKobo + snapshot.purchaseBudgetKobo) / 100,
      route,
      distanceKm: route.distanceMetres / 1000,
      distanceSource: "driving",
      financeSnapshot: snapshot,
    };
    this.save("quotes", {
      id,
      ownerId: user.id,
      service,
      payload,
      display,
      snapshot,
      expiresAt: this.ledger.now() + 120000,
    });
    return { ...display, quoteId: id };
  }
  orderQuoteOwned(user, payload, payment) {
    if (payment?.financialVersion === 2) return payment.quoteSnapshot;
    const quote = this.quotes.owned(user, payload.quoteId, payload.type);
    if (payload.type === "food") {
      const items = payload.items.map((row) => ({
        productId: row.productId,
        ...(row.variationId ? { variationId: row.variationId } : {}),
        quantity: row.quantity,
      }));
      if (
        canonical(items) !==
          canonical(
            quote.items.map((row) => ({
              productId: row.productId,
              ...(row.variationId ? { variationId: row.variationId } : {}),
              quantity: row.quantity,
            })),
          ) ||
        canonical(coordinates(payload.destinationCoordinates)) !==
          canonical(quote.destination)
      )
        throw financialError("Food quote does not match this checkout", 409);
    } else {
      for (const key of [
        "pickup",
        "destination",
        "description",
        "budget",
        "instructions",
        "pickupCoordinates",
        "destinationCoordinates",
      ])
        if (canonical(payload[key]) !== canonical(quote.payload[key]))
          throw financialError("Errand quote does not match this checkout", 409);
    }
    return quote;
  }
  onPaid(payment) {
    if (payment.financialVersion !== 2) return;
    if (payment.purpose === "funding") {
      const recovered = Math.min(
        payment.amountMinor,
        this.ledger.balance("CUSTOMER_DEBT", payment.customerId),
      );
      if (!recovered) this.verifiedFunding(payment);
      else {
        const lines = [
          { kind: "PAYMENT_CLEARING", debitKobo: payment.amountMinor },
          { kind: "CUSTOMER_DEBT", owner: payment.customerId, creditKobo: recovered },
        ];
        if (payment.amountMinor > recovered)
          lines.push({
            kind: "CUSTOMER_WALLET",
            owner: payment.customerId,
            creditKobo: payment.amountMinor - recovered,
          });
        this.ledger.post(`funding:${payment.id}`, lines, {
          paymentId: payment.id,
          debtRecoveredKobo: recovered,
        });
        payment.debtRecoveredKobo = recovered;
      }
    } else if (payment.purpose === "subscription")
      this.subscriptions.payVerified(payment);
    else if (payment.payload?.balanceFor) this.adjustmentPaid(payment);
    else {
      this.hold(payment, payment.financialSnapshot);
      if (payment.service === "errand" && !this.get("budgets", payment.id))
        this.save("budgets", {
          id: payment.id,
          ownerId: payment.customerId,
          declaredKobo: payment.financialSnapshot.purchaseBudgetKobo || 0,
          custody:
            payment.financialSnapshot.budgetWorkflowVersion === 2
              ? "WALLET_RESERVED"
              : "OUTSIDE_APP",
          reservedKobo:
            payment.financialSnapshot.budgetWorkflowVersion === 2
              ? payment.financialSnapshot.purchaseBudgetKobo
              : 0,
          spentKobo: 0,
          returnedKobo: 0,
          status: "UNRECONCILED",
        });
    }
  }
  adjustmentPaid(payment) {
    const booking = [...this.store.read().rides, ...this.store.read().packages].find(
      (row) =>
        row.id === payment.payload.balanceFor && row.customerId === payment.customerId,
    );
    if (
      !booking?.paymentId ||
      !booking.financeSnapshot ||
      nairaToKobo(booking.paymentOutstanding) !== payment.amountMinor
    )
      throw financialError("Fare adjustment changed; reconciliation required", 409);
    this.ledger.post(
      `adjustment-paid:${payment.id}`,
      [
        payment.choice === "wallet"
          ? {
              kind: "CUSTOMER_WALLET",
              owner: payment.customerId,
              debitKobo: payment.amountMinor,
            }
          : { kind: "PAYMENT_CLEARING", debitKobo: payment.amountMinor },
        {
          kind: "BOOKING_ESCROW",
          owner: booking.paymentId,
          creditKobo: payment.amountMinor,
        },
      ],
      { originalPaymentId: booking.paymentId, paymentId: payment.id },
    );
    this.save("adjustments", {
      id: booking.paymentId,
      amountKobo: payment.amountMinor,
      paymentId: payment.id,
    });
  }
  settlePayment(payment, booking, finalKobo) {
    const allocation = this.get("allocations", payment.id);
    if (!allocation) throw financialError("Payment escrow is missing", 409);
    const shopping =
      payment.service === "errand" &&
      payment.financialSnapshot?.budgetWorkflowVersion === 2
        ? payment.financialSnapshot.purchaseBudgetKobo
        : 0;
    if (
      payment.service === "errand" &&
      payment.financialSnapshot?.budgetWorkflowVersion === 2
    ) {
      if (finalKobo === 0) this.errandBudgets.release(payment.id, "Errand cancelled");
      else finalKobo = Math.max(0, finalKobo - shopping);
    }
    const paidKobo =
      payment.amountMinor -
      shopping +
      (this.get("adjustments", payment.id)?.amountKobo || 0);
    const delta = finalKobo - paidKobo;
    if (delta > 0 && payment.choice === "direct") return false;
    if (delta > 0) {
      if (this.ledger.balance("CUSTOMER_WALLET", payment.customerId) < delta)
        return false;
      this.ledger.transfer(
        `fare-adjustment:${payment.id}:${finalKobo}`,
        { kind: "CUSTOMER_WALLET", owner: payment.customerId },
        { kind: "BOOKING_ESCROW", owner: payment.id },
        delta,
      );
    }
    if (delta < 0) {
      this.ledger.transfer(
        `fare-refund-reserve:${payment.id}:${finalKobo}`,
        { kind: "BOOKING_ESCROW", owner: payment.id },
        { kind: "REFUND_PAYABLE", owner: payment.id },
        -delta,
      );
      if (payment.choice === "wallet")
        this.ledger.transfer(
          `fare-wallet-refund:${payment.id}:${finalKobo}`,
          { kind: "REFUND_PAYABLE", owner: payment.id },
          { kind: "CUSTOMER_WALLET", owner: payment.customerId },
          -delta,
        );
    }
    const platformKobo = Math.min(booking.financeSnapshot.platformKobo, finalKobo);
    const snapshot = {
      ...booking.financeSnapshot,
      totalKobo: finalKobo,
      platformKobo,
      partnerKobo: finalKobo - platformKobo,
    };
    this.save("allocations", {
      ...allocation,
      status: finalKobo === 0 ? "REFUNDED" : allocation.status,
      facts: { ...allocation.facts, snapshot },
    });
    booking.financeSnapshot = snapshot;
    return true;
  }
  refundVerified(payment, amountKobo, reference) {
    if (
      payment.environment !== this.ledger.environment ||
      (payment.financialVersion !== 2 &&
        !(this.active() && payment.purpose === "funding"))
    )
      return;
    if (payment.purpose === "subscription") {
      this.ledger.post(
        `subscription-refund:${payment.id}`,
        [
          { kind: "REFUND_PAYABLE", owner: payment.id, debitKobo: amountKobo },
          { kind: "PAYMENT_CLEARING", creditKobo: amountKobo },
        ],
        { reference },
      );
      return;
    }
    if (payment.purpose === "funding") {
      this.releaseFundingDispute(payment.id, reference);
      const available = this.ledger.balance("CUSTOMER_WALLET", payment.customerId);
      const recovered = Math.min(available, amountKobo);
      const lines = [{ kind: "PAYMENT_CLEARING", creditKobo: amountKobo }];
      if (recovered)
        lines.push({
          kind: "CUSTOMER_WALLET",
          owner: payment.customerId,
          debitKobo: recovered,
        });
      if (amountKobo > recovered)
        lines.push({
          kind: "CUSTOMER_DEBT",
          owner: payment.customerId,
          debitKobo: amountKobo - recovered,
        });
      this.ledger.post(`funding-reversed:${payment.id}`, lines, { reference });
      return;
    }
    if (!payment.orderId && !payment.refundAuthorizationId) {
      this.refundHeld(payment.id, reference);
      return;
    }
    this.ledger.post(
      `verified-refund:${payment.id}:${reference}`,
      [
        { kind: "REFUND_PAYABLE", owner: payment.id, debitKobo: amountKobo },
        payment.choice === "wallet"
          ? { kind: "CUSTOMER_WALLET", owner: payment.customerId, creditKobo: amountKobo }
          : { kind: "PAYMENT_CLEARING", creditKobo: amountKobo },
      ],
      { paymentId: payment.id, reference },
    );
  }
  syncBookings(financial, deliveryState = this.getState()) {
    this.servicePayments?.operational(financial, deliveryState.orders);
    if (!this.active()) return;
    for (const [booking, service] of [
      ...financial.rides.map((row) => [row, "taxi"]),
      ...financial.packages.map((row) => [row, "package"]),
      ...deliveryState.orders.map((row) => [row, row.type]),
    ]) {
      if (!booking.financeSnapshot) continue;
      const complete = ["TRIP_COMPLETED", "DELIVERED", "completed"].includes(
        booking.status,
      );
      const cancelled = ["CANCELLED", "cancelled"].includes(booking.status);
      if (!complete && !cancelled) continue;
      if (cancelled && booking.paymentWorkflowVersion === 3 && !booking.paymentId)
        continue;
      if (booking.paymentWorkflowVersion === 3 && booking.paymentStatus === "WRITTEN_OFF")
        continue;
      if (service === "errand" && booking.paymentId)
        this.errandBudgets?.release(
          booking.paymentId,
          cancelled ? "Errand cancelled" : "Errand completed",
        );
      if (
        cancelled &&
        ["food", "errand"].includes(service) &&
        booking.paymentId &&
        booking.paymentStatus !== "REFUNDED" &&
        this.payments.get(booking.paymentId)?.finalAmountMinor !== 0
      )
        this.payments.settle(financial, booking, 0);
      const driverId = booking.driverId || booking.riderId;
      const member = this.partners
        .documents("partner_memberships")
        .find((row) => row.driverId === driverId);
      if (!booking.paymentId) {
        const finalKobo = nairaToKobo(
          booking.finalFare ?? booking.finalFee ?? booking.total,
        );
        booking.financeSnapshot = {
          ...booking.financeSnapshot,
          totalKobo: finalKobo,
          partnerKobo: Math.max(0, finalKobo - booking.financeSnapshot.platformKobo),
          platformKobo: Math.min(finalKobo, booking.financeSnapshot.platformKobo),
        };
        if (member?.category === "COMPANY_FLEET") {
          booking.financeCashCompensationKobo ??= cancelled
            ? 0
            : this.companyEarningKobo(
                booking.compensationPolicy || member,
                booking.financeSnapshot.partnerKobo,
              );
          booking.financeSnapshot = {
            ...booking.financeSnapshot,
            platformKobo: finalKobo,
            partnerKobo: 0,
          };
        }
        if (["CASH_COLLECTED", "CASH_PAID"].includes(booking.paymentStatus)) {
          const cash = this.recordCash({
            bookingId: booking.id,
            partnerId: member?.userId || driverId,
            service,
            collectedKobo: nairaToKobo(
              booking.finalFare ?? booking.finalFee ?? booking.total,
            ),
            snapshot: booking.financeSnapshot,
          });
          if (booking.financeCashCompensationKobo && !cash.compensationKobo) {
            const pendingKind = service === "taxi" ? "DRIVER_PENDING" : "RIDER_PENDING";
            this.ledger.post(
              `cash-compensation:${cash.id}`,
              [
                {
                  kind: "COMPENSATION_EXPENSE",
                  debitKobo: booking.financeCashCompensationKobo,
                },
                {
                  kind: pendingKind,
                  owner: member.userId,
                  creditKobo: booking.financeCashCompensationKobo,
                },
              ],
              { bookingId: booking.id, companyId: member.companyId },
            );
            this.save("cash", {
              ...cash,
              compensationKobo: booking.financeCashCompensationKobo,
              pendingKind,
            });
          }
        }
        continue;
      }
      const payment = this.payments.get(booking.paymentId);
      if (
        !payment ||
        ["ADJUSTMENT_DUE", "REFUNDED", "REFUND_DUE"].includes(booking.paymentStatus)
      )
        continue;
      const allocation = this.get("allocations", payment.id);
      if (
        allocation?.status !== "HELD" ||
        booking.disputes?.some((row) => row.status !== "RESOLVED")
      )
        continue;
      if (cancelled && !allocation.facts.snapshot.totalKobo) continue;
      if (!member) continue;
      if (member.category === "COMPANY_FLEET")
        this.companyComplete(payment.id, booking, member, service);
      else
        this.complete(payment.id, {
          bookingId: booking.id,
          partnerId: member.userId,
          restaurantId: booking.vendorId,
          service,
          completed: true,
          settled: true,
          disputed: false,
        });
    }
  }
  companyComplete(paymentId, booking, member, service) {
    const allocation = this.get("allocations", paymentId);
    if (allocation.status !== "HELD") return;
    const snapshot = allocation.facts.snapshot;
    const compensationKobo = ["CANCELLED", "cancelled"].includes(booking.status)
      ? 0
      : this.companyEarningKobo(
          booking.compensationPolicy || member,
          snapshot.partnerKobo,
        );
    const lines = [
      { kind: "BOOKING_ESCROW", owner: paymentId, debitKobo: snapshot.totalKobo },
    ];
    if (snapshot.restaurantKobo)
      lines.push({
        kind: "RESTAURANT_AVAILABLE",
        owner: booking.vendorId,
        creditKobo: snapshot.restaurantKobo,
      });
    if (snapshot.platformKobo + snapshot.partnerKobo)
      lines.push({
        kind: "PLATFORM_REVENUE",
        creditKobo: snapshot.platformKobo + snapshot.partnerKobo,
      });
    this.ledger.post(`company-completion:${paymentId}`, lines, {
      companyId: member.companyId,
      bookingId: booking.id,
    });
    if (compensationKobo)
      this.ledger.post(
        `company-compensation:${paymentId}`,
        [
          { kind: "COMPENSATION_EXPENSE", debitKobo: compensationKobo },
          {
            kind: service === "taxi" ? "DRIVER_AVAILABLE" : "RIDER_AVAILABLE",
            owner: member.userId,
            creditKobo: compensationKobo,
          },
        ],
        {
          bookingId: booking.id,
          policy: booking.compensationPolicy || member.compensation,
        },
      );
    this.save("allocations", {
      ...allocation,
      status: "ELIGIBLE",
      completion: {
        bookingId: booking.id,
        partnerId: member.userId,
        service,
        companyId: member.companyId,
        companyFleet: true,
        restaurantId: booking.vendorId || null,
      },
      completedAt: this.ledger.now(),
    });
  }
  authorizeRefund(actor, { paymentId, amountKobo, reason }) {
    kobo(amountKobo, { positive: true });
    return this.ledger.atomic(() => {
      const payment = this.payments.get(paymentId);
      const allocation = this.get("allocations", paymentId);
      if (
        !payment ||
        payment.financialVersion !== 2 ||
        !allocation ||
        !["HELD", "ELIGIBLE"].includes(allocation.status)
      )
        throw financialError("Refundable finance payment not found", 404);
      if (this.list("refundAuthorizations").some((row) => row.paymentId === paymentId))
        throw financialError(
          "Reconcile the existing refund before authorizing another",
          409,
        );
      const snapshot = allocation.facts.snapshot;
      if (amountKobo > snapshot.totalKobo)
        throw financialError("Refund exceeds the recorded allocation", 409);
      if (allocation.status === "HELD" && amountKobo !== snapshot.totalKobo)
        throw financialError(
          "An unfulfilled booking must be refunded in full or follow its cancellation policy",
          409,
        );
      const id = randomUUID();
      const lines = [
        { kind: "REFUND_PAYABLE", owner: paymentId, creditKobo: amountKobo },
      ];
      if (allocation.status === "HELD")
        lines.push({ kind: "BOOKING_ESCROW", owner: paymentId, debitKobo: amountKobo });
      else {
        const {
          partnerKobo: partnerRefund,
          restaurantKobo: restaurantRefund,
          platformKobo: platformRefund,
        } = allocateRefund(snapshot, amountKobo);
        const owner = allocation.completion.partnerId;
        const kind =
          allocation.completion.service === "taxi"
            ? "DRIVER_AVAILABLE"
            : "RIDER_AVAILABLE";
        const take = (account, debt, ownerId, amount) => {
          const recovered = Math.min(amount, this.ledger.balance(account, ownerId));
          if (recovered)
            lines.push({ kind: account, owner: ownerId, debitKobo: recovered });
          if (amount > recovered)
            lines.push({ kind: debt, owner: ownerId, debitKobo: amount - recovered });
        };
        if (allocation.completion.companyFleet) {
          if (partnerRefund + platformRefund)
            lines.push({
              kind: "PLATFORM_REVENUE",
              debitKobo: partnerRefund + platformRefund,
            });
        } else {
          take(kind, "PARTNER_DEBT", owner, partnerRefund);
          if (platformRefund)
            lines.push({ kind: "PLATFORM_REVENUE", debitKobo: platformRefund });
        }
        if (restaurantRefund)
          take(
            "RESTAURANT_AVAILABLE",
            "RESTAURANT_DEBT",
            allocation.completion.restaurantId,
            restaurantRefund,
          );
      }
      this.ledger.post(`refund-authorized:${id}`, lines, {
        paymentId,
        actor,
        amountKobo,
      });
      this.ledger.audit(
        actor,
        "REFUND_AUTHORIZED",
        id,
        allocation,
        { amountKobo },
        reason,
      );
      this.save("refundAuthorizations", {
        id,
        paymentId,
        amountKobo,
        actor,
        createdAt: this.ledger.now(),
      });
      this.save("allocations", { ...allocation, status: "REFUND_REVIEW" });
      Object.assign(payment, {
        refundDueMinor: amountKobo,
        refundAuthorizationId: id,
        status: "REFUND_DUE",
      });
      this.payments.save(payment);
      return { id, paymentId, amountKobo };
    });
  }
  companyCompensation(actor, { ownerId, startAt, endAt, reason }) {
    const member = this.partners.membership(ownerId);
    if (
      !member ||
      member.category !== "COMPANY_FLEET" ||
      member.compensation?.type !== "FIXED_PERIOD"
    )
      throw financialError(
        "A company member with fixed-period compensation is required",
        409,
      );
    const start = typeof startAt === "number" ? startAt : Date.parse(startAt);
    const end = typeof endAt === "number" ? endAt : Date.parse(endAt);
    if (
      !Number.isFinite(start) ||
      !Number.isFinite(end) ||
      end <= start ||
      end > this.ledger.now()
    )
      throw financialError("Choose a completed compensation period");
    return this.ledger.atomic(() => {
      if (
        this.list("compensation", ownerId).some(
          (row) => row.startAt < end && row.endAt > start,
        )
      )
        throw financialError("This compensation period overlaps a recorded period", 409);
      const id = randomUUID();
      const amountKobo = nairaToKobo(member.compensation.amount);
      if (!amountKobo)
        throw financialError(
          "Configure a positive company compensation amount first",
          409,
        );
      this.ledger.post(
        `company-period:${id}`,
        [
          { kind: "COMPENSATION_EXPENSE", debitKobo: amountKobo },
          {
            kind:
              member.activeService === "DELIVERY_RIDER"
                ? "RIDER_AVAILABLE"
                : "DRIVER_AVAILABLE",
            owner: ownerId,
            creditKobo: amountKobo,
          },
        ],
        {
          companyId: member.companyId,
          policy: member.compensation,
          startAt: start,
          endAt: end,
        },
      );
      this.ledger.audit(
        actor,
        "COMPANY_COMPENSATION_ACCRUED",
        id,
        null,
        { ownerId, start, end, amountKobo },
        reason,
      );
      return this.save("compensation", {
        id,
        ownerId,
        startAt: start,
        endAt: end,
        amountKobo,
      });
    });
  }
  tick() {
    if (!this.active()) return;
    if (this.lastTick && this.ledger.now() - this.lastTick < 60000) return;
    this.lastTick = this.ledger.now();
    for (const member of this.partners
      .documents("partner_memberships")
      .filter((row) => row.status === "ACTIVE")) {
      for (const service of member.services) {
        const period = this.subscriptions.ensure(
          member.userId,
          service === "TAXI_DRIVER" ? "taxi" : "rider",
          { companyFleet: member.category === "COMPANY_FLEET" },
        );
        if (
          period.id &&
          (period.reminderDue || ["OVERDUE", "GRACE_PERIOD"].includes(period.status))
        ) {
          const id = `${period.id}:${period.status}`;
          if (!this.get("reminders", id))
            this.save("reminders", {
              id,
              ownerId: member.userId,
              subscriptionId: period.id,
              status: period.status,
              amountKobo: period.amountKobo,
              dueAt: period.dueAt,
              createdAt: this.ledger.now(),
            });
        }
      }
    }
  }
  partnerLedger(ownerId, driverId) {
    return this.ledger.journals({ owner: ownerId }).flatMap((journal) =>
      journal.lines
        .filter(
          (line) =>
            line.owner_id === ownerId &&
            [
              "DRIVER_AVAILABLE",
              "RIDER_AVAILABLE",
              "DRIVER_PENDING",
              "RIDER_PENDING",
            ].includes(line.kind) &&
            line.credit_kobo > 0 &&
            (journal.metadata.bookingId ||
              journal.reference.startsWith("company-period:")),
        )
        .map((line) => ({
          id: `${journal.id}:${line.kind}`,
          kind: "driver_earning",
          driverId,
          amount: line.credit_kobo / 100,
          payable: line.kind.endsWith("AVAILABLE"),
          createdAt: new Date(journal.created_at).toISOString(),
          source: "DOUBLE_ENTRY",
          environment: this.ledger.environment,
        })),
    );
  }
  customerLedger(ownerId) {
    const historical = this.store
      .read()
      .ledger.filter(
        (row) =>
          row.customerId === ownerId &&
          (row.environment || "legacy") === this.ledger.environment &&
          (!row.paymentId || this.payments.get(row.paymentId)?.financialVersion !== 2),
      );
    const projected = this.ledger
      .journals({ owner: ownerId })
      .filter((row) => !row.reference.startsWith("opening:"))
      .flatMap((journal) =>
        journal.lines
          .filter((line) => line.kind === "CUSTOMER_WALLET" && line.owner_id === ownerId)
          .map((line) => ({
            id: `${journal.id}:${line.kind}`,
            customerId: ownerId,
            kind: line.credit_kobo ? "wallet_credit" : "wallet_debit",
            amount: (line.credit_kobo || line.debit_kobo) / 100,
            description: journal.reference,
            paymentId: journal.metadata.paymentId,
            createdAt: new Date(journal.created_at).toISOString(),
            source: "DOUBLE_ENTRY",
            environment: this.ledger.environment,
          })),
      );
    return [...historical, ...projected];
  }
  freezePayment(payment) {
    if (
      payment.environment !== this.ledger.environment ||
      (payment.financialVersion !== 2 &&
        !(this.active() && payment.purpose === "funding"))
    )
      return;
    if (payment.purpose === "funding") {
      if (this.get("fundingDisputes", payment.id)) return;
      const amountKobo = Math.min(
        payment.amountMinor,
        this.ledger.balance("CUSTOMER_WALLET", payment.customerId),
      );
      if (amountKobo)
        this.ledger.transfer(
          `funding-freeze:${payment.id}`,
          { kind: "CUSTOMER_WALLET", owner: payment.customerId },
          { kind: "CUSTOMER_DISPUTE_PENDING", owner: payment.id },
          amountKobo,
          { paymentId: payment.id },
        );
      this.save("fundingDisputes", {
        id: payment.id,
        ownerId: payment.customerId,
        amountKobo,
        status: "FROZEN",
      });
      return;
    }
    const allocation = this.get("allocations", payment.id);
    if (!allocation || allocation.status === "DISPUTED") return;
    const frozen = [];
    if (allocation.completion) {
      const { partnerId, restaurantId, service } = allocation.completion;
      const kind = service === "taxi" ? "DRIVER_AVAILABLE" : "RIDER_AVAILABLE";
      for (const [account, pending, owner, limit] of [
        [
          kind,
          service === "taxi" ? "DRIVER_PENDING" : "RIDER_PENDING",
          partnerId,
          allocation.facts.snapshot.partnerKobo,
        ],
        [
          "RESTAURANT_AVAILABLE",
          "RESTAURANT_PENDING",
          restaurantId,
          allocation.facts.snapshot.restaurantKobo,
        ],
      ]) {
        if (!owner || !limit) continue;
        const amountKobo = Math.min(limit, this.ledger.balance(account, owner));
        if (amountKobo) {
          this.ledger.transfer(
            `dispute-freeze:${payment.id}:${account}`,
            { kind: account, owner },
            { kind: pending, owner },
            amountKobo,
            { paymentId: payment.id },
          );
          frozen.push({ kind: account, pending, owner, amountKobo });
        }
      }
    }
    this.save("allocations", {
      ...allocation,
      previousStatus: allocation.status,
      status: "DISPUTED",
      frozen,
    });
  }
  releaseFundingDispute(paymentId, reference) {
    const dispute = this.get("fundingDisputes", paymentId);
    if (!dispute || dispute.status !== "FROZEN") return;
    if (dispute.amountKobo)
      this.ledger.transfer(
        `funding-unfreeze:${paymentId}`,
        { kind: "CUSTOMER_DISPUTE_PENDING", owner: paymentId },
        { kind: "CUSTOMER_WALLET", owner: dispute.ownerId },
        dispute.amountKobo,
        { reference },
      );
    this.save("fundingDisputes", { ...dispute, status: "RESOLVED" });
  }
  reconcileBudget(actor, { id, spentKobo, returnedKobo, receiptReference, reason }) {
    kobo(spentKobo);
    kobo(returnedKobo);
    if (typeof receiptReference !== "string" || receiptReference.trim().length < 10)
      throw financialError(
        "Reviewed purchase and change-return receipt references are required",
      );
    return this.ledger.atomic(() => {
      const previous = this.get("budgets", id);
      if (
        !previous ||
        previous.custody !== "OUTSIDE_APP" ||
        spentKobo + returnedKobo !== previous.declaredKobo
      )
        throw financialError(
          "Purchases plus returned change must reconcile the separately supplied budget",
          409,
        );
      const next = {
        ...previous,
        spentKobo,
        returnedKobo,
        receiptReference,
        reviewedBy: actor,
        status: "RECONCILED",
        reviewedAt: this.ledger.now(),
      };
      this.ledger.audit(
        actor,
        "EXTERNAL_ERRAND_BUDGET_RECONCILED",
        id,
        previous,
        next,
        reason,
      );
      return this.save("budgets", next);
    });
  }
  companyEarningKobo(policy, fareKobo) {
    kobo(fareKobo);
    const rule = policy?.compensation;
    if (rule?.type === "PER_JOB") return nairaToKobo(rule.amount);
    if (rule?.type === "REVENUE_SHARE") {
      const rateBps = Math.round(rule.share * 10000);
      if (
        !Number.isFinite(rule.share) ||
        Math.abs(rateBps / 10000 - rule.share) > 0.00000001
      )
        throw financialError(
          "Configure company revenue share to basis-point precision",
          409,
        );
      return basisPoints(fareKobo, rateBps);
    }
    return 0;
  }
}
