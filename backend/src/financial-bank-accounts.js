import { randomUUID, createHash } from "node:crypto";
import { financialError } from "./financial-ledger.js";

export class FinancialBankAccounts {
  constructor(finance) {
    this.finance = finance;
  }
  async banks() {
    if (this.finance.ledger.environment === "mock")
      return [{ code: "MOCK", name: "Mock bank — no real transfers" }];
    const rows = [];
    for (let page = 1; page <= 20; page++) {
      const batch = await this.finance.payments.provider.call(
        "/bank?country=nigeria&currency=NGN&perPage=100&page=" + page,
      );
      if (!Array.isArray(batch)) throw financialError("Bank list unavailable", 502);
      rows.push(...batch);
      if (batch.length < 100) break;
    }
    if (!Array.isArray(rows)) throw financialError("Bank list unavailable", 502);
    return rows.map((row) => ({ code: String(row.code), name: String(row.name) }));
  }
  visible(row) {
    const details = this.finance.partners.open(row.encrypted);
    return {
      id: row.id,
      ownerId: row.ownerId,
      version: row.version,
      status: row.status,
      bankName: details.bankName,
      accountName: details.accountName,
      lastFour: details.accountNumber.slice(-4),
      simulated: this.finance.ledger.environment === "mock",
      createdAt: row.createdAt,
    };
  }
  list(ownerId) {
    return this.finance.list("banks", ownerId).map((row) => this.visible(row));
  }
  applicationBankFingerprint(fields) {
    return createHash("sha256")
      .update(
        JSON.stringify([
          this.finance.ledger.environment,
          fields.bankCode,
          fields.bankAccountNumber,
          fields.bankName,
          fields.bankAccountName,
        ]),
      )
      .digest("hex");
  }
  validApplication(application) {
    const fields = this.finance.partners.open(application.secure);
    return (
      application.bankVerification?.environment === this.finance.ledger.environment &&
      application.bankVerification?.ownershipConfirmed === true &&
      application.bankVerification.fingerprint === this.applicationBankFingerprint(fields)
    );
  }
  async verifyApplication(user, body, sessionValid = () => true) {
    const application = this.finance.partners.application(body.id, user);
    if (
      application.userId !== user.id ||
      !["DRAFT", "CHANGES_REQUESTED"].includes(application.status)
    )
      throw financialError(
        "Only your editable application bank account can be verified",
        403,
      );
    if (body.ownershipConfirmed !== true)
      throw financialError("Confirm ownership or authorized use of this bank account");
    if (!/^\d{10}$/.test(body.accountNumber || ""))
      throw financialError("Enter a 10-digit Nigerian account number");
    const bank = (await this.banks()).find((row) => row.code === body.bankCode);
    if (!bank) throw financialError("Choose a supported bank");
    const result =
      this.finance.ledger.environment === "mock"
        ? { account_number: body.accountNumber, account_name: user.name }
        : await this.finance.payments.provider.call(
            `/bank/resolve?account_number=${encodeURIComponent(body.accountNumber)}&bank_code=${encodeURIComponent(bank.code)}`,
          );
    if (
      result.account_number !== body.accountNumber ||
      typeof result.account_name !== "string" ||
      !result.account_name.trim()
    )
      throw financialError("Paystack could not verify this bank account", 409);
    return this.finance.ledger.atomic(() => {
      if (!sessionValid()) throw financialError("Session expired", 401);
      const current = this.finance.partners.application(body.id, user);
      const fields = this.finance.partners.open(current.secure);
      if (
        !["DRAFT", "CHANGES_REQUESTED"].includes(current.status) ||
        fields.bankCode !== body.bankCode ||
        fields.bankAccountNumber !== body.accountNumber
      )
        throw financialError("Bank details changed. Save and verify them again", 409);
      fields.bankName = bank.name;
      fields.bankAccountName = result.account_name.trim();
      current.secure = this.finance.partners.seal(fields);
      current.bankVerificationRequired = true;
      current.bankVerification = {
        fingerprint: this.applicationBankFingerprint(fields),
        environment: this.finance.ledger.environment,
        ownershipConfirmed: true,
        verifiedAt: this.finance.ledger.now(),
      };
      this.finance.partners.saveApplication(current);
      this.finance.ledger.audit(
        user.id,
        "APPLICATION_BANK_RESOLVED",
        current.id,
        null,
        { bankCode: bank.code, lastFour: body.accountNumber.slice(-4) },
        "Applicant confirmed bank account ownership and provider resolved the account",
      );
      return {
        accountName: fields.bankAccountName,
        bankName: bank.name,
        bankCode: bank.code,
        lastFour: body.accountNumber.slice(-4),
        verified: true,
        simulated: this.finance.ledger.environment === "mock",
        verifiedAt: current.bankVerification.verifiedAt,
      };
    });
  }
  activateApplication(application, fields, account, actorId = account.id) {
    if (!application.bankVerificationRequired) return;
    if (!this.validApplication(application))
      throw financialError("Verify application bank details before approval", 409);
    if (this.list(account.id).some((row) => row.status !== "SUPERSEDED")) return;
    const normalize = (value) =>
      value
        .toLowerCase()
        .replace(/[^a-z ]/g, " ")
        .split(/\s+/)
        .filter(Boolean)
        .sort()
        .join(" ");
    const row = {
      id: `onboarding:${application.id}`,
      ownerId: account.id,
      version: 1,
      status:
        normalize(fields.bankAccountName) === normalize(fields.fullName)
          ? "VERIFIED"
          : "IDENTITY_REVIEW",
      encrypted: this.finance.partners.seal({
        bankCode: fields.bankCode,
        bankName: fields.bankName,
        accountNumber: fields.bankAccountNumber,
        accountName: fields.bankAccountName,
      }),
      createdAt: this.finance.ledger.now(),
      applicationId: application.id,
    };
    this.finance.save("banks", row);
    this.finance.ledger.audit(
      actorId,
      "APPLICATION_PAYOUT_BANK_LINKED",
      row.id,
      null,
      { status: row.status, applicationId: application.id },
      "Approved application linked to its provider-resolved bank account",
    );
  }
  async save(user, body, sessionValid = () => true) {
    this.finance.requireActive();
    const member = this.finance.member(user, body.restaurantId ?? null);
    const ownerId = member.restaurantId || user.id;
    this.finance.reauthenticate(user, body.password);
    if (this.finance.treasury && body.ownershipConfirmed !== true)
      throw financialError("Confirm ownership or authorized use of this bank account");
    if (!/^\d{10}$/.test(body.accountNumber || ""))
      throw financialError("Enter a 10-digit Nigerian account number");
    const banks = await this.banks();
    const bank = banks.find((row) => row.code === body.bankCode);
    if (!bank) throw financialError("Choose a supported bank");
    const data =
      this.finance.ledger.environment === "mock"
        ? { account_number: body.accountNumber, account_name: user.name }
        : await this.finance.payments.provider.call(
            `/bank/resolve?account_number=${encodeURIComponent(body.accountNumber)}&bank_code=${encodeURIComponent(bank.code)}`,
          );
    if (
      data.account_number !== body.accountNumber ||
      typeof data.account_name !== "string" ||
      !data.account_name.trim()
    )
      throw financialError("Bank verification did not confirm this account", 409);
    const normalize = (name) =>
      name
        .toLowerCase()
        .replace(/[^a-z ]/g, " ")
        .split(/\s+/)
        .filter(Boolean)
        .sort()
        .join(" ");
    const verified = normalize(data.account_name) === normalize(user.name);
    return this.finance.ledger.atomic(() => {
      if (!sessionValid()) throw financialError("Session expired", 401);
      const current = this.finance.member(user, body.restaurantId ?? null);
      if ((current.restaurantId || user.id) !== ownerId)
        throw financialError("Settlement account access changed", 403);
      const row = {
        id: randomUUID(),
        ownerId,
        status: verified ? "VERIFIED" : "IDENTITY_REVIEW",
        version: this.list(ownerId).length + 1,
        encrypted: this.finance.partners.seal({
          bankName: bank.name,
          bankCode: bank.code,
          accountNumber: body.accountNumber,
          accountName: data.account_name.trim(),
        }),
        createdAt: this.finance.ledger.now(),
      };
      this.finance.ledger.audit(
        user.id,
        "BANK_ACCOUNT_VERIFIED",
        row.id,
        null,
        {
          status: row.status,
          bankCode: bank.code,
          lastFour: body.accountNumber.slice(-4),
        },
        "Partner reauthenticated and resolved bank account with provider",
      );
      this.supersede(ownerId, row.id);
      this.finance.save("banks", row);
      return this.visible(row);
    });
  }
  adminSave(actor, body) {
    if (this.finance.ledger.environment === "mock")
      return this.saveRestaurant(actor, body);
    return this.resolveRestaurant(actor, body);
  }
  supersede(ownerId, replacementId) {
    for (const previous of this.finance.list("banks", ownerId)) {
      if (previous.id !== replacementId && previous.status !== "SUPERSEDED")
        this.finance.save("banks", {
          ...previous,
          status: "SUPERSEDED",
          replacedBy: replacementId,
          updatedAt: this.finance.ledger.now(),
        });
    }
  }
  async resolveRestaurant(actor, body) {
    if (!/^\d{10}$/.test(body.accountNumber || ""))
      throw financialError("Enter a 10-digit Nigerian account number");
    const bank = (await this.banks()).find((row) => row.code === body.bankCode);
    if (!bank) throw financialError("Choose a supported bank");
    const resolved = await this.finance.payments.provider.call(
      "/bank/resolve?account_number=" +
        encodeURIComponent(body.accountNumber) +
        "&bank_code=" +
        encodeURIComponent(bank.code),
    );
    if (resolved.account_number !== body.accountNumber || !resolved.account_name)
      throw financialError("Bank verification did not confirm this account", 409);
    return this.saveRestaurant(actor, {
      ...body,
      bankName: bank.name,
      accountName: resolved.account_name,
    });
  }
  saveRestaurant(actor, body) {
    // Restaurants use administrator-reviewed manual bank verification.
    if (!this.finance.getState().vendors.some((row) => row.id === body.ownerId))
      throw financialError("Restaurant not found", 404);
    if (
      !/^\d{10}$/.test(body.accountNumber || "") ||
      !body.bankCode ||
      !body.bankName ||
      !body.accountName ||
      !body.evidenceReference
    )
      throw financialError(
        "Complete the restaurant bank details and verification evidence",
      );
    return this.finance.ledger.atomic(() => {
      const row = {
        id: randomUUID(),
        ownerId: body.ownerId,
        version: this.list(body.ownerId).length + 1,
        status: "IDENTITY_REVIEW",
        createdBy: actor,
        encrypted: this.finance.partners.seal({
          bankName: body.bankName,
          bankCode: body.bankCode,
          accountNumber: body.accountNumber,
          accountName: body.accountName,
        }),
        createdAt: this.finance.ledger.now(),
        evidenceReference: body.evidenceReference,
      };
      this.finance.ledger.audit(
        actor,
        "RESTAURANT_BANK_PROPOSED",
        row.id,
        null,
        this.visible(row),
        body.reason,
      );
      this.supersede(body.ownerId, row.id);
      this.finance.save("banks", row);
      return this.visible(row);
    });
  }
  approve(actor, body) {
    return this.finance.ledger.atomic(() => {
      const previous = this.finance.get("banks", body.id);
      if (
        !previous ||
        previous.status !== "IDENTITY_REVIEW" ||
        previous.ownerId === actor
      )
        throw financialError("Identity and bank ownership review is required", 409);
      if (
        typeof body.evidenceReference !== "string" ||
        body.evidenceReference.length < 10
      )
        throw financialError("Verified identity and bank evidence reference required");
      const next = {
        ...previous,
        status: "VERIFIED",
        approvedBy: actor,
        evidenceReference: body.evidenceReference,
      };
      this.finance.ledger.audit(
        actor,
        "BANK_IDENTITY_APPROVED",
        body.id,
        this.visible(previous),
        this.visible(next),
        body.reason,
      );
      this.finance.save("banks", next);
      return this.visible(next);
    });
  }
  evidence(actor, body) {
    const disputedPayment = body.paymentId
      ? this.finance.payments.get(body.paymentId)
      : null;
    if (
      body.paymentId &&
      (!disputedPayment ||
        disputedPayment.environment !== this.finance.ledger.environment ||
        (disputedPayment.financialVersion !== 2 &&
          disputedPayment.purpose !== "funding") ||
        disputedPayment.status !== "REVERSAL_REVIEW")
    )
      throw financialError("A disputed finance payment is required", 409);
    const withdrawal = disputedPayment
      ? {
          id: disputedPayment.id,
          status: "APPROVED",
          bankId: null,
          amountKobo: disputedPayment.amountMinor,
        }
      : this.finance.get("withdrawals", body.withdrawalId);
    if (!withdrawal || !["APPROVED", "PROCESSING"].includes(withdrawal.status))
      throw financialError("An approved payout is required", 409);
    const bytes = Buffer.from(body.base64 || "", "base64");
    const supported =
      bytes.subarray(0, 5).toString() === "%PDF-" ||
      bytes.subarray(0, 8).toString("hex") === "89504e470d0a1a0a" ||
      bytes.subarray(0, 3).toString("hex") === "ffd8ff";
    if (!supported || bytes.length < 100 || bytes.length > 5 * 1024 * 1024)
      throw financialError("Upload a bank confirmation PDF, JPG or PNG up to 5 MB");
    if (
      !["SUCCESS", "FAILURE"].includes(body.outcome) ||
      typeof body.bankReference !== "string" ||
      body.bankReference.trim().length < 10
    )
      throw financialError("Bank reference and confirmed outcome required");
    return this.finance.ledger.atomic(() => {
      if (
        this.finance
          .list("evidence")
          .some(
            (row) =>
              row.bankReference === body.bankReference ||
              row.digest === createHash("sha256").update(bytes).digest("hex"),
          )
      )
        throw financialError("This settlement evidence was already submitted", 409);
      const row = {
        id: randomUUID(),
        withdrawalId: withdrawal.id,
        target: disputedPayment ? "PAYMENT" : "WITHDRAWAL",
        bankId: withdrawal.bankId,
        amountKobo: withdrawal.amountKobo,
        uploadedBy: actor,
        outcome: body.outcome,
        bankReference: body.bankReference,
        digest: createHash("sha256").update(bytes).digest("hex"),
        encrypted: this.finance.partners.seal({
          base64: bytes.toString("base64"),
          mime:
            bytes.subarray(0, 5).toString() === "%PDF-"
              ? "application/pdf"
              : bytes.subarray(0, 8).toString("hex") === "89504e470d0a1a0a"
                ? "image/png"
                : "image/jpeg",
        }),
        createdAt: this.finance.ledger.now(),
      };
      this.finance.ledger.audit(
        actor,
        "SETTLEMENT_EVIDENCE_UPLOADED",
        row.id,
        null,
        { ...row, encrypted: undefined },
        body.reason,
      );
      this.finance.save("evidence", row);
      return { id: row.id, digest: row.digest };
    });
  }
  details(actor, id, reason) {
    const row = this.finance.get("banks", id);
    if (!row) throw financialError("Bank account not found", 404);
    this.finance.ledger.audit(actor, "BANK_DETAILS_VIEWED", id, null, null, reason);
    return this.finance.partners.open(row.encrypted);
  }
  proof(actor, id, reason) {
    const row = this.finance.get("evidence", id);
    if (!row) throw financialError("Settlement evidence not found", 404);
    this.finance.ledger.audit(
      actor,
      "SETTLEMENT_EVIDENCE_VIEWED",
      id,
      null,
      null,
      reason,
    );
    return {
      ...row,
      encrypted: undefined,
      document: this.finance.partners.open(row.encrypted),
    };
  }
  reviewWithdrawal(actor, body) {
    if (
      this.finance.get("withdrawals", body.id)?.provider === "paystack" &&
      ["PAID", "FAILED"].includes(body.status)
    )
      throw financialError(
        "Reconcile the recorded Paystack transfer instead of overriding its outcome",
        409,
      );
    if (["PAID", "FAILED"].includes(body.status)) {
      const evidence = this.finance.get("evidence", body.evidenceReference);
      const withdrawal = this.finance.get("withdrawals", body.id);
      if (
        !evidence ||
        !withdrawal ||
        evidence.withdrawalId !== body.id ||
        evidence.bankId !== withdrawal.bankId ||
        evidence.amountKobo !== withdrawal.amountKobo ||
        evidence.outcome !== (body.status === "PAID" ? "SUCCESS" : "FAILURE") ||
        body.confirmBankEvidence !== true
      )
        throw financialError(
          "Review the bank evidence and confirm its amount, account and final outcome",
          409,
        );
    }
    return this.finance.reviewWithdrawal(actor, body.id, body);
  }
  resolveDispute(actor, body) {
    return this.finance.ledger.atomic(() => {
      const payment = this.finance.payments.get(body.paymentId);
      const allocation = this.finance.get("allocations", body.paymentId);
      const proof = this.finance.get("evidence", body.evidenceReference);
      if (
        !payment ||
        payment.status !== "REVERSAL_REVIEW" ||
        (allocation?.status !== "DISPUTED" && payment.purpose !== "funding") ||
        !proof ||
        proof.target !== "PAYMENT" ||
        proof.withdrawalId !== payment.id ||
        body.confirmBankEvidence !== true
      )
        throw financialError(
          "Verify the provider's final dispute outcome and evidence",
          409,
        );
      for (const frozen of allocation?.frozen || [])
        this.finance.ledger.transfer(
          `dispute-release:${payment.id}:${frozen.kind}`,
          { kind: frozen.pending, owner: frozen.owner },
          { kind: frozen.kind, owner: frozen.owner },
          frozen.amountKobo,
          { evidenceReference: proof.id },
        );
      if (allocation)
        this.finance.save("allocations", {
          ...allocation,
          status: allocation.previousStatus,
          frozen: [],
        });
      if (proof.outcome === "FAILURE") {
        if (payment.purpose !== "funding")
          this.finance.authorizeRefund(actor, {
            paymentId: payment.id,
            amountKobo: payment.amountMinor,
            reason: body.reason,
          });
        const refund = this.finance.payments.get(payment.id);
        this.finance.refundVerified(refund, payment.amountMinor, proof.bankReference);
        Object.assign(refund, { status: "REVERSED", refundId: proof.bankReference });
        this.finance.payments.save(refund);
      } else {
        if (payment.purpose === "funding")
          this.finance.releaseFundingDispute(payment.id, proof.bankReference);
        this.finance.payments.save({ ...payment, status: "PAID" });
        this.finance.syncBookings(this.finance.store.read());
      }
      this.finance.ledger.audit(
        actor,
        "PAYMENT_DISPUTE_RESOLVED",
        payment.id,
        allocation,
        { outcome: proof.outcome, evidenceReference: proof.id },
        body.reason,
      );
      return {
        paymentId: payment.id,
        status: this.finance.payments.get(payment.id).status,
      };
    });
  }
}
