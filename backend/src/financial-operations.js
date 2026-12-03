import { requiresDual } from "./admin-approval-policy.js";
import { canonical, financialError, kobo } from "./financial-ledger.js";

// Called only with verified server-side booking/payment facts, never request JSON.
export class FinancialOperations {
  constructor(ledger, pricing) {
    this.ledger = ledger;
    this.pricing = pricing;
    this.db = ledger.db;
  }
  get(collection, id) {
    const row = this.db
      .prepare(
        "SELECT document FROM finance_records WHERE collection=? AND id=? AND environment=?",
      )
      .get(collection, id, this.ledger.environment);
    return row ? JSON.parse(row.document) : null;
  }
  save(collection, record) {
    this.db
      .prepare(
        "INSERT INTO finance_records VALUES (?,?,?,?) ON CONFLICT(collection,id,environment) DO UPDATE SET document=excluded.document",
      )
      .run(collection, record.id, this.ledger.environment, canonical(record));
    return record;
  }
  list(collection, owner) {
    const statement = owner
      ? this.db.prepare(
          "SELECT document FROM finance_records WHERE collection=? AND environment=? AND json_extract(document,'$.ownerId')=? ORDER BY rowid DESC",
        )
      : this.db.prepare(
          "SELECT document FROM finance_records WHERE collection=? AND environment=? ORDER BY rowid DESC",
        );
    return (
      owner
        ? statement.all(collection, this.ledger.environment, owner)
        : statement.all(collection, this.ledger.environment)
    ).map((row) => JSON.parse(row.document));
  }
  verifiedFunding(payment) {
    if (
      payment.environment !== this.ledger.environment ||
      payment.status !== "PAID" ||
      payment.purpose !== "funding" ||
      !payment.customerId
    )
      throw financialError("Verified funding is required", 409);
    return this.ledger.post(
      `funding:${payment.id}`,
      [
        {
          kind: "PAYMENT_CLEARING",
          debitKobo: kobo(payment.amountMinor, { positive: true }),
        },
        {
          kind: "CUSTOMER_WALLET",
          owner: payment.customerId,
          creditKobo: payment.amountMinor,
        },
      ],
      { paymentId: payment.id, providerReference: payment.reference },
    );
  }
  hold(payment, snapshot) {
    if (
      payment.environment !== this.ledger.environment ||
      payment.purpose !== "checkout" ||
      !["wallet", "direct"].includes(payment.choice) ||
      payment.status !== "PAID"
    )
      throw financialError("Verified checkout is required", 409);
    const amount = kobo(snapshot.totalKobo, { positive: true });
    const shopping =
      payment.service === "errand" && snapshot.budgetWorkflowVersion === 2
        ? snapshot.purchaseBudgetKobo
        : 0;
    if (payment.amountMinor !== amount + shopping)
      throw financialError("Checkout amount does not match confirmed allocation", 409);
    return this.ledger.atomic(() => {
      const previous = this.get("allocations", payment.id);
      const facts = { ownerId: payment.customerId, snapshot, choice: payment.choice };
      if (previous) {
        if (canonical(previous.facts) !== canonical(facts))
          throw financialError("Payment allocation already has different details", 409);
        return previous;
      }
      this.ledger.post(
        `checkout:${payment.id}`,
        [
          payment.choice === "wallet"
            ? {
                kind: "CUSTOMER_WALLET",
                owner: payment.customerId,
                debitKobo: amount + shopping,
              }
            : { kind: "PAYMENT_CLEARING", debitKobo: amount + shopping },
          { kind: "BOOKING_ESCROW", owner: payment.id, creditKobo: amount },
          ...(shopping
            ? [{ kind: "ERRAND_BUDGET", owner: payment.id, creditKobo: shopping }]
            : []),
        ],
        { paymentId: payment.id, pricingId: snapshot.pricingId },
      );
      return this.save("allocations", {
        id: payment.id,
        ownerId: payment.customerId,
        facts,
        status: "HELD",
        createdAt: this.ledger.now(),
      });
    });
  }
  complete(
    paymentId,
    { bookingId, partnerId, restaurantId, service, completed, settled, disputed },
  ) {
    if (
      !completed ||
      !settled ||
      disputed ||
      !bookingId ||
      !partnerId ||
      !["taxi", "food", "package", "errand"].includes(service)
    )
      throw financialError("Completed, settled and undisputed service is required", 409);
    return this.ledger.atomic(() => {
      const allocation = this.get("allocations", paymentId);
      if (!allocation || allocation.status === "REFUNDED")
        throw financialError("No held payment is available", 409);
      const details = {
        bookingId,
        partnerId,
        restaurantId: restaurantId || null,
        service,
      };
      if (allocation.status === "ELIGIBLE") {
        if (canonical(allocation.completion) !== canonical(details))
          throw financialError("Allocation already belongs to another service", 409);
        return allocation;
      }
      const snapshot = allocation.facts.snapshot;
      const partnerKind = service === "taxi" ? "DRIVER_AVAILABLE" : "RIDER_AVAILABLE";
      const partnerDebt = Math.min(
        snapshot.partnerKobo,
        this.ledger.balance("PARTNER_DEBT", partnerId),
      );
      const restaurantDebt = restaurantId
        ? Math.min(
            snapshot.restaurantKobo,
            this.ledger.balance("RESTAURANT_DEBT", restaurantId),
          )
        : 0;
      const lines = [
        { kind: "BOOKING_ESCROW", owner: paymentId, debitKobo: snapshot.totalKobo },
      ];
      if (partnerDebt)
        lines.push({ kind: "PARTNER_DEBT", owner: partnerId, creditKobo: partnerDebt });
      if (snapshot.partnerKobo > partnerDebt)
        lines.push({
          kind: partnerKind,
          owner: partnerId,
          creditKobo: snapshot.partnerKobo - partnerDebt,
        });
      if (snapshot.restaurantKobo) {
        if (!restaurantId)
          throw financialError("Restaurant allocation requires a restaurant account");
        if (restaurantDebt)
          lines.push({
            kind: "RESTAURANT_DEBT",
            owner: restaurantId,
            creditKobo: restaurantDebt,
          });
        if (snapshot.restaurantKobo > restaurantDebt)
          lines.push({
            kind: "RESTAURANT_AVAILABLE",
            owner: restaurantId,
            creditKobo: snapshot.restaurantKobo - restaurantDebt,
          });
      }
      if (snapshot.platformKobo)
        lines.push({ kind: "PLATFORM_REVENUE", creditKobo: snapshot.platformKobo });
      this.ledger.post(`completion:${paymentId}`, lines, {
        paymentId,
        ...details,
        pricingId: snapshot.pricingId,
      });
      return this.save("allocations", {
        ...allocation,
        status: "ELIGIBLE",
        completion: details,
        completedAt: this.ledger.now(),
      });
    });
  }
  refundHeld(paymentId, verifiedRefundReference) {
    if (typeof verifiedRefundReference !== "string" || verifiedRefundReference.length < 5)
      throw financialError("Verified refund reference required");
    return this.ledger.atomic(() => {
      const allocation = this.get("allocations", paymentId);
      if (!allocation || !["HELD", "REFUNDED"].includes(allocation.status))
        throw financialError(
          "Completed allocations require a reviewed refund reconciliation",
          409,
        );
      const amount = allocation.facts.snapshot.totalKobo;
      if (allocation.facts.snapshot.budgetWorkflowVersion === 2)
        this.errandBudgets?.release(paymentId, "Unconfirmed errand refunded");
      this.ledger.post(
        `refund:${paymentId}`,
        [
          { kind: "BOOKING_ESCROW", owner: paymentId, debitKobo: amount },
          allocation.facts.choice === "wallet"
            ? { kind: "CUSTOMER_WALLET", owner: allocation.ownerId, creditKobo: amount }
            : { kind: "PAYMENT_CLEARING", creditKobo: amount },
        ],
        { paymentId, verifiedRefundReference },
      );
      return this.save("allocations", {
        ...allocation,
        status: "REFUNDED",
        refundReference: verifiedRefundReference,
      });
    });
  }
  recordCash({ bookingId, partnerId, service, collectedKobo, snapshot }) {
    if (!bookingId || !partnerId || !["taxi", "package", "errand"].includes(service))
      throw financialError("A completed cash booking and assigned partner are required");
    const cashEnabled =
      snapshot.cashEnabled ?? this.pricing.require().config.cash.enabled;
    if (!cashEnabled) throw financialError("Cash collections are disabled", 409);
    kobo(collectedKobo);
    if (collectedKobo !== snapshot.totalKobo)
      throw financialError(
        "Cash collected must match the confirmed amount; discrepancies require reconciliation",
        409,
      );
    return this.ledger.atomic(() => {
      const id = `${service}:${bookingId}`;
      const facts = { id, ownerId: partnerId, service, collectedKobo, snapshot };
      const previous = this.get("cash", id);
      if (previous) {
        if (canonical(previous.facts) !== canonical(facts))
          throw financialError("Cash collection has different details", 409);
        return previous;
      }
      if (snapshot.platformKobo)
        this.ledger.post(
          `cash-charge:${id}`,
          [
            {
              kind: "CASH_CHARGE_RECEIVABLE",
              owner: partnerId,
              debitKobo: snapshot.platformKobo,
            },
            { kind: "PLATFORM_REVENUE", creditKobo: snapshot.platformKobo },
          ],
          { bookingId, service, partnerId },
        );
      // The partner already holds the fare in cash. It must not also become
      // withdrawable online earnings or a fabricated customer wallet deposit.
      return this.save("cash", {
        id,
        ownerId: partnerId,
        facts,
        status: snapshot.platformKobo ? "OUTSTANDING" : "SETTLED",
        settledKobo: 0,
        createdAt: this.ledger.now(),
      });
    });
  }
  reconcileCash(actorId, id, { amountKobo, reference, reason }) {
    kobo(amountKobo, { positive: true });
    if (typeof reference !== "string" || reference.length < 10 || reference.length > 160)
      throw financialError("Verified bank receipt reference required");
    return this.ledger.atomic(() => {
      const receipt = this.get("cashReceipts", reference);
      if (receipt) {
        if (receipt.cashId !== id || receipt.amountKobo !== amountKobo)
          throw financialError("Bank receipt has already been used", 409);
        return this.get("cash", id);
      }
      const previous = this.get("cash", id);
      if (
        !previous ||
        amountKobo > previous.facts.snapshot.platformKobo - previous.settledKobo
      )
        throw financialError("Amount exceeds outstanding cash service charges", 409);
      this.ledger.post(
        `cash-receipt:${reference}`,
        [
          { kind: "BANK_CLEARING", debitKobo: amountKobo },
          {
            kind: "CASH_CHARGE_RECEIVABLE",
            owner: previous.ownerId,
            creditKobo: amountKobo,
          },
        ],
        { cashId: id, reference, verifiedBy: actorId },
      );
      const settledKobo = previous.settledKobo + amountKobo;
      const next = {
        ...previous,
        settledKobo,
        status:
          settledKobo === previous.facts.snapshot.platformKobo
            ? "SETTLED"
            : "OUTSTANDING",
      };
      this.ledger.audit(actorId, "CASH_RECONCILIATION", id, previous, next, reason);
      if (next.status === "SETTLED" && previous.compensationKobo)
        this.ledger.transfer(
          `cash-compensation-cleared:${id}`,
          { kind: previous.pendingKind, owner: previous.ownerId },
          {
            kind:
              previous.pendingKind === "DRIVER_PENDING"
                ? "DRIVER_AVAILABLE"
                : "RIDER_AVAILABLE",
            owner: previous.ownerId,
          },
          previous.compensationKobo,
          { cashId: id },
        );
      this.save("cashReceipts", { id: reference, cashId: id, amountKobo });
      return this.save("cash", next);
    });
  }
  requireRecoveryClearance(ownerId) {
    const restriction = this.db
      .prepare("SELECT withdrawal_until FROM password_reset_credentials WHERE user_id=?")
      .get(ownerId);
    if (restriction?.withdrawal_until > this.ledger.now())
      throw financialError(
        "Withdrawals are temporarily restricted after password recovery. Please try later or contact support.",
        403,
      );
  }
  reserveWithdrawal(
    ownerId,
    kind,
    input,
    bank,
    { automaticPartnerRequest = false } = {},
  ) {
    this.requireRecoveryClearance(ownerId);
    this.treasury?.requireAvailable(bank);
    const rules = this.pricing.require().config.withdrawal;
    if (
      !rules.enabled ||
      (this.ledger.environment === "live" && !this.livePayoutsApproved)
    )
      throw financialError(
        "Live withdrawals remain disabled pending payout approval",
        409,
      );
    if (!["DRIVER_AVAILABLE", "RIDER_AVAILABLE", "RESTAURANT_AVAILABLE"].includes(kind))
      throw financialError("Invalid settlement account");
    if (!bank || bank.ownerId !== ownerId || bank.status !== "VERIFIED" || !bank.id)
      throw financialError("A verified bank account is required", 409);
    if (
      typeof input.requestId !== "string" ||
      !/^[A-Za-z0-9_-]{16,100}$/.test(input.requestId)
    )
      throw financialError("A unique withdrawal request ID is required");
    const amount = kobo(input.amountKobo, { positive: true });
    if (amount < rules.minKobo || (rules.maxKobo !== null && amount > rules.maxKobo))
      throw financialError("Amount is outside configured withdrawal limits");
    return this.ledger.atomic(() => {
      const id = `${ownerId}:${input.requestId}`;
      const existing = this.get("withdrawals", id);
      if (existing) {
        if (
          existing.amountKobo !== amount ||
          existing.bankId !== bank.id ||
          existing.kind !== kind
        )
          throw financialError("Withdrawal request ID has different details", 409);
        return existing;
      }
      if (
        this.pricing.require().config.cash.blockWithdrawalsForDebt &&
        this.ledger.balance("CASH_CHARGE_RECEIVABLE", ownerId) > 0
      )
        throw financialError("Reconcile outstanding cash service charges first", 409);
      const dayStart = Math.floor(this.ledger.now() / 86400000) * 86400000;
      const daily = this.list("withdrawals", ownerId)
        .filter(
          (row) =>
            row.createdAt >= dayStart && !["FAILED", "REJECTED"].includes(row.status),
        )
        .reduce((sum, row) => sum + BigInt(row.amountKobo), 0n);
      if (daily + BigInt(amount) > BigInt(rules.dailyLimitKobo))
        throw financialError("Daily withdrawal limit exceeded", 409);
      const total = kobo(amount + rules.feeKobo);
      if (
        this.ledger.balance("PARTNER_DEBT", ownerId) > 0 ||
        this.ledger.balance("RESTAURANT_DEBT", ownerId) > 0
      )
        throw financialError(
          "Resolve refunded or disputed earnings debt before withdrawing",
          409,
        );
      this.ledger.transfer(
        `withdraw-reserve:${id}`,
        { kind, owner: ownerId },
        { kind: "WITHDRAWAL_RESERVED", owner: id },
        total,
        { ownerId, bankId: bank.id },
      );
      return this.save("withdrawals", {
        id,
        ownerId,
        kind,
        amountKobo: amount,
        feeKobo: rules.feeKobo,
        bankId: bank.id,
        bankVersion: bank.version,
        status: "PENDING",
        automaticPartnerRequest:
          automaticPartnerRequest === true &&
          ["DRIVER_AVAILABLE", "RIDER_AVAILABLE"].includes(kind),
        createdAt: this.ledger.now(),
      });
    });
  }
  reviewWithdrawal(actorId, id, { status, reason, evidenceReference }) {
    return this.ledger.atomic(() => {
      const previous = this.get("withdrawals", id);
      if (!previous) throw financialError("Withdrawal not found", 404);
      if (this.ledger.environment === "live" && !this.livePayoutsApproved)
        throw financialError("Live payouts have not been activated", 409);
      if (["APPROVED", "PROCESSING"].includes(status))
        this.requireRecoveryClearance(previous.ownerId);
      const allowed = {
        PENDING: ["APPROVED", "REJECTED"],
        APPROVED: ["PROCESSING", "FAILED", "REJECTED"],
        AWAITING_FUNDS: ["APPROVED", "REJECTED"],
        PROCESSING: ["PAID", "FAILED"],
      };
      if (!allowed[previous.status]?.includes(status))
        throw financialError("Invalid withdrawal transition", 409);
      if (
        ["PAID", "FAILED"].includes(status) &&
        (typeof evidenceReference !== "string" || evidenceReference.trim().length < 10)
      )
        throw financialError(
          "Verified bank confirmation or failure evidence is required",
        );
      if (actorId === previous.ownerId)
        throw financialError("You cannot approve your own withdrawal", 403);
      const next = { ...previous, status, updatedAt: this.ledger.now() };
      const group =
        previous.kind === "RESTAURANT_AVAILABLE" ? "settlements" : "withdrawals";
      if (
        (requiresDual(this.db, group, previous.amountKobo) ||
          requiresDual(this.db, "highValuePayouts", previous.amountKobo)) &&
        ((status === "APPROVED" &&
          (previous.createdBy || previous.ownerId) === actorId) ||
          (status === "PAID" && previous.approvedBy === actorId))
      )
        throw financialError(
          "A different authorized administrator must approve or confirm this payment under the configured policy.",
          403,
        );
      if (status === "APPROVED") next.approvedBy = actorId;
      if (status === "PAID") {
        const lines = [
          {
            kind: "WITHDRAWAL_RESERVED",
            owner: id,
            debitKobo: previous.amountKobo + previous.feeKobo,
          },
          { kind: "BANK_CLEARING", creditKobo: previous.amountKobo },
        ];
        if (previous.feeKobo)
          lines.push({ kind: "PLATFORM_REVENUE", creditKobo: previous.feeKobo });
        this.ledger.post(`withdraw-paid:${id}`, lines, {
          evidenceReference,
          verifiedBy: actorId,
        });
      }
      if (["FAILED", "REJECTED"].includes(status))
        this.ledger.transfer(
          `withdraw-release:${id}`,
          { kind: "WITHDRAWAL_RESERVED", owner: id },
          { kind: previous.kind, owner: previous.ownerId },
          previous.amountKobo + previous.feeKobo,
          { evidenceReference: evidenceReference || null },
        );
      if (["FAILED", "REJECTED"].includes(status)) {
        const debtKind =
          previous.kind === "RESTAURANT_AVAILABLE" ? "RESTAURANT_DEBT" : "PARTNER_DEBT";
        const recovered = Math.min(
          this.ledger.balance(previous.kind, previous.ownerId),
          this.ledger.balance(debtKind, previous.ownerId),
        );
        if (recovered)
          this.ledger.post(
            `withdraw-debt-offset:${id}`,
            [
              { kind: previous.kind, owner: previous.ownerId, debitKobo: recovered },
              { kind: debtKind, owner: previous.ownerId, creditKobo: recovered },
            ],
            { withdrawalId: id },
          );
      }
      this.ledger.audit(actorId, "WITHDRAWAL_REVIEW", id, previous, next, reason);
      return this.save("withdrawals", {
        ...next,
        evidenceReference: evidenceReference || null,
      });
    });
  }
}
