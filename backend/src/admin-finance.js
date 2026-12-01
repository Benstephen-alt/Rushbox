import { requiresDual } from "./admin-approval-policy.js";
import { nairaToKobo } from "./financial-ledger.js";
import { randomUUID } from "node:crypto";
import { adminError } from "./admin-security.js";
import {
  postLedger,
  walletBalance,
  financialEnvironment,
  inFinancialEnvironment,
} from "./finance.js";
import { payoutAvailable } from "./partner-finance.js";

const kinds = [
  "WALLET_ADJUSTMENT",
  "REFUND",
  "PARTNER_PAYOUT",
  "VENDOR_PAYOUT",
  "COMPANY_COMPENSATION",
  "FLEET_COST",
];
export class AdminFinance {
  constructor(store, accounts, security, deliveryState = () => ({ vendors: [] })) {
    this.store = store;
    this.db = store.database;
    this.accounts = accounts;
    this.security = security;
    this.deliveryState = deliveryState;
  }
  list() {
    return this.db
      .prepare(
        "SELECT document FROM admin_records WHERE collection='financial-requests' ORDER BY rowid DESC",
      )
      .all()
      .map((row) => JSON.parse(row.document));
  }
  save(record) {
    this.db
      .prepare(
        "INSERT INTO admin_records VALUES ('financial-requests', ?, ?) ON CONFLICT(collection,id) DO UPDATE SET document=excluded.document",
      )
      .run(record.id, JSON.stringify(record));
  }
  membership(id) {
    if (typeof id !== "string") return null;
    const row = this.db
      .prepare("SELECT document FROM partner_memberships WHERE user_id=?")
      .get(id);
    return row ? JSON.parse(row.document) : null;
  }
  checkPayout(record, state, excludeId = null) {
    const pending = this.list().filter(
      (request) =>
        request.id !== excludeId &&
        request.kind === record.kind &&
        ["PENDING", "APPROVED"].includes(request.status),
    );
    if (record.kind === "PARTNER_PAYOUT") {
      const member = this.membership(record.userId);
      if (!member) throw adminError("Select an approved partner account.", 400);
      const entries = state.ledger.filter(
        (entry) => inFinancialEnvironment(entry) && entry.driverId === member.driverId,
      );
      const outstanding = entries.reduce(
        (sum, entry) =>
          sum +
          (["commission_receivable", "company_cash_receivable"].includes(entry.kind)
            ? entry.amount
            : ["commission_settled", "company_cash_settled"].includes(entry.kind)
              ? -entry.amount
              : 0),
        0,
      );
      if (outstanding > 0)
        throw adminError(
          "Reconcile outstanding partner cash remittances before requesting a payout.",
          400,
        );
      const reserved = pending
        .filter((request) => request.userId === record.userId)
        .reduce((sum, request) => sum + request.amount, 0);
      if (reserved + record.amount > payoutAvailable(state.ledger, member.driverId))
        throw adminError("Payout exceeds unreserved partner earnings.", 400);
    } else {
      if (!this.deliveryState().vendors.some((vendor) => vendor.id === record.vendorId))
        throw adminError("Vendor not found.", 404);
      const available = state.ledger
        .filter(
          (entry) => inFinancialEnvironment(entry) && entry.vendorId === record.vendorId,
        )
        .reduce(
          (sum, entry) =>
            sum +
            (entry.kind === "vendor_earning"
              ? entry.amount
              : entry.kind === "vendor_payout"
                ? -entry.amount
                : 0),
          0,
        );
      const reserved = pending
        .filter((request) => request.vendorId === record.vendorId)
        .reduce((sum, request) => sum + request.amount, 0);
      if (reserved + record.amount > available)
        throw adminError(
          "Vendor payout exceeds recorded, unreserved payable earnings. Unverified order totals are not payable funds.",
          400,
        );
    }
  }
  request(session, payload) {
    this.security.require(session, "finance");
    payload = {
      ...payload,
      userId: [
        "WALLET_ADJUSTMENT",
        "REFUND",
        "PARTNER_PAYOUT",
        "COMPANY_COMPENSATION",
      ].includes(payload.kind)
        ? payload.userId
        : undefined,
      vendorId: payload.kind === "VENDOR_PAYOUT" ? payload.vendorId : undefined,
      vehicleId: payload.kind === "FLEET_COST" ? payload.vehicleId : undefined,
      captureKey: payload.kind === "REFUND" ? payload.captureKey : undefined,
      reference:
        ["COMPANY_COMPENSATION", "FLEET_COST"].includes(payload.kind) &&
        typeof payload.reference === "string"
          ? payload.reference.trim()
          : undefined,
    };
    return this.store.transaction((state) => {
      if (!kinds.includes(payload.kind))
        throw adminError("Invalid financial request type.", 400);
      if (
        !Number.isSafeInteger(payload.amount) ||
        payload.amount < 1 ||
        payload.amount > 1000000
      )
        throw adminError("Amount must be a whole naira value from 1 to 1,000,000.", 400);
      if (
        typeof payload.reason !== "string" ||
        payload.reason.trim().length < 10 ||
        payload.reason.length > 1000
      )
        throw adminError("A documented reason of 10–1000 characters is required.", 400);
      if (
        typeof payload.requestId !== "string" ||
        !/^[A-Za-z0-9-]{8,80}$/.test(payload.requestId)
      )
        throw adminError("A valid idempotency key is required.", 400);
      if (payload.direction && !["CREDIT", "DEBIT"].includes(payload.direction))
        throw adminError("Invalid adjustment direction.", 400);
      const direction =
        payload.kind === "WALLET_ADJUSTMENT" ? payload.direction || "CREDIT" : "CREDIT";
      const previous = this.list().find(
        (record) => record.requestId === payload.requestId,
      );
      if (previous) {
        if (
          [
            "amount",
            "userId",
            "vendorId",
            "vehicleId",
            "kind",
            "captureKey",
            "reference",
          ].some((key) => (previous[key] ?? "") !== (payload[key] ?? "")) ||
          previous.direction !== direction ||
          previous.maker !== session.userId
        )
          throw adminError("Idempotency key already used for another request.", 409);
        return previous;
      }
      if (
        !["VENDOR_PAYOUT", "FLEET_COST"].includes(payload.kind) &&
        !this.accounts.some((account) => account.id === payload.userId)
      )
        throw adminError("Account not found.", 404);
      const record = {
        id: randomUUID(),
        environment: financialEnvironment(),
        requestId: payload.requestId,
        kind: payload.kind,
        userId: payload.userId || undefined,
        vendorId: payload.vendorId || undefined,
        vehicleId: payload.vehicleId || undefined,
        amount: payload.amount,
        reason: payload.reason.trim(),
        direction,
        captureKey: payload.kind === "REFUND" ? payload.captureKey : undefined,
        reference: payload.reference || undefined,
        maker: session.userId,
        status: "PENDING",
        createdAt: new Date().toISOString(),
      };
      if (["PARTNER_PAYOUT", "VENDOR_PAYOUT"].includes(record.kind))
        this.checkPayout(record, state);
      if (["COMPANY_COMPENSATION", "FLEET_COST"].includes(record.kind)) {
        if (
          typeof payload.reference !== "string" ||
          payload.reference.trim().length < 3 ||
          payload.reference.length > 120
        )
          throw adminError("A period or verified invoice reference is required.", 400);
        record.reference = payload.reference.trim();
        if (record.kind === "COMPANY_COMPENSATION") {
          const member = this.membership(record.userId);
          if (
            !member ||
            member.category !== "COMPANY_FLEET" ||
            member.compensation.type !== "FIXED_PERIOD" ||
            member.compensation.amount !== record.amount
          )
            throw adminError(
              "Compensation must match a company partner's fixed-period policy.",
              400,
            );
          record.driverId = member.driverId;
          record.companyId = member.companyId || undefined;
          record.compensationPolicy = structuredClone(member.compensation);
          record.operationKey = `partner:compensation:${member.driverId}:${record.reference}`;
        } else {
          const vehicleRow =
            typeof record.vehicleId === "string" &&
            this.db
              .prepare("SELECT document FROM fleet_vehicles WHERE id=?")
              .get(record.vehicleId);
          if (!vehicleRow) throw adminError("Select a company fleet vehicle.", 400);
          record.companyId = JSON.parse(vehicleRow.document).companyId;
          record.operationKey = `company-cost:${record.vehicleId}:${record.reference}`;
        }
        if (
          state.ledger.some((entry) => entry.operationKey === record.operationKey) ||
          this.list().some(
            (request) =>
              request.operationKey === record.operationKey &&
              request.status !== "REJECTED",
          )
        )
          throw adminError(
            "This period or invoice reference is already recorded or awaiting approval.",
            409,
          );
      }
      if (record.kind === "REFUND") {
        const capture = state.ledger.find(
          (entry) =>
            inFinancialEnvironment(entry) &&
            entry.operationKey === record.captureKey &&
            entry.kind === "wallet_capture" &&
            entry.customerId === record.userId,
        );
        if (!capture)
          throw adminError("Select an existing captured wallet transaction.", 400);
        const reserved = this.list()
          .filter(
            (request) =>
              request.captureKey === record.captureKey && request.status !== "REJECTED",
          )
          .reduce((sum, request) => sum + request.amount, 0);
        if (reserved + record.amount > capture.amount)
          throw adminError("Refunds exceed the captured payment.", 400);
      }
      this.save(record);
      this.security.audit(session.userId, "FINANCIAL_REQUEST_CREATED", record.id, {
        kind: record.kind,
        amount: record.amount,
      });
      return record;
    });
  }
  decide(session, payload) {
    this.security.require(session, "finance");
    return this.store.transaction((state) => {
      const record = this.list().find((record) => record.id === payload.id);
      if (!record) throw adminError("Financial request not found.", 404);
      if ((record.environment || "legacy") !== financialEnvironment())
        throw adminError(
          "This financial request belongs to a different environment. Review it in its original environment.",
          409,
        );
      const group =
        record.kind === "REFUND"
          ? "refunds"
          : record.kind === "WALLET_ADJUSTMENT"
            ? "walletAdjustments"
            : record.kind === "VENDOR_PAYOUT"
              ? "settlements"
              : "withdrawals";
      if (
        requiresDual(this.db, group, nairaToKobo(record.amount)) &&
        record.maker === session.userId
      )
        throw adminError(
          "The initiating administrator cannot approve this financial request.",
        );
      if (record.status !== "PENDING")
        throw adminError("Request has already been reviewed.", 409);
      if (!["APPROVED", "REJECTED"].includes(payload.decision))
        throw adminError("Choose approve or reject.", 400);
      if (
        typeof payload.reason !== "string" ||
        payload.reason.trim().length < 10 ||
        payload.reason.length > 1000
      )
        throw adminError("Record a review reason of 10–1000 characters.", 400);
      record.checker = session.userId;
      record.reviewReason = payload.reason.trim();
      record.reviewedAt = new Date().toISOString();
      record.status = payload.decision;
      if (payload.decision === "APPROVED") {
        if (["PARTNER_PAYOUT", "VENDOR_PAYOUT"].includes(record.kind))
          this.checkPayout(record, state, record.id);
        else if (["COMPANY_COMPENSATION", "FLEET_COST"].includes(record.kind)) {
          if (state.ledger.some((entry) => entry.operationKey === record.operationKey))
            throw adminError("Period or invoice is already posted.", 409);
          postLedger(state, record.operationKey, {
            kind:
              record.kind === "COMPANY_COMPENSATION"
                ? "company_compensation"
                : "company_operating_cost",
            driverId: record.driverId,
            vehicleId: record.vehicleId,
            companyId: record.companyId,
            amount: record.amount,
            reference: record.reference,
            maker: record.maker,
            actor: session.userId,
            reason: record.reason,
          });
          record.status = "POSTED";
          record.postedAt = record.reviewedAt;
        } else {
          if (
            record.direction === "DEBIT" &&
            walletBalance(state, record.userId) < record.amount
          )
            throw adminError("Debit exceeds the customer's available balance.", 400);
          postLedger(state, `admin-adjustment:${record.id}`, {
            kind: record.direction === "DEBIT" ? "wallet_debit" : "wallet_credit",
            customerId: record.userId,
            amount: record.amount,
            actor: session.userId,
            maker: record.maker,
            reference: record.id,
            captureKey: record.captureKey,
            reason: record.reason,
            source: record.kind,
          });
          record.status = "COMPLETED";
          record.completedAt = record.reviewedAt;
        }
      }
      // Approval reserves a payout; no bank transfer is claimed or posted without
      // a verified provider integration. Cost/compensation entries are accruals.
      this.save(record);
      this.security.audit(session.userId, "FINANCIAL_REQUEST_REVIEWED", record.id, {
        status: record.status,
        reason: record.reviewReason,
      });
      return record;
    });
  }
}
