import { nairaToKobo } from "./financial-ledger.js";
import { randomUUID, timingSafeEqual, createHash } from "node:crypto";
import { PaystackProvider, verifyPaystackWebhook } from "./paystack.js";
import { postLedger, walletBalance } from "./finance.js";

const apiRoot = "https://api.flutterwave.com/v3";
const canonical = (value) =>
  JSON.stringify(value, function (key, item) {
    return item && !Array.isArray(item) && typeof item === "object"
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)))
      : item;
  });
const bookingIdentity = (payload) =>
  canonical(
    Object.fromEntries(
      Object.entries(payload || {}).filter(
        ([key]) => !["paymentIntentId", "paymentMethod", "customerId"].includes(key),
      ),
    ),
  );
const stamp = () => new Date().toISOString();
export function paymentError(message, status = 400) {
  return Object.assign(new Error(message), { status });
}
export function minor(value) {
  let units;
  try {
    units = nairaToKobo(value);
  } catch {
    throw paymentError("Enter an NGN amount with at most two decimal places");
  }
  if (units <= 0 || units > 100000000)
    throw paymentError("Use an amount from ₦0.01 to ₦1,000,000");
  return units;
}
export function paymentConfig(env = process.env) {
  if (env.PAYMENT_PROVIDER && env.PAYMENT_PROVIDER !== "paystack")
    throw new Error("New payment collections must use Paystack");
  const mode = env.PAYMENTS_MODE || "mock";
  if (!["mock", "test", "live"].includes(mode))
    throw new Error("PAYMENTS_MODE must be mock, test or live");
  if (env.NODE_ENV === "production" && mode === "mock")
    throw new Error("Mock payments are forbidden in production");
  const secret = env.PAYSTACK_SECRET_KEY || "";
  if (
    env.PAYSTACK_WEBHOOK_SECRET &&
    (!env.PAYSTACK_WEBHOOK_SECRET.startsWith("whsec_") ||
      env.PAYSTACK_WEBHOOK_SECRET.length <= 6)
  )
    throw new Error(
      "PAYSTACK_WEBHOOK_SECRET must be the dedicated whsec_ signing secret",
    );
  if (mode !== "mock" && !secret)
    throw new Error("PAYSTACK_SECRET_KEY is required for Paystack test/live payments");
  if (mode === "test" && !secret.startsWith("sk_test_"))
    throw new Error("Use a Paystack test secret in test mode");
  if (
    mode === "live" &&
    (!secret.startsWith("sk_live_") || env.PAYSTACK_LIVE_ENABLED !== "true")
  )
    throw new Error(
      "Live Paystack payments require a live key and PAYSTACK_LIVE_ENABLED=true",
    );
  if (mode === "live" && ["development", "test"].includes(env.NODE_ENV))
    throw new Error("Live Paystack keys cannot be used in a development/test backend");
  const methods = [
    ...new Set(
      (
        env.PAYSTACK_PAYMENT_METHODS ||
        (mode === "mock" ? "opay,card,banktransfer" : "card,banktransfer")
      )
        .split(",")
        .map((value) => value.trim()),
    ),
  ];
  if (
    !methods.length ||
    methods.some(
      (value) =>
        !(
          mode === "mock"
            ? ["opay", "card", "banktransfer", "bank", "ussd", "qr"]
            : ["card", "banktransfer", "bank", "ussd", "qr"]
        ).includes(value),
    )
  )
    throw new Error("Unsupported Paystack payment method");
  const origin = new URL(env.PAYMENTS_PUBLIC_ORIGIN || "http://127.0.0.1:3000");
  if (
    origin.pathname !== "/" ||
    origin.search ||
    origin.hash ||
    origin.username ||
    origin.password ||
    (mode !== "mock" && origin.protocol !== "https:")
  )
    throw new Error("Use a public HTTPS PAYMENTS_PUBLIC_ORIGIN for Paystack");
  return {
    minimumPaymentKobo:
      mode === "mock"
        ? 0
        : methods.every((method) => method === "banktransfer")
          ? 10000
          : 5000,
    feeBearer: env.PAYSTACK_FEE_BEARER === "customer" ? "customer" : "business",
    walletFirst: true,
    mode,
    secret,
    provider: "paystack",
    webhookSecret: env.PAYSTACK_WEBHOOK_SECRET || "",
    methods,
    origin: origin.origin,
    walletFundingApproved:
      mode !== "live" || env.PAYSTACK_WALLET_FUNDING_APPROVED === "true",
    legacy: {
      secret: env.FLUTTERWAVE_SECRET_KEY || "",
      webhookSecret: env.FLUTTERWAVE_WEBHOOK_SECRET || "",
    },
  };
}
export class FlutterwaveProvider {
  constructor(config, fetcher = fetch) {
    this.config = config;
    this.fetcher = fetcher;
  }
  async call(path, body) {
    let response;
    try {
      response = await this.fetcher(apiRoot + path, {
        method: body ? "POST" : "GET",
        headers: {
          Authorization: `Bearer ${this.config.secret}`,
          "Content-Type": "application/json",
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(20000),
      });
    } catch {
      throw paymentError(
        "Flutterwave is temporarily unreachable. Check this payment before retrying.",
        503,
      );
    }
    const result = await response.json();
    if (!response.ok || result.status !== "success")
      throw paymentError(
        "Flutterwave could not confirm this request. Check merchant enablement and payment status.",
        502,
      );
    return result.data;
  }
  async initiate(payment) {
    const data = await this.call("/payments", {
      tx_ref: payment.reference,
      amount: payment.amountMinor / 100,
      currency: "NGN",
      redirect_url: `${this.config.origin}/api/payments/return`,
      payment_options: this.config.methods.join(","),
      customer: {
        email: payment.email,
        name: payment.customerName,
        phonenumber: payment.phone,
      },
      meta: {
        rushbox_customer: payment.customerId,
        rushbox_payment: payment.id,
        environment: payment.environment,
      },
      customizations: {
        title:
          payment.purpose === "funding" ? "RushBox wallet funding" : "RushBox checkout",
      },
      session_duration: 30,
    });
    const url = new URL(data.link);
    if (url.protocol !== "https:" || url.hostname !== "checkout.flutterwave.com")
      throw paymentError("Flutterwave returned an invalid checkout link", 502);
    return url.href;
  }
  verify(payment, id) {
    return this.call(
      id
        ? `/transactions/${encodeURIComponent(id)}/verify`
        : `/transactions/verify_by_reference?tx_ref=${encodeURIComponent(payment.reference)}`,
    );
  }
  refund(payment) {
    return this.call(
      `/transactions/${encodeURIComponent(payment.providerTransaction)}/refund`,
      {
        amount: payment.refundDueMinor / 100,
        comments: "RushBox booking adjustment",
        callbackurl: `${this.config.origin}/api/payments/webhook`,
      },
    );
  }
  disable(payment) {
    return this.call("/payments/link/disable", { link: payment.checkoutUrl });
  }
  readRefund(id) {
    return this.call(`/refunds/${encodeURIComponent(id)}`);
  }
}
const safeEqual = (a, b) => {
  const first = Buffer.from(a || "");
  const second = Buffer.from(b || "");
  return (
    first.length > 0 && first.length === second.length && timingSafeEqual(first, second)
  );
};
export class PaymentEngine {
  constructor(store, { config = paymentConfig(), provider, quote, now = Date.now } = {}) {
    this.store = store;
    this.config = config;
    this.provider = provider || new PaystackProvider(config);
    this.providerOverride = provider;
    this.legacyProvider = new FlutterwaveProvider({ ...config, ...config.legacy });
    this.quote = quote;
    this.now = now;
    this.initializations = new Map();
    this.commit = (operation) => store.transaction(operation);
  }
  gateway(payment) {
    if (this.providerOverride) return this.providerOverride;
    if ((payment.provider || "flutterwave") === "paystack") return this.provider;
    if (!this.config.legacy?.secret)
      throw paymentError(
        "Historical Flutterwave reconciliation requires its original server credentials",
        503,
      );
    return this.legacyProvider;
  }
  all() {
    return this.store.database
      .prepare("SELECT document FROM payment_intents ORDER BY rowid DESC")
      .all()
      .map((row) => JSON.parse(row.document));
  }
  availableKobo(state, owner) {
    return this.finance?.active()
      ? this.finance.ledger.balance("CUSTOMER_WALLET", owner)
      : Math.round(walletBalance(state, owner, this.config.mode) * 100);
  }
  get(id) {
    const row = this.store.database
      .prepare("SELECT document FROM payment_intents WHERE id=?")
      .get(id);
    return row ? JSON.parse(row.document) : null;
  }
  save(payment) {
    this.store.database
      .prepare(
        "INSERT INTO payment_intents VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET provider_transaction=excluded.provider_transaction,status=excluded.status,document=excluded.document",
      )
      .run(
        payment.id,
        payment.environment,
        payment.customerId,
        payment.requestId,
        payment.reference,
        payment.providerTransaction
          ? `${payment.provider === "paystack" ? "paystack:" : ""}${payment.providerTransaction}`
          : null,
        payment.status,
        JSON.stringify(payment),
      );
  }
  event(payment, action, details = {}) {
    this.store.database
      .prepare("INSERT INTO payment_events VALUES (?,?,?,?)")
      .run(randomUUID(), payment.id, stamp(), JSON.stringify({ action, ...details }));
  }
  visible(payment) {
    const {
      email,
      phone,
      quoteSnapshot,
      payload,
      customerName,
      mockOutcome,
      identity,
      ...value
    } = payment;
    return {
      ...value,
      amount: value.amountMinor / 100,
      fee: 0,
      currency: "NGN",
      simulated: payment.environment === "mock",
      subscriptionId:
        payment.purpose === "subscription" ? payment.payload?.subscriptionId : undefined,
    };
  }
  owned(user, id) {
    const payment = this.get(id);
    if (
      !payment ||
      payment.customerId !== user.id ||
      payment.environment !== this.config.mode
    )
      throw paymentError("Payment not found", 404);
    return payment;
  }
  wallet(user) {
    const state = this.store.read();
    return {
      environment: this.config.mode,
      simulated: this.config.mode === "mock",
      balance: this.availableKobo(state, user.id) / 100,
      debtKobo: this.finance?.active()
        ? this.finance.ledger.balance("CUSTOMER_DEBT", user.id)
        : 0,
      fundingEnabled:
        this.config.mode !== "live" || this.config.walletFundingApproved === true,
      methods: this.config.methods,
      fees: {
        customerFundingFee: 0,
        bearer: this.config.feeBearer || "business",
        note: "RushBox adds no funding fee. Any provider fee is disclosed by Paystack before authorization.",
      },
      checkouts: this.checkouts?.list(user) || [],
      payments: this.all()
        .filter(
          (item) => item.customerId === user.id && item.environment === this.config.mode,
        )
        .slice(0, 100)
        .map((item) => this.visible(item)),
      ledger: this.finance?.active()
        ? this.finance.customerLedger(user.id)
        : state.ledger.filter(
            (item) =>
              item.customerId === user.id &&
              (item.environment || "legacy") === this.config.mode,
          ),
    };
  }
  async initiate(user, body, internal = {}) {
    if (
      this.config.walletFirst &&
      this.config.mode !== "mock" &&
      this.finance &&
      !this.finance.active()
    )
      throw paymentError(
        "Activate the reconciled financial ledger before enabling Paystack collections",
        409,
      );
    if (body.purpose === "checkout" && this.paymentEligibility)
      this.paymentEligibility(user, body.service, body.payload);
    if (
      body.purpose === "checkout" &&
      body.service === "errand" &&
      body.choice !== "wallet"
    )
      throw paymentError(
        "Errands must be fully secured from your wallet before dispatch",
        409,
      );
    if (
      body.purpose === "checkout" &&
      this.config.walletFirst &&
      !internal.walletCheckout
    )
      throw paymentError("Use wallet checkout and explicitly complete payment", 409);
    if (body.purpose === "subscription") {
      if (user.role !== "partner" || !this.finance?.active())
        throw paymentError("Approved partner finance access required", 403);
      this.finance.member(user);
    } else if (user.role !== "customer")
      throw paymentError("Customer account required", 403);
    if (
      body.purpose === "funding" &&
      this.config.mode === "live" &&
      this.config.walletFundingApproved !== true
    )
      throw paymentError(
        "Live wallet funding is unavailable pending provider approval of the wallet use case",
        409,
      );
    if (
      typeof body.requestId !== "string" ||
      !/^[A-Za-z0-9_-]{16,100}$/.test(body.requestId)
    )
      throw paymentError("Use a stable payment request ID");
    if (!["funding", "checkout", "subscription"].includes(body.purpose))
      throw paymentError("Choose funding or checkout");
    const previous = this.all().find(
      (item) =>
        item.customerId === user.id &&
        item.environment === this.config.mode &&
        item.requestId === body.requestId,
    );
    const identity = JSON.stringify({
      purpose: body.purpose,
      service: body.service || null,
      payload: body.payload || null,
      amount: body.purpose === "funding" ? minor(body.amount) : null,
      choice: body.choice || "direct",
    });
    if (previous) {
      if (previous.identity !== identity)
        throw paymentError("This payment request belongs to a different checkout", 409);
      if (previous.status === "INITIALIZING")
        return this.initializations.get(previous.id) || this.visible(previous);
      return this.visible(previous);
    }
    if (body.purpose === "checkout") {
      const sameBooking = this.all().find(
        (item) =>
          item.environment === this.config.mode &&
          item.customerId === user.id &&
          item.service === body.service &&
          item.payload?.requestId === body.payload?.requestId &&
          item.purpose === "checkout",
      );
      if (sameBooking)
        throw paymentError(
          "A payment already exists for this booking. Resume it from Wallet payment history.",
          409,
        );
    }
    if (
      body.purpose === "subscription" &&
      this.all().some(
        (item) =>
          item.environment === this.config.mode &&
          item.customerId === user.id &&
          item.purpose === "subscription" &&
          item.payload?.subscriptionId === body.payload?.subscriptionId &&
          !["FAILED", "CANCELLED", "EXPIRED", "REFUNDED", "ABANDONED"].includes(
            item.status,
          ),
      )
    )
      throw paymentError(
        "Resume the existing subscription payment from payment history",
        409,
      );
    const choice = ["funding", "subscription"].includes(body.purpose)
      ? "direct"
      : body.choice;
    if (!["wallet", "direct"].includes(choice))
      throw paymentError("Choose Wallet or Checkout Directly");
    const email = `${user.email || ""}`.trim().toLowerCase();
    if (this.config.mode !== "mock" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
      throw paymentError("Add a valid email address in Account before paying");
    const period =
      body.purpose === "subscription"
        ? this.finance.get("subscriptions", body.payload?.subscriptionId)
        : null;
    if (
      body.purpose === "subscription" &&
      (!period || period.ownerId !== user.id || period.paymentStatus !== "UNPAID")
    )
      throw paymentError("Unpaid subscription not found", 404);
    const priced = period
      ? {
          amount: period.amountKobo / 100,
          payload: { subscriptionId: period.id },
          snapshot: period,
        }
      : body.purpose === "checkout"
        ? await this.quote(user, body.service, body.payload)
        : null;
    const amountMinor =
      body.purpose === "funding" ? minor(body.amount) : minor(priced.amount);
    if (
      choice === "direct" &&
      this.config.mode !== "mock" &&
      amountMinor < (this.config.minimumPaymentKobo || 5000)
    )
      throw paymentError(
        "This amount is below Paystack's collection minimum. Review the funding amount or use an available wallet balance.",
        400,
      );
    const payment = {
      id: randomUUID(),
      environment: this.config.mode,
      customerId: user.id,
      customerName: user.name,
      email,
      phone: user.phone,
      requestId: body.requestId,
      checkoutSessionId: internal.checkoutId,
      fundingKind:
        internal.fundingKind ||
        (body.purpose === "funding"
          ? "ordinary_wallet_funding"
          : body.purpose === "subscription"
            ? period.group === "taxi"
              ? "taxi_driver_subscription"
              : "delivery_rider_subscription"
            : undefined),
      provider: choice === "wallet" ? "rushbox_wallet" : "paystack",
      feeBearer: choice === "wallet" ? null : this.config.feeBearer || "business",
      reference: `RB-${this.config.mode}-${randomUUID()}`,
      purpose: body.purpose,
      service: body.service || null,
      choice,
      identity,
      amountMinor,
      feeMinor: 0,
      payload: priced?.payload,
      quoteSnapshot: priced?.snapshot,
      pricing: priced?.breakdown,
      financialVersion: this.finance?.active() ? 2 : undefined,
      financialSnapshot: priced?.financialSnapshot,
      createdAt: stamp(),
      expiresAt: this.now() + 30 * 60000,
      status: choice === "wallet" ? "PAID" : "INITIALIZING",
    };
    await this.commit((state) => {
      // Recheck inside the write lock; uniqueness is the last line of defence.
      if (payment.purpose === "checkout" && this.paymentEligibility)
        this.paymentEligibility(user, payment.service, payment.payload);
      if (
        payment.payload?.serviceBookingId &&
        this.all().some(
          (row) =>
            row.id !== payment.id &&
            row.environment === this.config.mode &&
            row.customerId === user.id &&
            row.payload?.serviceBookingId === payment.payload.serviceBookingId &&
            ![
              "FAILED",
              "CANCELLED",
              "EXPIRED",
              "REFUNDED",
              "REVERSED",
              "ABANDONED",
            ].includes(row.status),
        )
      )
        throw paymentError(
          "A payment is already processing for this journey. Resume its existing receipt.",
          409,
        );
      if (payment.choice === "wallet") {
        if (
          this.finance?.active() &&
          this.finance.ledger.balance("CUSTOMER_DEBT", user.id) > 0
        )
          throw paymentError(
            "Resolve the reversed funding balance before paying from your wallet",
            409,
          );
        if (this.availableKobo(state, user.id) < amountMinor)
          throw paymentError("Insufficient wallet balance. Add Funds to continue.", 409);
        postLedger(state, `payment:${payment.id}:debit`, {
          kind: "wallet_debit",
          environment: this.config.mode,
          customerId: user.id,
          amount: amountMinor / 100,
          paymentId: payment.id,
          providerReference: payment.reference,
          description: "Booking payment",
        });
        payment.method = "wallet";
        payment.paidAt = stamp();
      }
      this.save(payment);
      if (internal.fundingKind === "checkout_wallet_funding")
        this.checkouts.fundingCreated(internal.checkoutId, payment);
      if (internal.walletCheckout) this.checkouts.charged(internal.checkoutId, payment);
      this.event(payment, "INITIATED");
      if (payment.choice === "wallet") this.finance?.onPaid(payment);
      if (payment.choice === "wallet") this.applyBalance(state, payment);
    });
    return choice === "direct" ? this.startProvider(payment) : this.visible(payment);
  }
  async startProvider(payment) {
    if (this.config.mode === "mock") {
      await this.commit(() => {
        const current = this.get(payment.id);
        if (current.status === "INITIALIZING") {
          current.status = "PENDING";
          this.save(current);
        }
      });
      return this.visible(this.get(payment.id));
    }
    if (this.initializations.has(payment.id)) return this.initializations.get(payment.id);
    const pending = (async () => {
      try {
        const link = await this.gateway(payment).initiate(payment);
        await this.commit(() => {
          const current = this.get(payment.id);
          if (current.status === "INITIALIZING") {
            current.checkoutUrl = link;
            current.status = "PENDING";
            this.save(current);
          }
        });
        return this.visible(this.get(payment.id));
      } catch (failure) {
        await this.commit(() => {
          const current = this.get(payment.id);
          if (!current.paidAt) {
            current.status = "INITIATION_UNKNOWN";
            this.save(current);
            this.event(current, "INITIATION_UNCONFIRMED");
          }
        });
        throw failure;
      }
    })();
    this.initializations.set(payment.id, pending);
    try {
      return await pending;
    } finally {
      this.initializations.delete(payment.id);
    }
  }
  async simulate(user, id, outcome, method) {
    if (this.config.mode !== "mock") throw paymentError("Simulation is disabled", 403);
    if (
      !["successful", "failed", "pending", "cancelled", "expired"].includes(outcome) ||
      !this.config.methods.includes(method)
    )
      throw paymentError("Choose a valid simulated result and enabled method");
    await this.commit(() => {
      const current = this.owned(user, id);
      if (!current.paidAt) {
        current.mockOutcome = outcome;
        current.method = method;
        this.save(current);
      }
    });
    return this.verify(user, id);
  }
  async verify(user, id, transactionId) {
    const payment = this.owned(user, id);
    if (payment.paidAt) return this.visible(payment);
    let data;
    if (this.config.mode === "mock")
      data = {
        id: `mock-${payment.id}`,
        tx_ref: payment.reference,
        amount: payment.amountMinor / 100,
        currency: "NGN",
        status: payment.mockOutcome || "pending",
        customer: { email: payment.email },
        meta: { rushbox_customer: payment.customerId, rushbox_payment: payment.id },
        payment_type: payment.method || this.config.methods[0],
        flw_ref: `SIMULATED-${payment.id}`,
      };
    else {
      try {
        data = await this.gateway(payment).verify(payment, transactionId);
      } catch (failure) {
        await this.commit(() => {
          const current = this.owned(user, id);
          current.lastCheckedAt = stamp();
          this.save(current);
          this.event(current, "VERIFICATION_UNAVAILABLE");
        });
        throw failure;
      }
    }
    return this.commit((state) => {
      const current = this.owned(user, id);
      if (current.paidAt) return this.visible(current);
      current.lastCheckedAt = stamp();
      const correct =
        data.tx_ref === current.reference &&
        data.currency === "NGN" &&
        (data.amountMinor ?? minor(data.amount)) === current.amountMinor &&
        `${data.customer?.email || ""}`.toLowerCase() === current.email &&
        `${data.meta?.rushbox_customer || ""}` === current.customerId &&
        `${data.meta?.rushbox_payment || ""}` === current.id;
      if (!correct) {
        current.status = "REVIEW_REQUIRED";
        this.save(current);
        this.event(current, "VERIFICATION_MISMATCH");
        return this.visible(current);
      }
      const method =
        data.payment_type === "bank_transfer" ? "banktransfer" : data.payment_type;
      const allowedMethods =
        current.provider === "paystack"
          ? this.config.methods
          : ["opay", "card", "banktransfer"];
      if (!allowedMethods.includes(method)) {
        current.status = "REVIEW_REQUIRED";
        this.save(current);
        this.event(current, "UNEXPECTED_METHOD");
        return this.visible(current);
      }
      current.method = method;
      if (data.status !== "successful") {
        current.status = current.abandoned
          ? "ABANDONED"
          : { failed: "FAILED", cancelled: "CANCELLED", expired: "EXPIRED" }[
              data.status
            ] || "PENDING";
        this.save(current);
        this.event(current, "VERIFIED_STATUS", { status: current.status });
        return this.visible(current);
      }
      if (!data.id) throw paymentError("Provider transaction ID is missing", 502);
      current.providerTransaction = String(data.id);
      current.providerReference = String(data.flw_ref || data.id);
      current.providerFeeKobo = data.providerFeeKobo ?? null;
      // The customer paid Paystack's fee on top, so it is not a RushBox expense.
      if (data.customerPaidFeeKobo > 0) {
        current.feeBearer = "customer";
        current.customerPaidFeeKobo = data.customerPaidFeeKobo;
      }
      current.paidAt = stamp();
      current.status = "PAID";
      this.finance?.onPaid(current);
      if (
        current.feeBearer !== "customer" &&
        this.finance?.active() &&
        Number.isSafeInteger(current.providerFeeKobo) &&
        current.providerFeeKobo > 0
      )
        this.finance.ledger.post(
          `provider-fee:${current.id}`,
          [
            { kind: "PAYMENT_FEES", debitKobo: current.providerFeeKobo },
            { kind: "PAYMENT_CLEARING", creditKobo: current.providerFeeKobo },
          ],
          { paymentId: current.id, provider: current.provider },
        );
      if (current.purpose === "funding")
        postLedger(state, `payment:${current.id}:funding`, {
          kind: "wallet_credit",
          customerId: current.customerId,
          environment: current.environment,
          amount: current.amountMinor / 100,
          paymentId: current.id,
          providerReference: current.providerReference,
          description: `${current.environment === "mock" ? "Simulated " : ""}${current.provider === "paystack" ? "Paystack" : "Flutterwave"} wallet funding`,
        });
      if (current.abandoned && current.purpose === "checkout") {
        current.status = "REFUND_DUE";
        current.refundDueMinor = current.amountMinor;
      }
      this.save(current);
      this.event(current, "VERIFIED_PAID");
      if (!current.abandoned) this.applyBalance(state, current);
      return this.visible(this.get(current.id));
    });
  }
  applyBalance(state, payment) {
    if (!payment.payload?.balanceFor || payment.orderId) return;
    const booking = (payment.service === "taxi" ? state.rides : state.packages).find(
      (item) =>
        item.id === payment.payload.balanceFor && item.customerId === payment.customerId,
    );
    if (
      !booking ||
      !booking.paymentId ||
      Math.round(Number(booking.paymentOutstanding) * 100) !== payment.amountMinor
    ) {
      payment.status = "REVIEW_REQUIRED";
      payment.refundDueMinor = payment.amountMinor;
      this.save(payment);
      this.event(payment, "BALANCE_CONFLICT");
      return;
    }
    booking.paymentOutstanding = 0;
    booking.paymentStatus = "PAID";
    booking.additionalPaymentId = payment.id;
    const original = this.get(booking.paymentId);
    original.outstandingMinor = 0;
    original.status = "PAID";
    original.finalAmountMinor = Math.round(
      Number(booking.finalFare ?? booking.finalFee) * 100,
    );
    if (original.financialVersion === 2)
      this.finance.settlePayment(original, booking, original.finalAmountMinor);
    this.save(original);
    payment.orderId = booking.id;
    payment.orderService = payment.service;
    this.save(payment);
    this.onBalanceSettled?.(state, booking, payment.service);
    this.event(payment, "BALANCE_SETTLED", { orderId: booking.id });
  }
  authorize(user, payload, service) {
    if (!payload.paymentIntentId) return null;
    const payment = this.owned(user, payload.paymentIntentId);
    if (
      payment.status !== "PAID" ||
      payment.purpose !== "checkout" ||
      payment.service !== service ||
      !payment.paidAt ||
      payment.refundDueMinor ||
      payment.refundId
    )
      throw paymentError("Verified booking payment required", 409);
    if (
      payment.payload.requestId !== payload.requestId ||
      payment.payload.quoteId !== payload.quoteId ||
      payment.payload.category !== payload.category ||
      bookingIdentity(payment.payload) !== bookingIdentity(payload)
    )
      throw paymentError("Payment does not match this booking", 409);
    if (!payment.orderId && payment.expiresAt < this.now())
      throw paymentError(
        "Paid quote expired. Open your payment receipt and request a refund before retrying.",
        409,
      );
    return payment;
  }
  bind(payment, order, service) {
    const current = this.get(payment.id);
    if (
      service === "food" ||
      (service === "errand" && current.financialSnapshot?.budgetWorkflowVersion === 2)
    ) {
      order.paymentWorkflowVersion = 3;
      order.paymentSecured = current.status === "PAID" && Boolean(current.paidAt);
    }
    if (current.orderId && current.orderId !== order.id)
      throw paymentError("Payment already belongs to another booking", 409);
    current.orderId = order.id;
    current.orderService = service;
    this.save(current);
    this.event(current, "BOOKING_BOUND", { orderId: order.id });
    Object.assign(order, {
      paymentId: current.id,
      paymentReference: current.reference,
      paymentEnvironment: current.environment,
      prepaidAmount: current.amountMinor / 100,
      paymentMethod:
        current.choice === "wallet"
          ? "prepaid_wallet"
          : current.provider || "flutterwave",
      paymentStatus: "PAID",
    });
  }
  settle(state, booking, amount) {
    const payment = this.get(booking.paymentId);
    if (!payment || !payment.paidAt)
      throw paymentError("Prepaid booking payment record is missing", 409);
    const shoppingCancellation =
      amount === 0 &&
      payment.service === "errand" &&
      payment.financialSnapshot?.budgetWorkflowVersion === 2;
    const finalMinor = shoppingCancellation
      ? Math.min(
          payment.financialSnapshot.purchaseBudgetKobo,
          this.finance.get("budgets", payment.id)?.spentKobo || 0,
        )
      : amount === 0
        ? 0
        : minor(amount);
    if (payment.financialVersion === 2) {
      if (payment.finalAmountMinor === finalMinor)
        return booking.paymentStatus !== "ADJUSTMENT_DUE";
      const settled = this.finance.settlePayment(
        payment,
        booking,
        shoppingCancellation ? 0 : finalMinor,
      );
      if (!settled) {
        const outstanding = finalMinor - payment.amountMinor;
        Object.assign(booking, {
          paymentStatus: "ADJUSTMENT_DUE",
          paymentOutstanding: outstanding / 100,
        });
        Object.assign(payment, {
          status: "ADJUSTMENT_DUE",
          outstandingMinor: outstanding,
        });
      } else {
        const refund = Math.max(0, payment.amountMinor - finalMinor);
        Object.assign(payment, {
          finalAmountMinor: finalMinor,
          refundDueMinor: payment.choice === "direct" ? refund : 0,
          status:
            payment.choice === "direct" && refund
              ? "REFUND_DUE"
              : finalMinor
                ? "PAID"
                : "REFUNDED",
        });
        booking.paymentStatus = finalMinor
          ? refund && payment.choice === "direct"
            ? "PAID_REFUND_PENDING"
            : "PAID"
          : payment.status;
        if (shoppingCancellation && finalMinor && refund && payment.choice === "wallet")
          booking.paymentStatus = payment.status = "PARTIALLY_REFUNDED";
      }
      this.save(payment);
      return settled;
    }
    if (payment.finalAmountMinor === finalMinor)
      return booking.paymentStatus !== "ADJUSTMENT_DUE";
    const delta = finalMinor - payment.amountMinor;
    if (payment.choice === "wallet") {
      if (
        delta > 0 &&
        walletBalance(state, payment.customerId, payment.environment) * 100 < delta
      ) {
        booking.paymentStatus = "ADJUSTMENT_DUE";
        booking.paymentOutstanding = delta / 100;
        payment.status = "ADJUSTMENT_DUE";
        payment.outstandingMinor = delta;
        this.save(payment);
        return false;
      }
      if (delta)
        postLedger(state, `payment:${payment.id}:adjustment`, {
          kind: delta > 0 ? "wallet_debit" : "wallet_credit",
          environment: payment.environment,
          customerId: payment.customerId,
          amount: Math.abs(delta) / 100,
          paymentId: payment.id,
          description: "Booking final fare adjustment",
        });
      booking.paymentStatus = finalMinor ? "PAID" : "REFUNDED";
      payment.status = booking.paymentStatus;
    } else if (delta < 0) {
      payment.refundDueMinor = -delta;
      payment.status = "REFUND_DUE";
      booking.paymentStatus = "PAID_REFUND_PENDING";
    } else if (delta > 0) {
      booking.paymentStatus = "ADJUSTMENT_DUE";
      booking.paymentOutstanding = delta / 100;
      payment.status = "ADJUSTMENT_DUE";
      payment.outstandingMinor = delta;
      this.save(payment);
      return false;
    } else booking.paymentStatus = "PAID";
    payment.finalAmountMinor = finalMinor;
    this.save(payment);
    this.event(payment, "FARE_RECONCILED", { finalAmountMinor: finalMinor });
    return true;
  }
  async abandon(user, id) {
    const payment = this.owned(user, id);
    if (payment.paidAt)
      throw paymentError("Refund a verified payment before editing this booking", 409);
    if (payment.purpose !== "checkout")
      throw paymentError("Only an unpaid booking checkout can be released", 409);
    if (this.config.mode !== "mock" && payment.checkoutUrl)
      await this.gateway(payment).disable(payment);
    return this.commit(() => {
      const current = this.owned(user, id);
      if (current.paidAt)
        throw paymentError(
          "Payment settled while cancelling; reconcile its receipt",
          409,
        );
      current.abandoned = true;
      current.status = "ABANDONED";
      this.save(current);
      this.event(current, "CHECKOUT_RELEASED");
      return this.visible(current);
    });
  }
  async refundFunding(actor, body) {
    this.finance.requireActive();
    const payment = this.get(body.paymentId);
    if (
      !payment ||
      payment.provider !== "paystack" ||
      payment.purpose !== "funding" ||
      !payment.paidAt ||
      payment.environment !== this.config.mode ||
      actor === payment.customerId ||
      typeof body.reason !== "string" ||
      body.reason.trim().length < 10
    )
      throw paymentError(
        "A verified funding payment and documented refund authorization are required",
        409,
      );
    await this.commit(() => {
      const current = this.get(payment.id);
      if (current.refundAuthorizationId) return;
      if (this.availableKobo(this.store.read(), current.customerId) < current.amountMinor)
        throw paymentError(
          "Funding has been spent or reserved. Financial review is required before an external refund.",
          409,
        );
      this.finance.freezePayment(current);
      current.refundAuthorizationId = "funding-refund-" + current.id;
      current.refundDueMinor = current.amountMinor;
      this.save(current);
      this.finance.ledger.audit(
        actor,
        "FUNDING_REFUND_AUTHORIZED",
        current.id,
        null,
        { amountKobo: current.amountMinor },
        body.reason,
      );
    });
    return this.refund({ id: payment.customerId }, payment.id, {
      fundingAuthorized: true,
    });
  }
  async refund(user, id, internal = {}) {
    const payment = this.owned(user, id);
    if (payment.purpose === "subscription" && !(payment.refundDueMinor > 0))
      throw paymentError("This subscription has no verified refundable overpayment", 409);
    if (
      !payment.paidAt ||
      !(internal.fundingAuthorized ? ["funding"] : ["checkout", "subscription"]).includes(
        payment.purpose,
      )
    )
      throw paymentError("Only verified booking payments can be refunded", 409);
    if (!payment.orderId && !payment.refundAuthorizationId) {
      payment.refundDueMinor = payment.amountMinor;
    }
    if (!(payment.refundDueMinor > 0))
      throw paymentError("No refundable booking adjustment is recorded", 409);
    // Wallet refunds are ledger reversals, never a synthetic provider transaction.
    if (payment.choice === "wallet")
      return this.commit((state) => {
        const current = this.owned(user, id);
        if (current.orderId && !current.refundAuthorizationId)
          throw paymentError(
            "A bound booking refund must follow its recorded cancellation policy",
            409,
          );
        if (current.status !== "REFUNDED") {
          if (current.financialVersion === 2)
            this.finance.refundVerified(
              current,
              current.refundDueMinor || current.amountMinor,
              `wallet-refund-${current.id}`,
            );
          postLedger(state, `payment:${id}:unbound-refund`, {
            kind: "wallet_credit",
            environment: current.environment,
            customerId: user.id,
            amount: (current.refundDueMinor || current.amountMinor) / 100,
            paymentId: id,
            description: "Unfulfilled booking refund",
          });
          current.status = "REFUNDED";
          this.save(current);
          this.event(current, "REFUNDED");
        }
        return this.visible(current);
      });
    const claimed = await this.commit(() => {
      const current = this.owned(user, id);
      if (current.orderId && !(current.refundDueMinor > 0))
        throw paymentError("No eligible refund is recorded", 409);
      if (
        current.refundId ||
        current.status === "REFUND_REQUESTING" ||
        current.status === "REFUNDED"
      )
        return false;
      Object.assign(current, {
        refundDueMinor: payment.refundDueMinor,
        status: "REFUND_REQUESTING",
      });
      this.save(current);
      this.event(current, "REFUND_REQUESTED");
      return true;
    });
    if (!claimed) return this.visible(this.get(id));
    const current = this.get(id);
    if (current.refundId || current.status === "REFUNDED") return this.visible(current);
    if (this.config.mode === "mock")
      return this.commit(() => {
        const next = this.get(id);
        next.status = "REFUNDED";
        next.refundId = `mock-refund-${id}`;
        this.finance?.refundVerified(next, next.refundDueMinor, next.refundId);
        this.save(next);
        this.event(next, "SIMULATED_REFUND");
        return this.visible(next);
      });
    // An unknown refund response is left for reconciliation, not resubmitted automatically.

    const result = await this.gateway(payment).refund(current);
    if (!result.id)
      throw paymentError(
        "Refund submission is unconfirmed. Reconcile the original payment before retrying.",
        502,
      );
    return this.commit(() => {
      const next = this.get(id);
      next.refundId = String(result.id);
      next.status = "REFUND_PENDING";
      this.save(next);
      this.event(next, "REFUND_ACCEPTED");
      return this.visible(next);
    });
  }
  async reconcileRefund(user, id) {
    const payment = this.owned(user, id);
    if (
      this.config.mode === "mock" ||
      !payment.refundId ||
      ["REFUNDED", "REVERSED"].includes(payment.status)
    )
      return this.visible(payment);
    const result = await this.gateway(payment).readRefund(payment.refundId);
    return this.commit((state) => {
      const next = this.get(id);
      const amount = result.amount_refunded ?? result.AmountRefunded;
      const transaction = result.transaction_id ?? result.TransactionId ?? result.tx_id;
      if (
        String(transaction) !== next.providerTransaction ||
        (result.amountMinor ?? minor(amount)) !== next.refundDueMinor
      )
        throw paymentError("Refund requires manual reconciliation", 409);
      if (
        [
          "completed-bank-transfer",
          "completed-momo",
          "completed-mpgs",
          "completed-offline",
          "successful",
        ].includes(result.status)
      ) {
        next.status = next.purpose === "funding" ? "REVERSED" : "REFUNDED";
        this.finance?.refundVerified(
          next,
          next.purpose === "funding" ? next.amountMinor : next.refundDueMinor,
          next.refundId,
        );
        if (next.purpose === "funding")
          postLedger(state, `payment:${next.id}:reversal`, {
            kind: "wallet_debit",
            environment: next.environment,
            customerId: next.customerId,
            amount: next.amountMinor / 100,
            paymentId: next.id,
            description: `Verified ${next.provider === "paystack" ? "Paystack" : "Flutterwave"} funding reversal`,
          });
      } else if (result.status === "failed") {
        next.status = "REFUND_FAILED";
        if (next.purpose === "funding")
          this.finance?.releaseFundingDispute(next.id, "verified-refund-failure");
      }
      this.save(next);
      this.event(next, "REFUND_CHECKED", { status: next.status });
      return this.visible(next);
    });
  }
  async reconcileFees(user, id) {
    const payment = this.owned(user, id);
    if (payment.choice === "wallet") return this.visible(payment);
    if (!payment.paidAt || payment.provider !== "paystack" || this.config.mode === "mock")
      return this.verify(user, id);
    const data = await this.gateway(payment).verify(payment);
    if (
      String(data.id) !== payment.providerTransaction ||
      data.tx_ref !== payment.reference ||
      data.currency !== "NGN" ||
      (data.amountMinor ?? minor(data.amount)) !== payment.amountMinor
    )
      throw paymentError(
        "Provider reconciliation does not match the original receipt",
        409,
      );
    const fee = data.providerFeeKobo;
    if (!Number.isSafeInteger(fee) || fee < 0) return this.visible(payment);
    return this.commit(() => {
      const current = this.owned(user, id);
      if (current.providerFeeKobo != null && current.providerFeeKobo !== fee)
        throw paymentError(
          "Provider fee changed. An audited reconciliation adjustment is required",
          409,
        );
      if (current.feeBearer !== "customer" && this.finance?.active() && fee > 0)
        this.finance.ledger.post(
          `provider-fee:${current.id}`,
          [
            { kind: "PAYMENT_FEES", debitKobo: fee },
            { kind: "PAYMENT_CLEARING", creditKobo: fee },
          ],
          { paymentId: current.id, provider: current.provider },
        );
      current.providerFeeKobo = fee;
      current.feeVerifiedAt = stamp();
      this.save(current);
      return this.visible(current);
    });
  }

  async webhook(headers, body, rawBody) {
    const legacy = Boolean(headers["verif-hash"]);
    const legacySecret = this.config.legacy?.webhookSecret;
    const authenticated =
      this.config.mode !== "mock" &&
      (legacy
        ? safeEqual(headers["verif-hash"], legacySecret)
        : verifyPaystackWebhook(headers, rawBody, this.config, this.now()));
    if (!authenticated) throw paymentError("Invalid payment webhook authentication", 401);
    if (body == null) {
      try {
        body = JSON.parse(rawBody.toString("utf8"));
      } catch {
        throw paymentError("Invalid payment event", 400);
      }
    }
    if (!body || typeof body !== "object" || Array.isArray(body))
      throw paymentError("Invalid payment event", 400);
    if (legacy && !body.event && body.TransactionId && body.id)
      body = { event: "refund.completed", data: body };
    const eventHash = createHash("sha256")
      .update(rawBody || JSON.stringify(body))
      .digest("hex");
    const provider = legacy ? "flutterwave" : "paystack";
    const previous = this.store.database
      .prepare(
        "SELECT status FROM provider_webhook_events WHERE provider=? AND event_hash=?",
      )
      .get(provider, eventHash);
    if (previous?.status === "PROCESSED") return { received: true };
    const event = {
      event: body.event,
      data: {
        id: body.data?.id,
        reference: body.data?.reference,
        tx_ref: body.data?.tx_ref,
        transaction: body.data?.transaction,
        TransactionId: body.data?.TransactionId || body.TransactionId,
        transaction_id: body.data?.transaction_id,
      },
    };
    this.store.database
      .prepare(
        "INSERT INTO provider_webhook_events VALUES(?,?,?,?) ON CONFLICT(provider,event_hash) DO UPDATE SET status=excluded.status",
      )
      .run(
        provider,
        eventHash,
        "PROCESSING",
        JSON.stringify({
          body: event,
          legacy,
          environment: this.config.mode,
          receivedAt: stamp(),
        }),
      );
    try {
      await this.processEvent(legacy, event);
      this.store.database
        .prepare(
          "UPDATE provider_webhook_events SET status='PROCESSED' WHERE provider=? AND event_hash=?",
        )
        .run(provider, eventHash);
    } catch (error) {
      this.store.database
        .prepare(
          "UPDATE provider_webhook_events SET status='FAILED' WHERE provider=? AND event_hash=?",
        )
        .run(provider, eventHash);
      throw error;
    }
    return { received: true };
  }
  async retryEvents() {
    const pending = this.store.database
      .prepare(
        "SELECT * FROM provider_webhook_events WHERE status != 'PROCESSED' AND json_extract(document,'$.environment')=? LIMIT 20",
      )
      .all(this.config.mode);
    for (const row of pending)
      try {
        const event = JSON.parse(row.document);
        await this.processEvent(event.legacy, event.body);
        this.store.database
          .prepare(
            "UPDATE provider_webhook_events SET status='PROCESSED' WHERE provider=? AND event_hash=?",
          )
          .run(row.provider, row.event_hash);
      } catch {}
  }
  async processEvent(legacy, body) {
    if (!legacy && /^transfer\.(success|failed|reversed)$/.test(body.event || "")) {
      await this.onTransferEvent?.(body);
      return { received: true };
    }

    const payment = this.all().find(
      (item) =>
        item.environment === this.config.mode &&
        (legacy
          ? (item.provider || "flutterwave") === "flutterwave"
          : item.provider === "paystack") &&
        (item.reference === (body.data?.reference || body.data?.tx_ref) ||
          item.providerTransaction ===
            String(
              body.data?.transaction?.id ||
                body.data?.transaction ||
                body.data?.TransactionId ||
                body.data?.transaction_id ||
                "",
            )),
    );
    if (!payment) return { received: true };
    const user = { id: payment.customerId };
    if (body.event === (legacy ? "charge.completed" : "charge.success"))
      await this.verify(user, payment.id, body.data?.id);
    else if (body.event?.includes("refund")) {
      if (body.data?.id && !payment.refundId)
        await this.commit(() => {
          const next = this.get(payment.id);
          next.refundId = String(body.data.id);
          next.refundDueMinor =
            next.purpose === "funding" ? next.amountMinor : next.refundDueMinor;
          this.save(next);
        });
      await this.reconcileRefund(user, payment.id);
    } else
      await this.commit(() => {
        const current = this.get(payment.id);
        if (/chargeback|reversal|dispute/i.test(String(body.event))) {
          current.status = "REVERSAL_REVIEW";
          this.finance?.freezePayment(current);
          current.reviewReason = String(body.event).slice(0, 100);
          this.save(current);
        }
        this.event(current, "PROVIDER_EVENT_REVIEW", {
          event: String(body.event || "unknown").slice(0, 100),
        });
      });
    return { received: true };
  }
}
