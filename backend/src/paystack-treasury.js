import { randomUUID } from "node:crypto";
import { financialError, kobo } from "./financial-ledger.js";
import { requiresDual } from "./admin-approval-policy.js";

const defaults = {
  id: "policy",
  revision: 0,
  mode: "MANUAL",
  partnerMode: "AUTOMATIC",
  emergencyPaused: true,
  automaticThresholdKobo: 0,
  bankChangeHoldHours: 24,
  operationalReserveKobo: 0,
  lowBalanceKobo: 0,
  criticalBalanceKobo: 0,
  providerFeeReserveKobo: null,
  notificationRecipients: [],
  fundingInstructions:
    "Use the funding instructions shown in the approved Paystack business dashboard. Fund through the authorized business bank process. Collections and next-day settlements are not assumed to fund the transfer balance.",
};
export class PaystackTreasury {
  constructor(
    finance,
    {
      notify = () => {},
      automaticLiveApproved = process.env.PAYSTACK_LIVE_AUTOMATED_WITHDRAWALS_APPROVED ===
        "true",
    } = {},
  ) {
    this.finance = finance;
    this.notify = notify;
    this.automaticLiveApproved = automaticLiveApproved;
    this.queue = Promise.resolve();
    this.processing = new Map();
    this.lastPoll = 0;
    if (!finance.get("ptPolicy", "policy")) finance.save("ptPolicy", { ...defaults });
  }
  policy() {
    return { ...defaults, ...this.finance.get("ptPolicy", "policy") };
  }
  serial(operation) {
    const next = this.queue.then(operation);
    this.queue = next.catch(() => {});
    return next;
  }
  configure(actor, body) {
    const previous = this.policy();
    if (body.revision !== previous.revision)
      throw financialError("Refresh the financial policy before saving", 409);
    if (
      !["MANUAL", "AUTOMATIC", "HYBRID"].includes(body.mode) ||
      typeof body.emergencyPaused !== "boolean" ||
      typeof body.reason !== "string" ||
      body.reason.trim().length < 10
    )
      throw financialError("Choose an approval mode and provide a documented reason");
    const next = {
      ...previous,
      mode: body.mode,
      emergencyPaused: body.emergencyPaused,
      revision: previous.revision + 1,
    };
    next.partnerMode = body.partnerMode ?? previous.partnerMode;
    if (!["MANUAL", "AUTOMATIC", "HYBRID"].includes(next.partnerMode))
      throw financialError("Choose a driver/rider withdrawal approval mode");
    for (const field of [
      "automaticThresholdKobo",
      "operationalReserveKobo",
      "lowBalanceKobo",
      "criticalBalanceKobo",
    ])
      next[field] = kobo(body[field]);
    next.providerFeeReserveKobo =
      body.providerFeeReserveKobo === null ? null : kobo(body.providerFeeReserveKobo);
    if (
      !Number.isInteger(body.bankChangeHoldHours) ||
      body.bankChangeHoldHours < 1 ||
      body.bankChangeHoldHours > 720
    )
      throw financialError("Bank-change restrictions must be 1–720 hours");
    next.bankChangeHoldHours = body.bankChangeHoldHours;
    if (next.criticalBalanceKobo > next.lowBalanceKobo)
      throw financialError("Critical balance must not exceed the warning threshold");
    if (
      !Array.isArray(body.notificationRecipients) ||
      body.notificationRecipients.length > 20 ||
      body.notificationRecipients.some(
        (id) => !this.finance.accounts?.some((account) => account.id === id),
      )
    )
      throw financialError("Select existing notification recipients");
    if (
      this.security &&
      body.notificationRecipients.some(
        (id) =>
          !this.security.staff(id)?.active ||
          !this.security.rbac
            .effective(id)
            .permissions.some((permission) =>
              ["finance.reconciliation.view", "finance.revenue.view"].includes(
                permission,
              ),
            ),
      )
    )
      throw financialError(
        "Choose active finance administrators for balance notifications",
      );
    next.notificationRecipients = [...new Set(body.notificationRecipients)];
    if (
      typeof body.fundingInstructions !== "string" ||
      body.fundingInstructions.length > 1500
    )
      throw financialError("Funding instructions must be below 1,500 characters");
    next.fundingInstructions = body.fundingInstructions;
    return this.finance.ledger.atomic(() => {
      this.finance.ledger.audit(
        actor,
        "PT_POLICY_UPDATED",
        "policy",
        previous,
        next,
        body.reason,
      );
      return this.finance.save("ptPolicy", next);
    });
  }
  requireAvailable(bank) {
    if (!bank) throw financialError("A verified bank account is required", 409);
    if (bank.status !== "VERIFIED")
      throw financialError("The payout bank account requires verification", 409);
    const policy = this.policy();
    if (policy.emergencyPaused)
      throw financialError(
        "Withdrawals are temporarily paused by finance administration",
        409,
      );
    const newest = this.finance
      .list("banks", bank.ownerId)
      .reduce((latest, row) => Math.max(latest, row.createdAt || 0), 0);
    if (
      this.finance.ledger.now() <
      Math.max(bank.createdAt || 0, newest) + policy.bankChangeHoldHours * 3600000
    )
      throw financialError("Withdrawals are restricted after a bank account change", 409);
  }
  alert(id, title, ownerIds) {
    if (this.finance.get("ptNotifications", id)) return;
    this.finance.save("ptNotifications", {
      id,
      title,
      ownerIds,
      createdAt: this.finance.ledger.now(),
    });
    this.notify({ id, title, ownerIds });
  }
  async refresh() {
    if (this.finance.ledger.environment === "mock")
      throw financialError("Provider balance is unavailable in mock mode", 409);
    const rows = await this.finance.payments.provider.call("/balance");
    const ngn = Array.isArray(rows) && rows.find((row) => row.currency === "NGN");
    if (!ngn || !Number.isSafeInteger(ngn.balance) || ngn.balance < 0)
      throw financialError("Paystack did not return a valid NGN transfer balance", 502);
    const snapshot = {
      id: "current",
      balanceKobo: ngn.balance,
      syncedAt: this.finance.ledger.now(),
      currency: "NGN",
      environment: this.finance.ledger.environment,
    };
    this.finance.save("ptBalance", snapshot);
    const policy = this.policy(),
      level =
        ngn.balance <= policy.criticalBalanceKobo
          ? "Critical"
          : ngn.balance <= policy.lowBalanceKobo
            ? "Low"
            : null;
    if (level)
      this.alert(
        `balance:${level}:${Math.floor(snapshot.syncedAt / 86400000)}`,
        `${level} Paystack transfer balance`,
        policy.notificationRecipients,
      );
    return snapshot;
  }
  async reserveProviderFunds(row) {
    const policy = this.policy();
    if (policy.providerFeeReserveKobo === null)
      throw financialError(
        "Configure the provider transfer-fee reserve before disbursement",
        409,
      );
    const snapshot = await this.refresh();
    return this.finance.ledger.atomic(() => {
      const held = this.finance
        .list("ptHolds")
        .filter((hold) => hold.status === "HELD" && hold.id !== row.id)
        .reduce((sum, hold) => sum + BigInt(hold.amountKobo), 0n);
      const needed = kobo(row.amountKobo + policy.providerFeeReserveKobo);
      if (
        BigInt(snapshot.balanceKobo) - held - BigInt(policy.operationalReserveKobo) <
        BigInt(needed)
      ) {
        this.finance.save("withdrawals", {
          ...this.finance.get("withdrawals", row.id),
          status: "AWAITING_FUNDS",
          updatedAt: this.finance.ledger.now(),
        });
        this.alert("awaiting:" + row.id, "Withdrawal awaiting transfer funds", [
          row.ownerId,
          ...policy.notificationRecipients,
        ]);
        return false;
      }
      this.finance.save("ptHolds", {
        id: row.id,
        amountKobo: needed,
        status: "HELD",
        createdAt: this.finance.ledger.now(),
      });
      return true;
    });
  }
  releaseHold(id) {
    const hold = this.finance.get("ptHolds", id);
    if (hold) this.finance.save("ptHolds", { ...hold, status: "RELEASED" });
  }
  async send(actor, id, reason) {
    return this.serial(async () => {
      this.finance.transfers.requireEnabled();
      let row = this.finance.get("withdrawals", id);
      if (!row) throw financialError("Withdrawal not found", 404);
      if (row.transferReference) return this.finance.transfers.send(actor, id, reason);
      if (!["APPROVED", "AWAITING_FUNDS"].includes(row.status))
        throw financialError("An approved withdrawal is required", 409);
      const bank = this.finance.get("banks", row.bankId);
      if (!bank) throw financialError("Verified bank account not found", 409);
      this.requireAvailable(bank);
      this.finance.requireRecoveryClearance(row.ownerId);
      if (!(await this.reserveProviderFunds(row)))
        return this.finance.get("withdrawals", id);
      row = this.finance.get("withdrawals", id);
      if (row.status === "AWAITING_FUNDS")
        this.finance.save("withdrawals", { ...row, status: "APPROVED" });
      try {
        return await this.finance.transfers.send(actor, id, reason);
      } catch (error) {
        if (!this.finance.get("withdrawals", id)?.transferReference) this.releaseHold(id);
        throw error;
      }
    });
  }
  async process(id) {
    if (this.processing.has(id)) return this.processing.get(id);
    const pending = this.processRequest(id);
    this.processing.set(id, pending);
    try {
      return await pending;
    } finally {
      this.processing.delete(id);
    }
  }
  async processRequest(id) {
    const row = this.finance.get("withdrawals", id),
      policy = this.policy();
    if (!row || policy.emergencyPaused || !this.finance.transfers?.enabled) return row;
    if (this.finance.ledger.environment === "live" && !this.automaticLiveApproved)
      return row;
    // Resume only a previously approved, unfunded request, with its original
    // approver still authorized. Never turn a pending manual request into approval.
    if (
      row.status === "AWAITING_FUNDS" &&
      row.approvedBy &&
      row.approvedBy !== "automatic-withdrawal-policy" &&
      this.security
    ) {
      const approver = this.security.staff(row.approvedBy);
      if (
        approver?.active &&
        !this.security.rbac.setting("approval-policy")?.enabled &&
        this.security.rbac
          .effective(row.approvedBy)
          .permissions.includes("finance.payouts.execute")
      )
        return this.send(
          row.approvedBy,
          id,
          "Resume previously authorized withdrawal after transfer funding",
        );
      return row;
    }
    if (!this.canAutomaticallyProcess(row)) return row;
    if (row.status === "PENDING")
      this.finance.reviewWithdrawal("automatic-withdrawal-policy", id, {
        status: "APPROVED",
        reason: "Automatically approved under the configured withdrawal policy",
      });
    if (["PENDING", "APPROVED", "AWAITING_FUNDS"].includes(row.status))
      return this.send(
        "automatic-withdrawal-policy",
        id,
        "Authorized automatic withdrawal policy processing",
      );
    return row;
  }
  canAutomaticallyProcess(row) {
    const policy = this.policy();
    if (
      !row ||
      policy.emergencyPaused ||
      !this.finance.transfers?.enabled ||
      row.reviewRequired ||
      (this.finance.ledger.environment === "live" &&
        (!this.automaticLiveApproved || !this.finance.transfers.liveApproved))
    )
      return false;
    const mode =
      row.automaticPartnerRequest === true &&
      ["DRIVER_AVAILABLE", "RIDER_AVAILABLE"].includes(row.kind)
        ? policy.partnerMode
        : policy.mode;
    if (
      !["AUTOMATIC", "HYBRID"].includes(mode) ||
      (mode === "HYBRID" && row.amountKobo > policy.automaticThresholdKobo)
    )
      return false;
    if (
      requiresDual(this.finance.db, "withdrawals", row.amountKobo) ||
      requiresDual(
        this.finance.db,
        row.kind === "RESTAURANT_AVAILABLE" ? "settlements" : "withdrawals",
        row.amountKobo,
      ) ||
      requiresDual(this.finance.db, "highValuePayouts", row.amountKobo)
    )
      return false;
    if (
      row.kind !== "RESTAURANT_AVAILABLE" &&
      this.finance.partners.membership &&
      this.finance.partners.membership(row.ownerId)?.status !== "ACTIVE"
    )
      return false;
    return true;
  }
  async monitor() {
    if (
      !this.finance.active() ||
      this.finance.ledger.environment === "mock" ||
      this.finance.ledger.now() - this.lastPoll < 60000
    )
      return;
    this.lastPoll = this.finance.ledger.now();
    await this.serial(() => this.refresh());
    for (const row of this.finance
      .list("withdrawals")
      .filter((row) => ["PENDING", "APPROVED", "AWAITING_FUNDS"].includes(row.status))
      .slice(0, 50)) {
      try {
        await this.process(row.id);
      } catch {
        /* Reservations remain visible for review. */
      }
    }
  }
  async synchronize({ page = 1 } = {}) {
    if (!Number.isInteger(page) || page < 1 || page > 1000)
      throw financialError("Choose a valid provider history page");
    await this.refresh();
    for (const [collection, path] of [
      ["ptProviderTransfers", "/transfer?perPage=100&page=1"],
      ["ptProviderLedger", "/balance/ledger?perPage=100&page=1"],
      ["ptSettlements", "/settlement?perPage=100&page=1"],
    ]) {
      const rows = await this.finance.payments.provider.call(
        path.replace("page=1", "page=" + page),
      );
      if (!Array.isArray(rows))
        throw financialError("Paystack history is unavailable", 502);
      for (const row of rows) {
        if (row.domain && row.domain !== this.finance.ledger.environment) continue;
        const id = String(row.id ?? row.reference ?? "");
        if (!id || id.length > 150) continue;
        // Whitelist fields; never store full provider recipient/account responses.
        const safe = {
          id,
          reference: String(row.reference || id),
          status: String(row.status || "RECORDED"),
          currency: row.currency || "NGN",
          createdAt: row.createdAt || row.created_at || row.settlement_date || null,
          providerRecord: true,
        };
        for (const key of [
          "amount",
          "net_amount",
          "total_amount",
          "effective_amount",
          "difference",
          "balance",
          "fee_charged",
          "total_fees",
          "total_processed",
        ])
          if (Number.isSafeInteger(row[key])) safe[key] = row[key];
        if (collection === "ptProviderLedger")
          safe.category =
            row.model_responsible === "Transfer"
              ? "Transfer"
              : row.model_responsible === "Transaction"
                ? "Collection"
                : "Other provider balance movement";
        this.finance.save(collection, safe);
      }
    }
    this.finance.save("ptSync", {
      id: "history",
      page,
      syncedAt: this.finance.ledger.now(),
    });
    return this.snapshot();
  }
  snapshot() {
    const holds = this.finance.list("ptHolds").filter((row) => row.status === "HELD");
    const balance = this.finance.get("ptBalance", "current");
    const policy = this.policy();
    const pt = this.finance.get("ptAccounts", "business");
    const account = pt ? this.finance.partners.open(pt.encrypted) : null;
    return {
      policy,
      historyPage: this.finance.get("ptSync", "history")?.page || 0,
      reconciliation: this.reconciliation(),
      balance,
      heldKobo: holds.reduce((sum, row) => sum + row.amountKobo, 0),
      account: account
        ? {
            bankName: account.bankName,
            businessName: account.businessName,
            lastFour: account.accountNumber.slice(-4),
            settlementBankName: account.settlementBankName || null,
            settlementLastFour: account.settlementAccountNumber?.slice(-4) || null,
          }
        : null,
      transfers: this.finance.list("ptProviderTransfers"),
      settlements: this.finance.list("ptSettlements").map((row) => ({
        ...row,
        bankDepositConfirmed: !!this.finance.get("ptSettlementConfirmations", row.id),
      })),
      balanceMovements: this.finance.list("ptProviderLedger"),
      topups: this.finance.list("ptTopups"),
      alerts: this.finance.list("ptNotifications"),
      automaticLiveApproved: this.automaticLiveApproved,
    };
  }
  saveAccount(actor, body) {
    if (
      !/^\d{10}$/.test(body.accountNumber || "") ||
      ![body.bankName, body.businessName].every(
        (value) =>
          typeof value === "string" && value.trim().length > 1 && value.length < 150,
      )
    )
      throw financialError("Enter verified business PT account details");
    return this.finance.ledger.atomic(() => {
      this.finance.ledger.audit(
        actor,
        "PT_ACCOUNT_CONFIGURED",
        "business",
        null,
        { bankName: body.bankName, lastFour: body.accountNumber.slice(-4) },
        body.reason,
      );
      this.finance.save("ptAccounts", {
        id: "business",
        encrypted: this.finance.partners.seal({
          bankName: body.bankName.trim(),
          businessName: body.businessName.trim(),
          accountNumber: body.accountNumber,
          settlementBankName: String(body.settlementBankName || "").slice(0, 150),
          settlementAccountNumber: /^\d{10}$/.test(body.settlementAccountNumber || "")
            ? body.settlementAccountNumber
            : null,
        }),
      });
      return this.snapshot().account;
    });
  }
  recordFunding(actor, body) {
    this.finance.requireActive();
    const amount = kobo(body.amountKobo, { positive: true });
    if (
      !/^[A-Za-z0-9_-]{12,100}$/.test(body.reference || "") ||
      typeof body.evidenceReference !== "string" ||
      body.evidenceReference.trim().length < 10
    )
      throw financialError(
        "Provide a unique bank funding reference and verified bank evidence",
      );
    return this.finance.ledger.atomic(() => {
      this.finance.ledger.post(
        "pt-bank-funding:" + body.reference,
        [
          { kind: "PT_CLEARING", debitKobo: amount },
          { kind: "BANK_CLEARING", creditKobo: amount },
        ],
        { reference: body.reference, evidence: body.evidenceReference },
      );
      this.finance.ledger.audit(
        actor,
        "PT_FUNDING_EVIDENCE_RECORDED",
        body.reference,
        null,
        { amountKobo: amount },
        body.reason,
      );
      return this.finance.save("ptTopups", {
        id: body.reference,
        amountKobo: amount,
        evidenceReference: body.evidenceReference,
        createdAt: this.finance.ledger.now(),
      });
    });
  }
  confirmSettlement(actor, body) {
    this.finance.requireActive();
    const row = this.finance.get("ptSettlements", body.id);
    if (!row || row.currency !== "NGN")
      throw financialError("Synchronize the NGN settlement record first", 404);
    const received = kobo(body.amountKobo, { positive: true });
    if (
      typeof body.evidenceReference !== "string" ||
      body.evidenceReference.trim().length < 10
    )
      throw financialError("Verified bank deposit evidence is required");
    return this.finance.ledger.atomic(() => {
      const old = this.finance.get("ptSettlementConfirmations", body.id);
      if (old) {
        if (
          old.amountKobo !== received ||
          old.evidenceReference !== body.evidenceReference
        )
          throw financialError(
            "This settlement already has different bank evidence",
            409,
          );
        return old;
      }
      const expected = row.effective_amount ?? row.net_amount ?? row.total_amount;
      const difference = Number.isSafeInteger(expected) ? received - expected : null;
      this.finance.ledger.post(
        "provider-bank-settlement:" + body.id,
        [
          { kind: "BANK_CLEARING", debitKobo: received },
          { kind: "PAYMENT_CLEARING", creditKobo: received },
        ],
        { settlementId: body.id, evidenceReference: body.evidenceReference },
      );
      this.finance.ledger.audit(
        actor,
        "SETTLEMENT_BANK_DEPOSIT_CONFIRMED",
        body.id,
        null,
        { amountKobo: received, differenceKobo: difference },
        body.reason,
      );
      return this.finance.save("ptSettlementConfirmations", {
        id: body.id,
        amountKobo: received,
        differenceKobo: difference,
        evidenceReference: body.evidenceReference,
        actor,
        confirmedAt: this.finance.ledger.now(),
      });
    });
  }
  reconciliation() {
    const withdrawals = this.finance.list("withdrawals"),
      history = this.finance.list("ptProviderTransfers");
    const differences = history.flatMap((row) => {
      const internal = withdrawals.find(
        (item) => item.transferReference === row.reference,
      );
      if (!internal)
        return [
          {
            reference: row.reference,
            message: "Provider transfer has no matching internal withdrawal",
            amountKobo: row.amount ?? null,
          },
        ];
      if (row.amount !== internal.amountKobo)
        return [
          {
            reference: row.reference,
            message: "Transfer amount differs from the reserved withdrawal",
            amountKobo: row.amount ?? null,
          },
        ];
      if (internal.reviewRequired)
        return [
          {
            reference: row.reference,
            message: "Conflicting provider statuses require financial review",
            amountKobo: internal.amountKobo,
          },
        ];
      return [];
    });
    for (const row of this.finance.list("ptSettlementConfirmations"))
      if (row.differenceKobo !== 0)
        differences.push({
          reference: row.id,
          message: "Bank deposit differs from the provider settlement",
          amountKobo: row.differenceKobo,
        });
    const dates = new Map();
    const add = (when, key, amount) => {
      const date = new Date(when || 0);
      if (!when || !Number.isFinite(date.getTime()) || !Number.isSafeInteger(amount))
        return;
      const day = date.toISOString().slice(0, 10);
      const report = dates.get(day) || {
        date: day,
        fundingKobo: 0,
        providerOutgoingKobo: 0,
        internalPaidKobo: 0,
        confirmedDepositsKobo: 0,
      };
      report[key] = kobo(report[key] + amount);
      dates.set(day, report);
    };
    for (const row of this.finance.list("ptTopups"))
      add(row.createdAt, "fundingKobo", row.amountKobo);
    for (const row of history.filter((row) => row.status === "success"))
      add(row.createdAt, "providerOutgoingKobo", row.amount);
    for (const row of withdrawals.filter((row) => row.status === "PAID"))
      add(row.updatedAt, "internalPaidKobo", row.amountKobo);
    for (const row of this.finance.list("ptSettlementConfirmations"))
      add(row.confirmedAt, "confirmedDepositsKobo", row.amountKobo);
    return {
      daily: [...dates.values()].sort((a, b) => b.date.localeCompare(a.date)),
      differences,
      asOf: this.finance.ledger.now(),
      coverage:
        "Synchronized provider history only; no unobserved bank balance is assumed",
      pendingApproval: withdrawals.filter((row) => row.status === "PENDING").length,
      successful: withdrawals.filter((row) => row.status === "PAID").length,
      failed: withdrawals.filter((row) => ["FAILED", "REVERSED"].includes(row.status))
        .length,
    };
  }
  async bulk(actor, body) {
    if (
      !Array.isArray(body.ids) ||
      !body.ids.length ||
      body.ids.length > 50 ||
      new Set(body.ids).size !== body.ids.length
    )
      throw financialError(
        "Select up to 50 distinct, approved restaurant withdrawal references",
      );
    const results = [];
    for (const id of body.ids) {
      const row = this.finance.get("withdrawals", id);
      if (!row || row.kind !== "RESTAURANT_AVAILABLE")
        throw financialError(
          "Only existing restaurant settlement requests can be selected",
        );
    }
    for (const id of body.ids) {
      try {
        const row = await this.send(actor, id, body.reason);
        results.push({ id, status: row.status });
      } catch {
        results.push({ id, status: "REQUIRES_REVIEW" });
      }
    }
    return { results };
  }
}
