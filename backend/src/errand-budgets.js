import { createHash } from "node:crypto";
import { kobo, financialError } from "./financial-ledger.js";

export class ErrandBudgets {
  static maxReceipts = 20;
  constructor(finance, { getOrders, notify = () => {} }) {
    Object.assign(this, { finance, getOrders, notify });
    finance.errandBudgets = this;
  }
  // Admins pass only through the admin portal, which enforces their role
  // permissions; an admin account on the customer API gets no special access.
  owned(user, id) {
    const budget = this.finance.get("budgets", id);
    const order = this.getOrders().find(
      (row) => row.paymentId === id && row.type === "errand",
    );
    const rider = user.role === "partner" && order?.driverId === user.driverId;
    if (
      !budget ||
      budget.custody !== "WALLET_RESERVED" ||
      (!rider && user.id !== budget.ownerId && user.adminPortal !== true)
    )
      throw financialError("Shopping budget not found", 404);
    return { budget, order, rider };
  }
  view(user, id) {
    const { budget } = this.owned(user, id);
    return {
      ...budget,
      expenses: this.finance.list("budgetExpenses").filter((row) => row.budgetId === id),
      requests: this.finance.list("budgetRequests").filter((row) => row.budgetId === id),
      disbursements: this.finance
        .list("budgetDisbursements")
        .filter((row) => row.budgetId === id),
    };
  }
  receipt(user, body) {
    const { rider, order } = this.owned(user, body.id);
    if (!rider || ["completed", "cancelled"].includes(order?.status))
      throw financialError(
        "Only the assigned active rider can upload purchase receipts",
        403,
      );
    if (
      typeof body.data !== "string" ||
      !/^data:(image\/(jpeg|png)|application\/pdf);base64,[A-Za-z0-9+/=]+$/.test(
        body.data,
      ) ||
      body.data.length > 7 * 1024 * 1024
    )
      throw financialError("Use a JPG, PNG or PDF receipt up to 5 MB");
    const bytes = Buffer.from(body.data.split(",")[1], "base64");
    if (
      bytes.length > 5 * 1024 * 1024 ||
      !(
        (body.data.startsWith("data:application/pdf") &&
          bytes.subarray(0, 5).toString() === "%PDF-") ||
        (body.data.startsWith("data:image/png") &&
          bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) ||
        (body.data.startsWith("data:image/jpeg") && bytes[0] === 255 && bytes[1] === 216)
      )
    )
      throw financialError("Invalid receipt file");
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    // A deterministic ID finds a repeated upload with one keyed read. Never list
    // receipts: each row holds an encrypted file of several megabytes.
    const id =
      "receipt-" +
      createHash("sha256")
        .update(`${body.id}\n${user.id}\n${sha256}`)
        .digest("hex")
        .slice(0, 40);
    return this.finance.ledger.atomic(() => {
      if (this.finance.get("budgetReceipts", id)) return { id };
      const budget = this.finance.get("budgets", body.id);
      if ((budget.receiptCount || 0) >= ErrandBudgets.maxReceipts)
        throw financialError(
          `An errand can hold up to ${ErrandBudgets.maxReceipts} receipts. Contact support for more.`,
          409,
        );
      this.finance.save("budgetReceipts", {
        id,
        budgetId: body.id,
        ownerId: user.id,
        sha256,
        encrypted: this.finance.partners.seal({ data: body.data }),
        createdAt: Date.now(),
      });
      this.finance.save("budgets", {
        ...budget,
        receiptCount: (budget.receiptCount || 0) + 1,
      });
      return { id };
    });
  }
  readReceipt(user, id) {
    const row = this.finance.get("budgetReceipts", id);
    if (!row) throw financialError("Receipt not found", 404);
    this.owned(user, row.budgetId);
    return this.finance.partners.open(row.encrypted);
  }
  riderWrite(user, body) {
    return this.finance.ledger.atomic(() => {
      const { budget, order, rider } = this.owned(user, body.id);
      if (
        !rider ||
        ["completed", "cancelled"].includes(order?.status) ||
        budget.status === "RECONCILED"
      )
        throw financialError("Only the assigned active rider may update shopping", 403);
      if (!/^[A-Za-z0-9_-]{16,100}$/.test(body.requestId || ""))
        throw financialError("A stable request reference is required");
      if (
        typeof body.reason !== "string" ||
        body.reason.trim().length < 3 ||
        body.reason.length > 500
      )
        throw financialError(
          "Describe the purchase, unavailable item or additional funds needed",
        );
      const collection = body.action === "expense" ? "budgetExpenses" : "budgetRequests";
      if (
        !["expense", "additional", "unavailable", "shopping-complete"].includes(
          body.action,
        )
      )
        throw financialError("Choose a supported shopping update");
      const id = body.id + ":" + body.requestId;
      const old = this.finance.get(collection, id);
      if (old) {
        if (
          old.action !== body.action ||
          old.reason !== body.reason ||
          old.amountKobo !== (body.amountKobo || 0)
        )
          throw financialError("Request reference already has different details", 409);
        return old;
      }
      const amountKobo = ["expense", "additional"].includes(body.action)
        ? kobo(body.amountKobo, { positive: true })
        : 0;
      if (body.action === "expense") {
        const receipt = this.finance.get("budgetReceipts", body.receiptId);
        if (!receipt || receipt.ownerId !== user.id || receipt.budgetId !== body.id)
          throw financialError("Upload your purchase receipt first");
        const duplicate = this.finance
          .list("budgetExpenses")
          .find((row) => row.receiptId === body.receiptId);
        if (duplicate) {
          if (
            duplicate.budgetId !== body.id ||
            duplicate.amountKobo !== amountKobo ||
            duplicate.reason !== body.reason
          )
            throw financialError(
              "This receipt already belongs to a different expense",
              409,
            );
          return duplicate;
        }
        const committed = this.finance
          .list("budgetExpenses")
          .filter((row) => row.budgetId === body.id && row.status !== "REJECTED")
          .reduce((sum, row) => sum + row.amountKobo, 0);
        if (committed + amountKobo > budget.reservedKobo)
          throw financialError(
            "Expenses exceed the approved shopping budget. Request additional funds first",
            409,
          );
      }
      const row = {
        id,
        budgetId: body.id,
        ownerId: budget.ownerId,
        riderId: user.id,
        action: body.action,
        amountKobo,
        reason: body.reason,
        receiptId: body.receiptId || null,
        status:
          body.action === "additional"
            ? "AWAITING_CUSTOMER"
            : body.action === "expense"
              ? "AWAITING_REVIEW"
              : "RECORDED",
        createdAt: Date.now(),
      };
      this.finance.save(collection, row);
      this.notify(
        budget.ownerId,
        id,
        body.action === "additional"
          ? "Additional shopping funds requested"
          : body.action === "shopping-complete"
            ? "Shopping completed. Purchase reconciliation is pending."
            : "Shopping update available",
        "errand",
        order.id,
      );
      return row;
    });
  }
  approveAdditional(user, body) {
    return this.finance.ledger.atomic(() => {
      const request = this.finance.get("budgetRequests", body.requestId);
      if (!request || request.action !== "additional")
        throw financialError("Shopping request not found", 404);
      const { budget, order } = this.owned(user, request.budgetId);
      if (
        user.role !== "customer" ||
        budget.ownerId !== user.id ||
        !order ||
        ["cancelled", "completed"].includes(order.status) ||
        budget.status === "RECONCILED"
      )
        throw financialError(
          "Only the customer can approve additional funds for an active errand",
          403,
        );
      if (request.status !== "AWAITING_CUSTOMER") return request;
      if (body.approve !== true && body.approve !== false)
        throw financialError("Confirm or decline the additional shopping amount");
      if (body.approve) {
        if (this.finance.ledger.balance("CUSTOMER_WALLET", user.id) < request.amountKobo)
          throw financialError(
            "Top up your wallet before approving these additional shopping funds",
            409,
          );
        this.finance.ledger.post(
          "errand-additional:" + request.id,
          [
            { kind: "CUSTOMER_WALLET", owner: user.id, debitKobo: request.amountKobo },
            { kind: "ERRAND_BUDGET", owner: budget.id, creditKobo: request.amountKobo },
          ],
          { requestId: request.id },
        );
        this.finance.save("budgets", {
          ...budget,
          reservedKobo: kobo(budget.reservedKobo + request.amountKobo),
        });
      }
      const result = this.finance.save("budgetRequests", {
        ...request,
        status: body.approve ? "APPROVED" : "DECLINED",
        approvedAt: Date.now(),
      });
      this.notify(
        request.riderId,
        request.id + ":" + result.status,
        "Customer " + result.status.toLowerCase() + " the additional shopping request",
        "errand",
        order.id,
      );
      return result;
    });
  }
  admin(actor, body) {
    return this.finance.ledger.atomic(() => {
      const budget = this.finance.get("budgets", body.id);
      if (
        !budget ||
        budget.custody !== "WALLET_RESERVED" ||
        budget.status === "RECONCILED"
      )
        throw financialError("Active reserved shopping budget required", 409);
      if (
        typeof body.evidenceReference !== "string" ||
        body.evidenceReference.length < 10 ||
        typeof body.reference !== "string" ||
        !/^[A-Za-z0-9_-]{16,100}$/.test(body.reference)
      )
        throw financialError(
          "Provide a unique operation reference and verified receipt/bank evidence",
        );
      const previous = this.finance.get("budgetDisbursements", body.reference);
      if (previous) {
        if (
          previous.budgetId !== body.id ||
          previous.action !== body.action ||
          previous.amountKobo !== body.amountKobo ||
          previous.evidenceReference !== body.evidenceReference
        )
          throw financialError("Reference already has different financial evidence", 409);
        return previous;
      }
      const amount = kobo(body.amountKobo, { positive: true });
      let next = { ...budget };
      if (body.action === "disburse") {
        const order = this.getOrders().find((row) => row.paymentId === body.id);
        if (!order?.driverId || ["completed", "cancelled"].includes(order.status))
          throw financialError(
            "Assign an active rider before disbursing shopping funds",
            409,
          );
        const available =
          budget.reservedKobo -
          (budget.disbursedKobo || 0) +
          (budget.returnedCashKobo || 0);
        if (amount > available)
          throw financialError("Disbursement exceeds the approved shopping budget", 409);
        this.finance.ledger.post(
          "errand-disburse:" + body.reference,
          [
            { kind: "ERRAND_ADVANCE", owner: body.id, debitKobo: amount },
            { kind: "BANK_CLEARING", creditKobo: amount },
          ],
          { evidenceReference: body.evidenceReference },
        );
        next.disbursedKobo = (next.disbursedKobo || 0) + amount;
      } else if (body.action === "return-cash") {
        if (
          amount >
          (budget.disbursedKobo || 0) -
            (budget.returnedCashKobo || 0) -
            (budget.spentKobo || 0)
        )
          throw financialError("Return exceeds outstanding shopping custody", 409);
        this.finance.ledger.post(
          "errand-cash-return:" + body.reference,
          [
            { kind: "BANK_CLEARING", debitKobo: amount },
            { kind: "ERRAND_ADVANCE", owner: body.id, creditKobo: amount },
          ],
          { evidenceReference: body.evidenceReference },
        );
        next.returnedCashKobo = (next.returnedCashKobo || 0) + amount;
      } else if (body.action === "approve-expense" || body.action === "reject-expense") {
        const expense = this.finance.get("budgetExpenses", body.expenseId);
        if (
          !expense ||
          expense.budgetId !== body.id ||
          expense.status !== "AWAITING_REVIEW" ||
          expense.amountKobo !== amount ||
          !expense.receiptId
        )
          throw financialError(
            "An unreviewed purchase receipt with the exact amount is required",
            409,
          );
        if (body.action === "reject-expense") {
          this.finance.save("budgetExpenses", {
            ...expense,
            status: "REJECTED",
            reviewedBy: actor,
            reviewedAt: Date.now(),
          });
        } else {
          if (
            amount >
            (budget.disbursedKobo || 0) -
              (budget.returnedCashKobo || 0) -
              (budget.spentKobo || 0)
          )
            throw financialError(
              "Record the independently confirmed shopping disbursement before reconciling expenses",
              409,
            );
          this.finance.ledger.post(
            "errand-expense:" + expense.id,
            [
              { kind: "ERRAND_BUDGET", owner: body.id, debitKobo: amount },
              { kind: "ERRAND_ADVANCE", owner: body.id, creditKobo: amount },
            ],
            { receiptId: expense.receiptId, evidenceReference: body.evidenceReference },
          );
          this.finance.save("budgetExpenses", {
            ...expense,
            status: "APPROVED",
            approvedBy: actor,
            reviewedAt: Date.now(),
          });
          next.spentKobo = (next.spentKobo || 0) + amount;
        }
      } else throw financialError("Choose a supported shopping finance operation");
      this.finance.ledger.audit(
        actor,
        "ERRAND_SHOPPING_" + body.action.toUpperCase(),
        body.id,
        budget,
        next,
        body.reason,
      );
      this.finance.save("budgets", next);
      return this.finance.save("budgetDisbursements", {
        id: body.reference,
        budgetId: body.id,
        action: body.action,
        amountKobo: amount,
        evidenceReference: body.evidenceReference,
        actor,
        createdAt: Date.now(),
      });
    });
  }
  release(id, reason) {
    const budget = this.finance.get("budgets", id);
    if (!budget || budget.custody !== "WALLET_RESERVED" || budget.status === "RECONCILED")
      return;
    if (
      (budget.disbursedKobo || 0) -
        (budget.returnedCashKobo || 0) -
        (budget.spentKobo || 0) !==
        0 ||
      this.finance
        .list("budgetExpenses")
        .some((row) => row.budgetId === id && row.status === "AWAITING_REVIEW")
    )
      throw financialError(
        "Shopping receipts and outstanding disbursements must be reconciled before completion or cancellation",
        409,
      );
    return this.finance.ledger.atomic(() => {
      const unused = this.finance.ledger.balance("ERRAND_BUDGET", id);
      if (unused)
        this.finance.ledger.transfer(
          "errand-unused:" + id,
          { kind: "ERRAND_BUDGET", owner: id },
          { kind: "CUSTOMER_WALLET", owner: budget.ownerId },
          unused,
          { reason },
        );
      const next = this.finance.save("budgets", {
        ...budget,
        status: "RECONCILED",
        returnedKobo: unused,
        reconciledAt: Date.now(),
      });
      const order = this.getOrders().find((row) => row.paymentId === id);
      this.notify(
        budget.ownerId,
        "errand-unused:" + id,
        "Shopping budget reconciled. Unused funds returned to your wallet.",
        "errand",
        order?.id,
      );
      return next;
    });
  }
}
