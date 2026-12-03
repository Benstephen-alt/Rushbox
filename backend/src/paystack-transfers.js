import { randomUUID } from "node:crypto";
import { financialError } from "./financial-ledger.js";

export class PaystackTransfers {
  constructor(
    finance,
    banks,
    {
      enabled = process.env.PAYSTACK_TRANSFERS_ENABLED === "true" &&
        process.env.FINANCE_PAYOUT_PROVIDER === "paystack",
      liveApproved = process.env.PAYSTACK_LIVE_TRANSFERS_ENABLED === "true",
    } = {},
  ) {
    Object.assign(this, { finance, banks, enabled, liveApproved });
    this.running = new Map();
  }
  requireEnabled() {
    this.finance.requireActive();
    if (
      !this.enabled ||
      this.finance.ledger.environment === "mock" ||
      (this.finance.ledger.environment === "live" && !this.liveApproved)
    )
      throw financialError(
        "Paystack transfers are not enabled for this environment",
        409,
      );
  }
  async recipient(bank) {
    if (bank.status !== "VERIFIED")
      throw financialError("A verified payout bank account is required", 409);
    const existing = this.finance.get("paystackRecipients", bank.id);
    const details = this.finance.partners.open(bank.encrypted);
    const resolved = await this.finance.payments.provider.call(
      `/bank/resolve?account_number=${encodeURIComponent(details.accountNumber)}&bank_code=${encodeURIComponent(details.bankCode)}`,
    );
    if (
      resolved.account_number !== details.accountNumber ||
      resolved.account_name.trim().toLowerCase() !==
        details.accountName.trim().toLowerCase()
    )
      throw financialError(
        "Bank account verification changed. Review the payout destination.",
        409,
      );
    if (existing && existing.bankVersion === bank.version) return existing.code;
    const data = await this.finance.payments.provider.call("/transferrecipient", {
      type: "nuban",
      name: details.accountName,
      account_number: details.accountNumber,
      bank_code: details.bankCode,
      currency: "NGN",
    });
    if (
      !/^RCP_[A-Za-z0-9]+$/.test(data.recipient_code || "") ||
      data.active !== true ||
      data.details?.account_number !== details.accountNumber ||
      String(data.details?.bank_code) !== String(details.bankCode)
    )
      throw financialError(
        "Paystack recipient did not match the verified bank account",
        409,
      );
    this.finance.ledger.atomic(() =>
      this.finance.save("paystackRecipients", {
        id: bank.id,
        ownerId: bank.ownerId,
        bankVersion: bank.version,
        code: data.recipient_code,
        createdAt: this.finance.ledger.now(),
      }),
    );
    return data.recipient_code;
  }
  async send(actor, id, reason) {
    this.requireEnabled();
    if (this.running.has(id)) return this.running.get(id);
    const promise = this.start(actor, id, reason);
    this.running.set(id, promise);
    try {
      return await promise;
    } finally {
      this.running.delete(id);
    }
  }
  async start(actor, id, reason) {
    let row = this.finance.get("withdrawals", id);
    if (!row) throw financialError("Withdrawal not found", 404);
    if (row.transferReference) return this.reconcile(id);
    this.finance.requireRecoveryClearance(row.ownerId);
    if (row.status !== "APPROVED" || row.ownerId === actor)
      throw financialError("An approved withdrawal is required", 409);
    const bank = this.finance.get("banks", row.bankId);
    if (!bank || bank.version !== row.bankVersion || bank.ownerId !== row.ownerId)
      throw financialError("Payout destination changed. Review the withdrawal.", 409);
    const recipient = await this.recipient(bank);
    row = this.finance.ledger.atomic(() => {
      const next = this.finance.get("withdrawals", id);
      if (next.transferReference) return next;
      this.finance.requireRecoveryClearance(next.ownerId);
      if (next.status !== "APPROVED")
        throw financialError("Withdrawal status changed", 409);
      const currentBank = this.finance.get("banks", next.bankId);
      if (
        !currentBank ||
        currentBank.status !== "VERIFIED" ||
        currentBank.version !== next.bankVersion
      )
        throw financialError("Payout bank changed. Review the withdrawal", 409);
      this.finance.treasury?.requireAvailable(currentBank);
      if (
        actor === "automatic-withdrawal-policy" &&
        !this.finance.treasury?.canAutomaticallyProcess(next)
      )
        throw financialError(
          "Automatic payout authorization changed. Review the withdrawal",
          409,
        );
      if (
        next.kind !== "RESTAURANT_AVAILABLE" &&
        this.finance.partners.membership &&
        this.finance.partners.membership(next.ownerId)?.status !== "ACTIVE"
      )
        throw financialError("Active partner approval is required for payout", 403);
      const updated = {
        ...next,
        status: "PROCESSING",
        provider: "paystack",
        transferReference: `rb-payout-${randomUUID()}`,
        recipientCode: recipient,
        updatedAt: this.finance.ledger.now(),
        providerStatus: "INITIATING",
      };
      this.finance.ledger.audit(
        actor,
        "PAYSTACK_TRANSFER_REQUESTED",
        id,
        next,
        updated,
        reason,
      );
      return this.finance.save("withdrawals", updated);
    });
    let data;
    try {
      data = await this.finance.payments.provider.call("/transfer", {
        source: "balance",
        amount: row.amountKobo,
        currency: "NGN",
        reference: row.transferReference,
        recipient: row.recipientCode,
        reason: "RushBox earnings settlement",
      });
    } catch (error) {
      // Only an explicit refusal of THIS initiation request is recorded as such.
      // Timeouts and server errors stay UNCONFIRMED: the transfer may exist.
      const rejected = error?.providerRejected === true;
      this.finance.ledger.atomic(() => {
        const current = this.finance.get("withdrawals", id);
        this.finance.save("withdrawals", {
          ...current,
          providerStatus: rejected ? "INITIATION_REJECTED" : "UNCONFIRMED",
          ...(rejected
            ? {
                providerMessage: error.providerMessage || null,
                rejectedAt: this.finance.ledger.now(),
              }
            : {}),
        });
      });
      throw error;
    }
    this.finance.ledger.atomic(() => {
      const current = this.finance.get("withdrawals", id);
      this.finance.save("withdrawals", {
        ...current,
        transferCode: data.transfer_code,
        providerStatus: data.status === "otp" ? "OTP_REQUIRED" : "PENDING",
      });
    });
    if (data.status === "otp") return this.finance.get("withdrawals", id);
    return this.reconcile(id);
  }
  // Paystack refused to create the transfer AND now confirms that no transfer
  // exists under our reference, so no money left the balance. Release the
  // user's reserved funds and the provider hold. Anything less certain stays held.
  releaseRejected(id, verifyError) {
    return this.finance.ledger.atomic(() => {
      const current = this.finance.get("withdrawals", id);
      if (
        current?.status !== "PROCESSING" ||
        current.providerStatus !== "INITIATION_REJECTED" ||
        !(
          verifyError?.providerHttpStatus === 404 ||
          (verifyError?.providerRejected === true &&
            /not found/i.test(verifyError.providerMessage || ""))
        )
      )
        return null;
      const failed = this.finance.reviewWithdrawal("paystack-verifier", id, {
        status: "FAILED",
        reason:
          "Paystack refused the transfer and confirmed no transfer exists for this reference",
        evidenceReference: `paystack-initiation-rejected:${current.transferReference}`,
      });
      this.finance.treasury?.releaseHold(id);
      this.finance.treasury?.alert(
        "withdrawal-result:" + id + ":FAILED",
        "Withdrawal failed",
        [current.ownerId],
      );
      return this.finance.save("withdrawals", {
        ...failed,
        providerStatus: "REJECTED",
        verifiedAt: this.finance.ledger.now(),
      });
    });
  }
  async finalize(actor, id, otp, reason) {
    this.requireEnabled();
    const row = this.finance.get("withdrawals", id);
    if (
      !row ||
      row.providerStatus !== "OTP_REQUIRED" ||
      !/^[0-9]{4,10}$/.test(otp || "") ||
      row.ownerId === actor
    )
      throw financialError("An authorized transfer and valid OTP are required", 409);
    await this.finance.payments.provider.call("/transfer/finalize_transfer", {
      transfer_code: row.transferCode,
      otp,
    });
    this.finance.ledger.audit(
      actor,
      "PAYSTACK_TRANSFER_OTP_SUBMITTED",
      id,
      null,
      null,
      reason,
    );
    return this.reconcile(id);
  }
  async reconcile(id) {
    this.requireEnabled();
    const row = this.finance.get("withdrawals", id);
    if (!row?.transferReference)
      throw financialError("No provider transfer is recorded", 409);
    let data;
    try {
      data = await this.finance.payments.provider.call(
        `/transfer/verify/${encodeURIComponent(row.transferReference)}`,
      );
    } catch (error) {
      const released = this.releaseRejected(id, error);
      if (released) return released;
      throw error;
    }
    const recipient =
      typeof data.recipient === "object"
        ? data.recipient?.recipient_code
        : data.recipient;
    if (
      data.reference !== row.transferReference ||
      data.amount !== row.amountKobo ||
      data.currency !== "NGN" ||
      data.domain !== this.finance.ledger.environment ||
      recipient !== row.recipientCode
    )
      throw financialError(
        "Transfer verification mismatch. Funds remain reserved for review.",
        409,
      );
    const latest = this.finance.get("withdrawals", id);
    if (
      (data.status === "success" &&
        ["FAILED", "REJECTED", "REVERSED"].includes(latest.status)) ||
      (data.status === "failed" && latest.status === "PAID")
    ) {
      this.finance.save("withdrawals", { ...latest, reviewRequired: true });
      throw financialError("Conflicting transfer status requires financial review", 409);
    }
    return this.finance.ledger.atomic(() => {
      let current = this.finance.get("withdrawals", id);
      if (data.status === "success" && current.status === "PROCESSING")
        current = this.finance.reviewWithdrawal("paystack-verifier", id, {
          status: "PAID",
          reason: "Transfer independently verified through Paystack API",
          evidenceReference: `paystack-transfer-${data.id}`,
        });
      else if (
        ["failed", "reversed"].includes(data.status) &&
        current.status === "PROCESSING"
      )
        current = this.finance.reviewWithdrawal("paystack-verifier", id, {
          status: "FAILED",
          reason: "Transfer failure independently verified through Paystack API",
          evidenceReference: `paystack-transfer-${data.id}`,
        });
      if (data.status === "reversed" && current.status === "FAILED")
        current = { ...current, status: "REVERSED" };
      else if (data.status === "reversed" && current.status === "PAID") {
        this.finance.ledger.post(
          `withdraw-reversed:${id}`,
          [
            { kind: "BANK_CLEARING", debitKobo: current.amountKobo },
            ...(current.feeKobo
              ? [{ kind: "PLATFORM_REVENUE", debitKobo: current.feeKobo }]
              : []),
            {
              kind: current.kind,
              owner: current.ownerId,
              creditKobo: current.amountKobo + current.feeKobo,
            },
          ],
          { transferReference: current.transferReference },
        );
        current = { ...current, status: "REVERSED" };
      } else if (
        data.status === "success" &&
        ["FAILED", "REJECTED", "REVERSED"].includes(current.status)
      )
        throw financialError(
          "Contradictory transfer status requires financial review",
          409,
        );
      if (terminalWithdrawal(current.status)) {
        this.finance.treasury?.releaseHold(id);
        if (
          data.status === "success" &&
          Number.isSafeInteger(data.fee_charged) &&
          data.fee_charged > 0
        )
          this.finance.ledger.post(
            "transfer-provider-fee:" + id,
            [
              { kind: "TRANSFER_EXPENSE", debitKobo: data.fee_charged },
              { kind: "BANK_CLEARING", creditKobo: data.fee_charged },
            ],
            { transferReference: current.transferReference },
          );
        this.finance.treasury?.alert(
          "withdrawal-result:" + id + ":" + current.status,
          "Withdrawal " + current.status.toLowerCase(),
          [current.ownerId],
        );
      }
      return this.finance.save("withdrawals", {
        ...current,
        providerStatus:
          terminalWithdrawal(current.status) &&
          !["success", "failed", "reversed"].includes(data.status)
            ? current.providerStatus
            : data.status.toUpperCase(),
        verifiedAt: this.finance.ledger.now(),
        transferCode: data.transfer_code || current.transferCode,
      });
    });
  }
  async event(body) {
    const ref = body.data?.reference;
    const row = this.finance
      .list("withdrawals")
      .find((row) => row.transferReference === ref);
    if (row) await this.reconcile(row.id);
  }
  async recover() {
    if (!this.enabled || this.finance.ledger.environment === "mock") return;
    for (const row of this.finance
      .list("withdrawals")
      .filter(
        (row) =>
          row.provider === "paystack" &&
          row.status === "PROCESSING" &&
          row.providerStatus !== "OTP_REQUIRED",
      ))
      try {
        await this.reconcile(row.id);
      } catch {}
  }
}

function terminalWithdrawal(status) {
  return ["PAID", "FAILED", "REJECTED", "REVERSED"].includes(status);
}
