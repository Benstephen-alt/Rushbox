import { createHash, randomUUID } from "node:crypto";

export const financialError = (message, status = 400) =>
  Object.assign(new Error(message), { status });
export function kobo(value, { positive = false } = {}) {
  if (!Number.isSafeInteger(value) || value < (positive ? 1 : 0))
    throw financialError("Use a valid integer kobo amount");
  return value;
}
export function nairaToKobo(value) {
  const text =
    typeof value === "number" || typeof value === "string" ? String(value) : "";
  if (!/^\d+(?:\.\d{1,2})?$/.test(text))
    throw financialError("Use an NGN amount with at most two decimals");
  const [whole, fraction = ""] = text.split(".");
  const units = BigInt(whole) * 100n + BigInt(fraction.padEnd(2, "0"));
  if (units > BigInt(Number.MAX_SAFE_INTEGER))
    throw financialError("Amount is too large");
  return Number(units);
}
export function basisPoints(amount, rate) {
  kobo(amount);
  if (!Number.isInteger(rate) || rate < 0 || rate > 10000)
    throw financialError("Percentage must be from 0 to 10000 basis points");
  return kobo(Number((BigInt(amount) * BigInt(rate) + 5000n) / 10000n));
}
export const canonical = (value) =>
  JSON.stringify(value, (_key, item) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)))
      : item,
  );
const accountTypes = {
  PT_CLEARING: ["DEBIT", false],
  TRANSFER_EXPENSE: ["DEBIT", false],
  COMPENSATION_EXPENSE: ["DEBIT", false],
  PARTNER_DEBT: ["DEBIT", true],
  RESTAURANT_DEBT: ["DEBIT", true],
  CUSTOMER_WALLET: ["CREDIT", true],
  CUSTOMER_DISPUTE_PENDING: ["CREDIT", true],
  CUSTOMER_DEBT: ["DEBIT", true],
  DRIVER_PENDING: ["CREDIT", true],
  DRIVER_AVAILABLE: ["CREDIT", true],
  RIDER_PENDING: ["CREDIT", true],
  RIDER_AVAILABLE: ["CREDIT", true],
  RESTAURANT_PENDING: ["CREDIT", true],
  RESTAURANT_AVAILABLE: ["CREDIT", true],
  BOOKING_ESCROW: ["CREDIT", true],
  ERRAND_BUDGET: ["CREDIT", true],
  ERRAND_ADVANCE: ["DEBIT", true],
  WITHDRAWAL_RESERVED: ["CREDIT", true],
  REFUND_PAYABLE: ["CREDIT", true],
  SUBSCRIPTION_RECEIVABLE: ["DEBIT", true],
  CASH_CHARGE_RECEIVABLE: ["DEBIT", true],
  PAYMENT_CLEARING: ["DEBIT", false],
  BANK_CLEARING: ["DEBIT", false],
  PLATFORM_REVENUE: ["CREDIT", false],
  SUBSCRIPTION_REVENUE: ["CREDIT", false],
  SUBSCRIPTION_DEFERRED: ["CREDIT", true],
  PAYMENT_FEES: ["DEBIT", false],
  REFUND_EXPENSE: ["DEBIT", false],
  RECONCILIATION_SUSPENSE: ["CREDIT", false],
};

