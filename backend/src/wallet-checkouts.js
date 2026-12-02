import { randomUUID } from "node:crypto";
import { kobo, nairaToKobo, canonical } from "./financial-ledger.js";
import { paymentError } from "./payments.js";
const quotedTotal = (priced) =>
  priced.financialSnapshot?.budgetWorkflowVersion === 2
    ? nairaToKobo(priced.amount)
    : (priced.financialSnapshot?.totalKobo ?? nairaToKobo(priced.amount));

export function fundingBreakdown(totalKobo, availableKobo, providerMinimumKobo = 0) {
  kobo(totalKobo, { positive: true });
  kobo(availableKobo);
  const shortfallKobo = Math.max(0, totalKobo - availableKobo);
  kobo(providerMinimumKobo);
  const roundedShortfallKobo = Number(((BigInt(shortfallKobo) + 99n) / 100n) * 100n);
  const fundingKobo = shortfallKobo
    ? Math.max(roundedShortfallKobo, providerMinimumKobo)
    : 0;
  kobo(fundingKobo);
  const expectedRemainingKobo = Number(
    BigInt(availableKobo) + BigInt(fundingKobo) - BigInt(totalKobo),
  );
  kobo(expectedRemainingKobo);
  return {
    totalKobo,
    availableKobo,
    shortfallKobo,
    fundingKobo,
    expectedRemainingKobo,
    providerMinimumKobo,
    roundedShortfallKobo,
  };
}
export const nairaString = (units) => {
  kobo(units);
  return `${Math.floor(units / 100)}.${String(units % 100).padStart(2, "0")}`;
};

