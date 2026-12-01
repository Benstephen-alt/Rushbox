import { createHash, randomUUID } from "node:crypto";
import { adminError } from "./admin-security.js";
import { requiredFor } from "./admin-permissions.js";

export function approvalPolicy(database) {
  const row = database
    .prepare("SELECT document FROM admin_rbac_settings WHERE id='approval-policy'")
    .get();
  return row ? JSON.parse(row.document) : { enabled: false, thresholdsKobo: {} };
}
export function requiresDual(database, group, amountKobo) {
  const policy = approvalPolicy(database);
  return (
    policy.enabled === true &&
    Number.isSafeInteger(amountKobo) &&
    amountKobo >= (policy.thresholdsKobo[group] ?? 0)
  );
}
const approvalPermission = (group) =>
  group === "refunds"
    ? "finance.refunds.approve"
    : group === "walletAdjustments"
      ? "finance.wallet_adjustments.approve"
      : "finance.withdrawals.approve";
const stable = (value) =>
  JSON.stringify(value, (_key, item) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)))
      : item,
  );
export class AdminApprovalControl {
  constructor(rbac) {
    this.rbac = rbac;
    this.db = rbac.db;
  }
  descriptor(action, body) {
    const context = this.rbac.context;
    if (!context) return null;
    if (["finance-v2/funding-refund", "payments/refund"].includes(action)) {
      const payment = context.payments.get(body.paymentId || body.id);
      if (!payment) throw adminError("Payment not found.", 404);
      return {
        group: "refunds",
        amountKobo: payment.amountMinor,
        target: payment.id,
        state: { status: payment.status, refundDueMinor: payment.refundDueMinor },
        payload:
          action === "payments/refund"
            ? { id: payment.id }
            : { paymentId: payment.id, reason: body.reason },
      };
    }
    if (action === "finance-v2/refund-authorize") {
      const allocation = context.financialRuntime.get("allocations", body.paymentId);
      if (!allocation) throw adminError("Refundable allocation not found.", 404);
      return {
        group: "refunds",
        amountKobo: body.amountKobo,
        target: body.paymentId,
        state: {
          status: allocation.status,
          environment: context.financialRuntime.ledger.environment,
        },
        payload: {
          paymentId: body.paymentId,
          amountKobo: body.amountKobo,
          reason: body.reason,
        },
      };
    }
    if (action === "finance-v2/wallet-adjustment")
      return {
        group: "walletAdjustments",
        amountKobo: body.amountKobo,
        target: body.ownerId,
        state: { environment: context.financialRuntime.ledger.environment },
        payload: {
          ownerId: body.ownerId,
          amountKobo: body.amountKobo,
          direction: body.direction,
          requestId: body.requestId,
          evidenceReference: body.evidenceReference,
          reason: body.reason,
        },
      };
    if (action === "finance-v2/paystack-transfer") {
      const withdrawal = context.financialRuntime.get("withdrawals", body.id);
      if (!withdrawal) throw adminError("Withdrawal not found.", 404);
      return {
        group: withdrawal.kind === "RESTAURANT_AVAILABLE" ? "settlements" : "withdrawals",
        amountKobo: withdrawal.amountKobo,
        target: withdrawal.id,
        state: {
          bankId: withdrawal.bankId,
          bankVersion: withdrawal.bankVersion,
          ownerId: withdrawal.ownerId,
        },
        payload: { id: body.id, reason: body.reason },
      };
    }
    if (action === "finance-v2/restaurant-withdraw")
      return {
        group: "settlements",
        amountKobo: body.amountKobo,
        target: body.ownerId,
        state: { bankId: body.bankId },
        payload: {
          ownerId: body.ownerId,
          bankId: body.bankId,
          amountKobo: body.amountKobo,
          requestId: body.requestId,
          reason: body.reason,
        },
      };
    return null;
  }
  get(id) {
    const row = this.db
      .prepare("SELECT document FROM admin_financial_approvals WHERE id=?")
      .get(id);
    if (!row) throw adminError("Approval request not found.", 404);
    return JSON.parse(row.document);
  }
  save(record) {
    this.db
      .prepare(
        "INSERT INTO admin_financial_approvals VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status,document=excluded.document",
      )
      .run(record.id, record.fingerprint, record.status, stable(record));
  }
  fingerprint(action, descriptor) {
    return createHash("sha256")
      .update(stable({ action, ...descriptor }))
      .digest("hex");
  }
  guard(session, action, body) {
    const descriptor = this.descriptor(action, body);
    if (!descriptor) return null;
    if (!Number.isSafeInteger(descriptor.amountKobo) || descriptor.amountKobo <= 0)
      throw adminError("Select a valid positive financial amount.", 400);
    const executionPermission =
      descriptor.group === "refunds"
        ? "finance.refunds.execute"
        : descriptor.group === "walletAdjustments"
          ? "finance.wallet_adjustments.execute"
          : action === "finance-v2/paystack-transfer"
            ? "finance.payouts.execute"
            : "finance.settlements.manage";
    const forceReview = !session.permissions.includes(executionPermission);
    if (
      !body.approvalId &&
      !forceReview &&
      !requiresDual(this.db, descriptor.group, descriptor.amountKobo) &&
      !(
        action !== "finance-v2/funding-refund" &&
        action !== "payments/refund" &&
        requiresDual(this.db, "highValuePayouts", descriptor.amountKobo)
      )
    )
      return null;
    const fingerprint = this.fingerprint(action, descriptor);
    if (!body.approvalId) {
      let old = this.db
        .prepare(
          "SELECT document FROM admin_financial_approvals WHERE fingerprint=? AND status IN ('PENDING','APPROVED','EXECUTING') ORDER BY rowid DESC LIMIT 1",
        )
        .get(fingerprint);
      old = old && JSON.parse(old.document);
      if (old && old.expiresAt > this.rbac.now())
        return {
          approvalRequired: true,
          id: old.id,
          status: old.status,
          message:
            "This action requires approval from a different authorized administrator.",
        };
      const record = {
        id: randomUUID(),
        fingerprint,
        action,
        ...descriptor,
        maker: session.userId,
        status: "PENDING",
        createdAt: this.rbac.now(),
        expiresAt: this.rbac.now() + 86400000,
      };
      this.save(record);
      this.rbac.security.audit(
        session.userId,
        "FINANCIAL_APPROVAL_REQUESTED",
        record.id,
        {
          action,
          group: record.group,
          amountKobo: record.amountKobo,
          target: record.target,
        },
      );
      return {
        approvalRequired: true,
        id: record.id,
        status: record.status,
        message:
          "No financial action has executed. A different authorized administrator must approve this request.",
      };
    }
    if (!session.permissions.includes(executionPermission))
      throw adminError("You do not have permission to execute this financial action.");
    const record = this.get(body.approvalId);
    if (
      record.status !== "APPROVED" ||
      record.expiresAt <= this.rbac.now() ||
      record.fingerprint !== fingerprint ||
      !record.approvedBy ||
      !this.rbac.security.staff(record.approvedBy)?.active ||
      !this.rbac
        .effective(record.approvedBy)
        .permissions.includes(approvalPermission(record.group)) ||
      record.approvedBy === record.maker
    )
      throw adminError(
        "A matching, unused approval from a different administrator is required.",
        409,
      );
    record.status = "EXECUTING";
    record.executedBy = session.userId;
    this.save(record);
    return { executing: record.id };
  }
  finish(id, result) {
    if (!id) return;
    const record = this.get(id);
    record.status = result ? "EXECUTED" : "REVIEW_REQUIRED";
    record.finishedAt = this.rbac.now();
    this.save(record);
    this.rbac.security.audit(
      record.executedBy,
      result ? "FINANCIAL_APPROVAL_EXECUTED" : "FINANCIAL_APPROVAL_REQUIRES_REVIEW",
      record.id,
      { action: record.action, target: record.target },
    );
  }
  list(session) {
    return this.db
      .prepare(
        "SELECT document FROM admin_financial_approvals ORDER BY rowid DESC LIMIT 200",
      )
      .all()
      .map((row) => JSON.parse(row.document))
      .filter(
        (record) =>
          (session.userId === record.maker &&
            this.rbac.can(session, requiredFor(record.action, "POST", record.payload))) ||
          session.permissions.includes(approvalPermission(record.group)) ||
          this.rbac.can(
            session,
            requiredFor(record.action, "POST", {
              ...record.payload,
              approvalId: record.id,
            }),
          ),
      )
      .map((record) => ({
        id: record.id,
        action: record.action,
        group: record.group,
        amountKobo: record.amountKobo,
        target: record.target,
        maker:
          this.rbac.security.accounts.find((a) => a.id === record.maker)?.name ||
          record.maker,
        makerId: record.maker,
        status:
          record.expiresAt <= this.rbac.now() &&
          ["PENDING", "APPROVED"].includes(record.status)
            ? "EXPIRED"
            : record.status,
        createdAt: record.createdAt,
        approvedBy: record.approvedBy,
        canApprove:
          record.maker !== session.userId &&
          session.permissions.includes(approvalPermission(record.group)),
        canExecute: this.rbac.can(
          session,
          requiredFor(record.action, "POST", {
            ...record.payload,
            approvalId: record.id,
          }),
        ),
        execution: {
          route: record.action,
          body: { ...record.payload, approvalId: record.id },
        },
      }));
  }
  review(session, body) {
    this.rbac.security.requireFreshMfa(session);
    return this.rbac.atomic(() => {
      const record = this.get(body.id);
      if (!session.permissions.includes(approvalPermission(record.group)))
        throw adminError("You do not have financial approval permission.");
      if (record.maker === session.userId)
        throw adminError(
          "The initiating administrator cannot approve their own request.",
        );
      if (record.status !== "PENDING" || record.expiresAt <= this.rbac.now())
        throw adminError("Select a pending, unexpired request.", 409);
      if (
        !["APPROVED", "REJECTED"].includes(body.decision) ||
        typeof body.reason !== "string" ||
        body.reason.trim().length < 10
      )
        throw adminError("Choose a decision and record a review reason.", 400);
      record.status = body.decision;
      record.approvedBy = session.userId;
      record.reviewReason = body.reason.trim();
      record.reviewedAt = this.rbac.now();
      this.save(record);
      this.rbac.security.audit(
        session.userId,
        "FINANCIAL_APPROVAL_" + body.decision,
        record.id,
        {
          reason: record.reviewReason,
          maker: record.maker,
          amountKobo: record.amountKobo,
        },
      );
      return { success: true };
    });
  }
  configure(session, body) {
    this.rbac.requireSuper(session);
    this.rbac.security.requireFreshMfa(session);
    const old = approvalPolicy(this.db);
    if (
      typeof body.enabled !== "boolean" ||
      body.revision !== old.revision ||
      typeof body.reason !== "string" ||
      body.reason.trim().length < 10
    )
      throw adminError("Refresh the policy and record a reason before saving.", 409);
    const thresholdsKobo = {};
    for (const key of [
      "withdrawals",
      "settlements",
      "refunds",
      "walletAdjustments",
      "highValuePayouts",
    ]) {
      const amount = body.thresholdsKobo?.[key];
      if (!Number.isSafeInteger(amount) || amount < 0)
        throw adminError("Use valid non-negative approval thresholds.", 400);
      thresholdsKobo[key] = amount;
    }
    const next = { enabled: body.enabled, thresholdsKobo, revision: old.revision + 1 };
    return this.rbac.atomic(() => {
      this.rbac.setSetting("approval-policy", next);
      this.rbac.security.audit(
        session.userId,
        "FINANCIAL_APPROVAL_POLICY_UPDATED",
        "approval-policy",
        { before: old, after: next, reason: body.reason },
      );
      return { success: true };
    });
  }
}