export class FinancialLedger {
  constructor(store, { environment = "mock", now = Date.now } = {}) {
    if (!["mock", "test", "live", "legacy"].includes(environment))
      throw financialError("Invalid financial environment");
    this.db = store.database;
    this.environment = environment;
    this.now = now;
  }
  atomic(operation) {
    if (this.db.isTransaction) return operation();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  account(kind, owner = "platform") {
    if (!accountTypes[kind] || typeof owner !== "string" || !owner || owner.length > 200)
      throw financialError("Invalid financial account");
    const id = `${this.environment}:${kind}:${owner}`;
    this.db
      .prepare("INSERT OR IGNORE INTO finance_accounts VALUES (?,?,?,?,?,?)")
      .run(
        id,
        this.environment,
        kind,
        owner,
        accountTypes[kind][0],
        Number(accountTypes[kind][1]),
      );
    return id;
  }
  balance(kind, owner = "platform") {
    const row = this.db
      .prepare(
        `SELECT coalesce(sum(CASE WHEN a.normal_side='DEBIT' THEN l.debit_kobo-l.credit_kobo ELSE l.credit_kobo-l.debit_kobo END),0) AS balance
      FROM finance_accounts a JOIN finance_lines l ON a.id=l.account_id JOIN finance_journals j ON j.id=l.journal_id
      WHERE a.environment=? AND a.kind=? AND a.owner_id=? AND j.status='POSTED'`,
      )
      .get(this.environment, kind, owner);
    if (!Number.isSafeInteger(row.balance))
      throw financialError("Balance exceeds supported precision", 409);
    return row.balance;
  }
  post(reference, lines, metadata = {}) {
    if (
      typeof reference !== "string" ||
      reference.length < 5 ||
      reference.length > 240 ||
      !Array.isArray(lines) ||
      lines.length < 2 ||
      lines.length > 100
    )
      throw financialError("A valid balanced journal is required");
    const prepared = lines.map((line) => {
      const debitKobo = kobo(line.debitKobo ?? 0);
      const creditKobo = kobo(line.creditKobo ?? 0);
      if (!((debitKobo > 0 && creditKobo === 0) || (creditKobo > 0 && debitKobo === 0)))
        throw financialError("Each line needs one debit or credit");
      return { kind: line.kind, owner: line.owner ?? "platform", debitKobo, creditKobo };
    });
    const debit = prepared.reduce((sum, line) => sum + BigInt(line.debitKobo), 0n);
    const credit = prepared.reduce((sum, line) => sum + BigInt(line.creditKobo), 0n);
    if (debit !== credit || debit > BigInt(Number.MAX_SAFE_INTEGER))
      throw financialError("Journal must balance exactly");
    const signature = createHash("sha256")
      .update(canonical({ lines: prepared, metadata }))
      .digest("hex");
    return this.atomic(() => {
      const existing = this.db
        .prepare("SELECT * FROM finance_journals WHERE environment=? AND reference=?")
        .get(this.environment, reference);
      if (existing) {
        if (existing.signature !== signature || existing.status !== "POSTED")
          throw financialError(
            "This journal reference has different financial details",
            409,
          );
        return existing.id;
      }
      const id = randomUUID();
      this.db
        .prepare("INSERT INTO finance_journals VALUES (?,?,?,?,?,?,?)")
        .run(
          id,
          this.environment,
          reference,
          signature,
          "DRAFT",
          this.now(),
          canonical(metadata),
        );
      for (const line of prepared)
        this.db
          .prepare(
            "INSERT INTO finance_lines(journal_id,account_id,debit_kobo,credit_kobo) VALUES (?,?,?,?)",
          )
          .run(id, this.account(line.kind, line.owner), line.debitKobo, line.creditKobo);
      this.db.prepare("UPDATE finance_journals SET status='POSTED' WHERE id=?").run(id);
      return id;
    });
  }
  transfer(reference, from, to, amountKobo, metadata = {}) {
    kobo(amountKobo, { positive: true });
    if (
      accountTypes[from.kind]?.[0] !== "CREDIT" ||
      accountTypes[to.kind]?.[0] !== "CREDIT"
    )
      throw financialError("Transfer requires liability accounts");
    return this.post(
      reference,
      [
        { ...from, debitKobo: amountKobo },
        { ...to, creditKobo: amountKobo },
      ],
      metadata,
    );
  }
  journals({ owner, from = 0, to = Number.MAX_SAFE_INTEGER } = {}) {
    return this.db
      .prepare(
        `SELECT DISTINCT j.* FROM finance_journals j JOIN finance_lines l ON l.journal_id=j.id JOIN finance_accounts a ON a.id=l.account_id
      WHERE j.environment=? AND j.status='POSTED' AND j.created_at>=? AND j.created_at<=? AND (? IS NULL OR a.owner_id=?) ORDER BY j.created_at DESC,j.rowid DESC`,
      )
      .all(this.environment, from, to, owner || null, owner || null)
      .map((row) => ({
        ...row,
        metadata: JSON.parse(row.metadata),
        lines: this.db
          .prepare(
            "SELECT a.kind,a.owner_id,l.debit_kobo,l.credit_kobo FROM finance_lines l JOIN finance_accounts a ON a.id=l.account_id WHERE l.journal_id=? ORDER BY l.id",
          )
          .all(row.id),
      }));
  }
  trialBalance() {
    return this.db
      .prepare(
        `SELECT a.kind,a.owner_id,a.normal_side,coalesce(sum(l.debit_kobo),0) AS debitKobo,coalesce(sum(l.credit_kobo),0) AS creditKobo
      FROM finance_accounts a JOIN finance_lines l ON a.id=l.account_id JOIN finance_journals j ON j.id=l.journal_id
      WHERE a.environment=? AND j.status='POSTED' GROUP BY a.id ORDER BY a.kind,a.owner_id`,
      )
      .all(this.environment);
  }
  audit(actor, action, reference, before, after, reason) {
    if (typeof reason !== "string" || reason.trim().length < 10 || reason.length > 1000)
      throw financialError("A documented reason of 10–1000 characters is required");
    const entry = {
      id: randomUUID(),
      actorId: actor,
      action,
      reference,
      before,
      after,
      reason,
      createdAt: this.now(),
    };
    this.db
      .prepare("INSERT INTO finance_audit VALUES (?,?,?,?)")
      .run(entry.id, this.environment, entry.createdAt, canonical(entry));
    return entry;
  }
  migrationReport() {
    const rows = this.db
      .prepare("SELECT document FROM ride_ledger")
      .all()
      .map((row) => JSON.parse(row.document));
    const groups = new Map();
    for (const row of rows) {
      if (row.paymentId) {
        const payment = this.db
          .prepare("SELECT document FROM payment_intents WHERE id=?")
          .get(row.paymentId);
        if (payment && JSON.parse(payment.document).financialVersion === 2) continue;
      }
      const environment = row.environment || "legacy";
      const key = `${environment}:${row.kind}`;
      const group = groups.get(key) || {
        environment,
        kind: row.kind,
        count: 0,
        amountKobo: 0,
        invalidCount: 0,
        status: "REQUIRES_RECONCILIATION",
      };
      group.count++;
      try {
        group.amountKobo = kobo(group.amountKobo + nairaToKobo(row.amount));
      } catch {
        group.invalidCount++;
      }
      groups.set(key, group);
    }
    return {
      environment: this.environment,
      automaticOpeningBalances: false,
      groups: [...groups.values()],
      note: "Historical records remain unchanged. No customer, partner or restaurant funds have been classified as revenue or imported without reconciliation.",
    };
  }
}