export class WalletCheckouts {
  constructor(
    payments,
    { confirm, findBooking, validate = async () => {}, refreshQuote, now = Date.now },
  ) {
    Object.assign(this, { payments, confirm, findBooking, validate, refreshQuote, now });
    this.db = payments.store.database;
    this.running = new Map();
    payments.checkouts = this;
  }
  all() {
    return this.db
      .prepare(
        "SELECT document FROM checkout_sessions WHERE environment=? ORDER BY rowid DESC",
      )
      .all(this.payments.config.mode)
      .map((row) => JSON.parse(row.document));
  }
  get(id) {
    const row = this.db
      .prepare("SELECT document FROM checkout_sessions WHERE id=? AND environment=?")
      .get(id, this.payments.config.mode);
    return row ? JSON.parse(row.document) : null;
  }
  save(row) {
    this.db
      .prepare(
        "INSERT INTO checkout_sessions VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status,document=excluded.document",
      )
      .run(
        row.id,
        this.payments.config.mode,
        row.customerId,
        row.requestId,
        row.status,
        JSON.stringify(row),
      );
    return row;
  }
  owned(user, id) {
    const row = this.get(id);
    if (user.role !== "customer" || !row || row.customerId !== user.id)
      throw paymentError("Checkout not found", 404);
    return row;
  }
  visible(row) {
    const available = this.payments.availableKobo(
      this.payments.store.read(),
      row.customerId,
    );
    const funding = row.fundingPaymentId ? this.payments.get(row.fundingPaymentId) : null;
    const status =
      row.status === "COMPLETED" ||
      row.status === "COMPLETING" ||
      row.status === "REFUNDED"
        ? row.status
        : row.expiresAt <= this.now()
          ? "EXPIRED"
          : available >= row.totalKobo
            ? "AWAITING_COMPLETION"
            : funding &&
                !funding.paidAt &&
                !["FAILED", "CANCELLED", "EXPIRED"].includes(funding.status)
              ? "FUNDING_PENDING"
              : "AWAITING_FUNDING";
    const { payload, snapshot, financialSnapshot, identity, originalIdentity, ...view } =
      row;
    const breakdown = fundingBreakdown(
      row.totalKobo,
      available,
      this.payments.config.minimumPaymentKobo || 0,
    );
    if (["COMPLETED", "COMPLETING", "REFUNDED"].includes(row.status))
      Object.assign(breakdown, {
        shortfallKobo: 0,
        fundingKobo: 0,
        expectedRemainingKobo: available,
      });
    return {
      ...view,
      bookingPayload: row.payload,
      status,
      ...breakdown,
      fundingPayment: funding ? this.payments.visible(funding) : null,
      payment: row.paymentId
        ? this.payments.visible(this.payments.get(row.paymentId))
        : null,
    };
  }
  list(user) {
    return this.all()
      .filter((row) => row.customerId === user.id)
      .slice(0, 100)
      .map((row) => this.visible(row));
  }
  async open(user, body) {
    if (user.role !== "customer") throw paymentError("Customer account required", 403);
    if (
      !["taxi", "food", "package", "errand"].includes(body.service) ||
      !body.payload ||
      !body.payload.requestId
    )
      throw paymentError("Choose a valid checkout service");
    const requestId = body.payload.requestId;
    if (!/^[A-Za-z0-9_-]{16,100}$/.test(requestId))
      throw paymentError("Use a stable checkout request ID");
    const identity = canonical({ service: body.service, payload: body.payload });
    if (body.payload.serviceBookingId) {
      const existing=this.all().find(row=>row.customerId===user.id && row.service===body.service && row.payload.serviceBookingId===body.payload.serviceBookingId && row.status!=="REFUNDED");
      if(existing) return this.visible(existing);
    }
    const previous = this.all().find(
      (row) => row.customerId === user.id && row.requestId === requestId,
    );
    if (previous) {
      if (previous.identity !== identity && previous.originalIdentity !== identity)
        throw paymentError(
          "Checkout details changed. Preview a new quote and confirm its current price.",
          409,
        );
      return this.visible(previous);
    }
    const priced = await this.payments.quote(user, body.service, body.payload);
    const totalKobo = quotedTotal(priced);
    const available = this.payments.availableKobo(this.payments.store.read(), user.id);
    const row = {
      id: randomUUID(),
      customerId: user.id,
      requestId,
      service: body.service,
      identity,
      totalKobo,
      quotedWalletKobo: available,
      quotedFundingKobo: fundingBreakdown(
        totalKobo,
        available,
        this.payments.config.minimumPaymentKobo || 0,
      ).fundingKobo,
      payload: priced.payload,
      snapshot: priced.snapshot,
      financialSnapshot: priced.financialSnapshot,
      pricing: priced.breakdown,
      status: "AWAITING_FUNDING",
      createdAt: this.now(),
      expiresAt: Math.min(
        this.now() + 30 * 60000,
        priced.snapshot?.expiresAt || Infinity,
      ),
      fundingAttempt: 0,
    };
    return this.payments.commit(() => {
      const existing = this.all().find(
        (item) => item.customerId === user.id && item.requestId === requestId,
      );
      return this.visible(existing || this.save(row));
    });
  }
  async refresh(user, id) {
    const row = this.owned(user, id);
    if (["COMPLETED", "COMPLETING", "REFUNDED"].includes(row.status))
      throw paymentError("This checkout cannot be repriced", 409);
    const payload = await this.refreshQuote(user, row);
    const priced = await this.payments.quote(user, row.service, payload);
    const totalKobo = quotedTotal(priced);
    return this.payments.commit(() => {
      const current = this.owned(user, id);
      if (current.status === "COMPLETING" || current.paymentId)
        throw paymentError("Checkout completion is already processing", 409);
      const next = {
        ...current,
        originalIdentity: current.originalIdentity || current.identity,
        previousTotalKobo: current.totalKobo,
        totalKobo,
        payload: priced.payload,
        snapshot: priced.snapshot,
        financialSnapshot: priced.financialSnapshot,
        pricing: priced.breakdown,
        identity: canonical({ service: row.service, payload }),
        expiresAt: Math.min(
          this.now() + 30 * 60000,
          priced.snapshot?.expiresAt || Infinity,
        ),
        status: "AWAITING_FUNDING",
        repricedAt: this.now(),
      };
      return this.visible(this.save(next));
    });
  }
  async fund(user, id) {
    this.owned(user, id);
    const key = `fund:${id}`;
    if (this.running.has(key)) return this.running.get(key);
    const pending = this.fundAttempt(user, id);
    this.running.set(key, pending);
    try {
      return await pending;
    } finally {
      this.running.delete(key);
    }
  }
  fundingCreated(id, payment) {
    const row = this.get(id);
    if (
      !row ||
      row.customerId !== payment.customerId ||
      row.expiresAt <= this.now() ||
      ["COMPLETING", "COMPLETED", "REFUNDED"].includes(row.status)
    )
      throw paymentError(
        "Checkout changed before funding. Review it before paying.",
        409,
      );
    this.save({ ...row, fundingPaymentId: payment.id });
  }
  async fundAttempt(user, id) {
    const row = this.owned(user, id);
    if (
      row.expiresAt <= this.now() ||
      ["COMPLETED", "COMPLETING", "REFUNDED"].includes(row.status)
    )
      throw paymentError("Review a current checkout before adding money", 409);
    const pending = row.fundingPaymentId && this.payments.get(row.fundingPaymentId);
    if (
      pending &&
      !pending.paidAt &&
      !["FAILED", "CANCELLED", "EXPIRED"].includes(pending.status)
    )
      return this.payments.visible(pending);
    const amount = fundingBreakdown(
      row.totalKobo,
      this.payments.availableKobo(this.payments.store.read(), user.id),
      this.payments.config.minimumPaymentKobo || 0,
    ).fundingKobo;
    if (!amount) return { walletSufficient: true, checkout: this.visible(row) };
    // Reserve a stable attempt before the network call; retries reuse the same receipt.
    await this.payments.commit(() => {
      const current = this.owned(user, id);
      if (current.fundingAttempt === row.fundingAttempt) {
        current.fundingAttempt++;
        this.save(current);
      }
    });
    const current = this.owned(user, id);
    const fundingRequestId = `checkoutfund-${id}-${current.fundingAttempt}`;
    let payment;
    try {
      payment = await this.payments.initiate(
        user,
        { purpose: "funding", requestId: fundingRequestId, amount: nairaString(amount) },
        { checkoutId: id, fundingKind: "checkout_wallet_funding" },
      );
    } catch (error) {
      const saved = this.payments
        .all()
        .find(
          (item) => item.customerId === user.id && item.requestId === fundingRequestId,
        );
      if (saved)
        await this.payments.commit(() => {
          const next = this.owned(user, id);
          next.fundingPaymentId = saved.id;
          this.save(next);
        });
      throw error;
    }
    await this.payments.commit(() => {
      const next = this.owned(user, id);
      next.fundingPaymentId = payment.id;
      this.save(next);
    });
    return payment;
  }
  charged(id, payment) {
    const row = this.get(id);
    if (
      !row ||
      row.customerId !== payment.customerId ||
      row.totalKobo !== payment.amountMinor ||
      row.expiresAt <= this.now() ||
      ["REFUNDED", "COMPLETED"].includes(row.status)
    )
      throw paymentError(
        "Checkout changed or expired before payment. Your wallet has not been charged.",
        409,
      );
    if (!row || (row.paymentId && row.paymentId !== payment.id))
      throw paymentError("Checkout already charged", 409);
    this.save({
      ...row,
      paymentId: payment.id,
      status: "COMPLETING",
      authorizedAt: this.now(),
    });
  }
  async complete(user, id) {
    const current = this.owned(user, id);
    if (current.status === "COMPLETED") return this.visible(current);
    if (current.status === "REFUNDED")
      throw paymentError(
        "This checkout was refunded. Review a new quote before retrying.",
        409,
      );
    if (this.running.has(id)) return this.running.get(id);
    const promise = this.finish(user, current);
    this.running.set(id, promise);
    try {
      return await promise;
    } finally {
      this.running.delete(id);
    }
  }
  async finish(user, row) {
    if (row.status !== "COMPLETING") {
      if (row.expiresAt <= this.now())
        throw paymentError(
          "This quote expired. Review a new price; your wallet funds are safe.",
          409,
        );
      await this.validate(user, row);
      const priced = await this.payments.quote(user, row.service, row.payload);
      if (quotedTotal(priced) !== row.totalKobo)
        throw paymentError(
          "The checkout price changed. Review the new amount before paying.",
          409,
        );
      await this.payments.initiate(
        user,
        {
          purpose: "checkout",
          requestId: `checkoutpay-${row.id}`,
          service: row.service,
          payload: row.payload,
          choice: "wallet",
        },
        { walletCheckout: true, checkoutId: row.id },
      );
      row = this.owned(user, row.id);
    }
    const payment = this.payments.get(row.paymentId);
    let booking = await this.findBooking(user, row, payment);
    try {
      if (!booking) booking = await this.confirm(user, row, payment);
    } catch (error) {
      booking = await this.findBooking(user, row, payment);
      if (!booking) {
        // A durable COMPLETING receipt survives a crash. Definitive booking rejection
        // compensates the wallet; uncertain persistence failures stay retryable.
        if (error.retryablePersistence) {
          throw paymentError(
            "Confirmation is still being recovered. Your payment receipt is saved.",
            503,
          );
        }
        await this.payments.refund(user, payment.id);
        await this.payments.commit(() =>
          this.save({
            ...this.get(row.id),
            status: "REFUNDED",
            failure: "Booking could not be confirmed. Funds returned to wallet.",
          }),
        );
        throw paymentError(
          "Booking could not be confirmed. Your payment was returned to your wallet.",
          409,
        );
      }
    }
    await this.payments.commit(() =>
      this.save({
        ...this.get(row.id),
        status: "COMPLETED",
        bookingId: booking.id,
        booking,
        completedAt: this.now(),
      }),
    );
    return this.visible(this.get(row.id));
  }
  async recover() {
    for (const row of this.all().filter((row) => row.status === "COMPLETING"))
      try {
        await this.complete({ id: row.customerId, role: "customer" }, row.id);
      } catch {}
  }
}
