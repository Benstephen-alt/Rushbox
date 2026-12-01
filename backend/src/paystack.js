import { createHmac, timingSafeEqual } from "node:crypto";

const fail = (message, status = 502) => Object.assign(new Error(message), { status });
function sameHex(expected, signature) {
  return (
    typeof signature === "string" &&
    /^[0-9a-f]{128}$/.test(signature) &&
    timingSafeEqual(expected, Buffer.from(signature, "hex"))
  );
}
export function verifyPaystackWebhook(headers, raw, config, now = Date.now()) {
  if (!Buffer.isBuffer(raw) || config.mode === "mock") return false;
  if (config.webhookSecret) {
    const header = headers["paystack-signature"];
    if (typeof header !== "string") return false;
    let timestamp;
    const signatures = [];
    for (const part of header.split(",")) {
      const split = part.indexOf("=");
      const key = part.slice(0, split).trim();
      const value = part.slice(split + 1).trim();
      if (key === "t") {
        if (timestamp !== undefined || !/^\d+$/.test(value)) return false;
        timestamp = value;
      }
      if (key === "v1" && /^whk_[^:]+:/.test(value))
        signatures.push(value.slice(value.indexOf(":") + 1));
    }
    if (!timestamp || Math.abs(now / 1000 - Number(timestamp)) > 300) return false;
    const expected = createHmac("sha512", config.webhookSecret)
      .update(timestamp + ".")
      .update(raw)
      .digest();
    return signatures.some((signature) => sameHex(expected, signature));
  }
  if (!config.secret) return false;
  return sameHex(
    createHmac("sha512", config.secret).update(raw).digest(),
    headers["x-paystack-signature"],
  );
}

export class PaystackProvider {
  constructor(config, fetcher = fetch) {
    this.config = config;
    this.fetcher = fetcher;
  }
  async call(path, body) {
    let response, result;
    try {
      response = await this.fetcher("https://api.paystack.co" + path, {
        method: body ? "POST" : "GET",
        headers: {
          Authorization: `Bearer ${this.config.secret}`,
          "Content-Type": "application/json",
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(20000),
      });
      result = await response.json();
    } catch {
      throw fail(
        "Paystack is temporarily unreachable. Check the payment receipt before retrying.",
        503,
      );
    }
    if (!response.ok || result.status !== true || !result.data)
      throw Object.assign(
        fail(
          "Paystack could not confirm this request. Check payment status and merchant configuration.",
        ),
        {
          // Kept for administrators and reconciliation; never sent to clients.
          providerHttpStatus: response.status,
          providerMessage: String(result?.message || "").slice(0, 200),
          // A 4xx answer means Paystack received and refused the request. Rate
          // limiting and request timeouts stay uncertain.
          providerRejected:
            response.status >= 400 &&
            response.status < 500 &&
            ![408, 429].includes(response.status),
        },
      );
    return result.data;
  }
  async initiate(payment) {
    if (payment.amountMinor < (this.config.minimumPaymentKobo ?? 5000))
      throw fail(
        "Paystack requires at least ₦50 for NGN collection (₦100 for bank transfer). Use your wallet balance or review the funding amount.",
        400,
      );
    const data = await this.call("/transaction/initialize", {
      email: payment.email,
      amount: payment.amountMinor,
      currency: "NGN",
      reference: payment.reference,
      callback_url: `${this.config.origin}/api/payments/return`,
      channels: this.config.methods
        .filter((method) => method !== "banktransfer" || payment.amountMinor >= 10000)
        .map((method) => (method === "banktransfer" ? "bank_transfer" : method)),
      metadata: {
        rushbox_customer: payment.customerId,
        rushbox_payment: payment.id,
        environment: payment.environment,
        rushbox_purpose: payment.fundingKind || payment.purpose,
        checkout_session: payment.checkoutSessionId || null,
      },
    });
    const url = new URL(data.authorization_url);
    if (
      url.protocol !== "https:" ||
      url.hostname !== "checkout.paystack.com" ||
      url.username ||
      url.password ||
      data.reference !== payment.reference
    )
      throw fail("Paystack returned an invalid checkout response");
    return url.href;
  }
  async verify(payment) {
    const data = await this.call(
      `/transaction/verify/${encodeURIComponent(payment.reference)}`,
    );
    let metadata = data.metadata;
    if (typeof metadata === "string") {
      try {
        metadata = JSON.parse(metadata);
      } catch {
        metadata = null;
      }
    }
    if (
      metadata?.rushbox_purpose !== (payment.fundingKind || payment.purpose) ||
      (metadata?.checkout_session || null) !== (payment.checkoutSessionId || null)
    )
      throw fail("Paystack payment purpose does not match the receipt");
    if (
      !Number.isSafeInteger(data.amount) ||
      data.amount <= 0 ||
      data.domain !== this.config.mode
    )
      throw fail("Paystack returned an invalid amount or payment environment");
    // When Paystack passes its charges to the customer, `amount` is the total
    // charged and `requested_amount` is what we asked for. Credit only the
    // requested amount, and accept the extra only when it is covered by
    // Paystack's own reported fee. Any other difference stays held for review.
    let amountMinor = data.amount;
    let customerPaidFeeKobo = 0;
    if (
      Number.isSafeInteger(data.requested_amount) &&
      data.requested_amount > 0 &&
      data.requested_amount < data.amount &&
      Number.isSafeInteger(data.fees) &&
      data.amount - data.requested_amount <= data.fees
    ) {
      amountMinor = data.requested_amount;
      customerPaidFeeKobo = data.amount - data.requested_amount;
    }
    // Normalize provider fields at the boundary; the existing audited ledger engine stays unchanged.
    return {
      id: data.id,
      tx_ref: data.reference,
      amountMinor,
      chargedMinor: data.amount,
      customerPaidFeeKobo,
      amount: amountMinor / 100,
      currency: data.currency,
      status:
        data.status === "success"
          ? "successful"
          : data.status === "abandoned"
            ? "cancelled"
            : data.status,
      customer: data.customer,
      meta: metadata,
      payment_type: data.channel,
      flw_ref: data.reference,
      providerFeeKobo:
        Number.isSafeInteger(data.fees) && data.fees >= 0 ? data.fees : null,
    };
  }
  refund(payment) {
    return this.call("/refund", {
      transaction: payment.providerTransaction,
      amount: payment.refundDueMinor,
      currency: "NGN",
      merchant_note: "RushBox booking adjustment",
    });
  }
  async readRefund(id) {
    const data = await this.call(`/refund/${encodeURIComponent(id)}`);
    if (
      !Number.isSafeInteger(data.amount) ||
      data.currency !== "NGN" ||
      data.domain !== this.config.mode
    )
      throw fail("Paystack returned an invalid refund amount or environment");
    return {
      ...data,
      transaction_id:
        typeof data.transaction === "object" ? data.transaction?.id : data.transaction,
      amountMinor: data.amount,
      amount_refunded: data.amount / 100,
      status: data.status === "processed" ? "successful" : data.status,
    };
  }
  async disable() {
    // Paystack has no hosted transaction-link cancellation endpoint. Local abandonment
    // blocks fulfillment; a late verified charge is recorded as refund due.
  }
}
