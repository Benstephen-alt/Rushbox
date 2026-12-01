import {
  randomInt,
  randomBytes,
  createHash,
  timingSafeEqual,
  scryptSync,
} from "node:crypto";
import { normalizePhone } from "./auth.js";

const hash = (value) => createHash("sha256").update(value).digest("hex");
const fail = (message, status = 400) => Object.assign(new Error(message), { status });
const equal = (a, b) =>
  typeof a === "string" &&
  typeof b === "string" &&
  a.length === b.length &&
  timingSafeEqual(Buffer.from(a), Buffer.from(b));

export function termiiConfiguration(env = process.env) {
  const mode = env.TERMII_MODE || "mock";
  if (!["mock", "live"].includes(mode)) throw fail("Invalid Termii mode", 503);
  if (mode === "mock" && env.NODE_ENV === "production")
    throw fail("Mock SMS verification cannot run in production", 503);
  const baseUrl = env.TERMII_BASE_URL || "";
  const channel = env.TERMII_CHANNEL || "generic";
  let validUrl = false;
  try {
    const url = new URL(baseUrl);
    validUrl =
      url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      (url.hostname === "termii.com" || url.hostname.endsWith(".termii.com"));
  } catch {}
  const limit = (value, fallback) => {
    const number = Number(value);
    return Number.isInteger(number) && number > 0 ? number : fallback;
  };
  return {
    mode,
    // Service-wide caps bound SMS spend even when an attacker rotates IPs and numbers.
    globalHourlyLimit: limit(env.OTP_GLOBAL_HOURLY_LIMIT, 60),
    globalDailyLimit: limit(env.OTP_GLOBAL_DAILY_LIMIT, 300),
    baseUrl: baseUrl.replace(/\/$/, ""),
    channel,
    apiKey: env.TERMII_API_KEY || "",
    sender: env.TERMII_SENDER_ID || "",
    configured:
      mode === "mock" ||
      Boolean(
        validUrl &&
        env.TERMII_API_KEY &&
        env.TERMII_SENDER_ID &&
        ["generic", "dnd"].includes(channel),
      ),
  };
}

export class TermiiProvider {
  constructor(config, fetcher = fetch) {
    this.config = config;
    this.fetcher = fetcher;
  }
  async request(path, body) {
    if (!this.config.configured)
      throw fail("SMS verification is not configured. Please contact support.", 503);
    let response;
    try {
      response = await this.fetcher(`${this.config.baseUrl}/api/sms/otp/${path}`, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(15000),
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ api_key: this.config.apiKey, ...body }),
      });
      if (!response.ok) throw new Error("Provider rejected request");
      return await response.json();
    } catch {
      throw fail("SMS provider unavailable. Please wait before trying again.", 503);
    }
  }
  async send(phone, purpose) {
    const result = await this.request("send", {
      pin_type: "NUMERIC",
      message_type: "NUMERIC",
      to: phone.slice(1),
      from: this.config.sender,
      channel: this.config.channel,
      pin_attempts: 5,
      pin_time_to_live: 5,
      pin_length: 6,
      pin_placeholder: "<CODE>",
      message_text:
        purpose === "PASSWORD_RESET"
          ? "Your RushBox password reset code is <CODE>. It expires in 5 minutes. Do not share this code with anyone."
          : "Your RushBox verification code is <CODE>. It expires in 5 minutes. Do not share this code.",
    });
    const id = result.pinId || result.pin_id;
    if (typeof id !== "string" || !id || result.smsStatus !== "Message Sent")
      throw fail("The SMS could not be sent. Please try again later.", 503);
    return id;
  }
  async notifyPasswordChanged(phone) {
    if (!this.config.configured) throw fail("SMS provider unavailable", 503);
    try {
      const response = await this.fetcher(this.config.baseUrl + "/api/sms/send", {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(15000),
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          api_key: this.config.apiKey,
          to: phone.slice(1),
          from: this.config.sender,
          channel: this.config.channel,
          type: "plain",
          sms: "Your RushBox password was changed. If this was not you, contact RushBox support immediately. Never share your password or verification codes.",
        }),
      });
      const result = await response.json();
      if (!response.ok || !result.message_id) throw new Error("SMS not accepted");
    } catch {
      throw fail("Password change notification could not be confirmed", 503);
    }
  }
  async verify(providerId, code, phone) {
    const result = await this.request("verify", { pin_id: providerId, pin: code });
    return (
      (result.verified === true || result.verified === "True") &&
      (!result.msisdn || String(result.msisdn).replace(/^\+/, "") === phone.slice(1))
    );
  }
}

export class PhoneVerification {
  constructor(
    store,
    {
      config = termiiConfiguration(),
      now = Date.now,
      provider,
      mockSink = () => {},
    } = {},
  ) {
    this.db = store.database;
    this.config = config;
    this.now = now;
    this.provider = provider || new TermiiProvider(config);
    this.mockSink = mockSink;
    this.queue = Promise.resolve();
  }
  get(id) {
    if (typeof id !== "string" || id.length > 100)
      throw fail("Verification request not found", 404);
    const row = this.db.prepare("SELECT document FROM otp_challenges WHERE id=?").get(id);
    if (!row) throw fail("Verification request not found", 404);
    const item = JSON.parse(row.document);
    if (item.mode !== this.config.mode)
      throw fail("Start a new verification request", 409);
    return item;
  }
  save(item) {
    this.db
      .prepare(
        "INSERT INTO otp_challenges VALUES (?,?) ON CONFLICT(id) DO UPDATE SET document=excluded.document",
      )
      .run(item.id, JSON.stringify(item));
  }
  visible(item) {
    return {
      challengeId: item.id,
      maskedPhone: `${item.phone.slice(0, 4)} ••• ••• ${item.phone.slice(-4)}`,
      expiresAt: item.expiresAt,
      resendAt: item.resendAt,
      mode: item.mode,
      status:
        item.expiresAt <= this.now() && item.status === "SENT" ? "EXPIRED" : item.status,
    };
  }
  rate(key, maximum, duration) {
    const timestamp = this.now();
    const old = this.db.prepare("SELECT * FROM otp_rate_limits WHERE key=?").get(key);
    const count = old && old.window + duration > timestamp ? old.count : 0;
    const window = count ? old.window : timestamp;
    if (count >= maximum)
      throw fail("Too many verification requests. Please try again later.", 429);
    this.db
      .prepare(
        "INSERT INTO otp_rate_limits VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET window=excluded.window,count=excluded.count",
      )
      .run(key, window, count + 1);
  }
  send(payload, ip, ownerId = null, recovery = false) {
    const operation = this.queue.then(() => this._send(payload, ip, ownerId, recovery));
    this.queue = operation.catch(() => {});
    return operation;
  }
  async _send(payload, ip, ownerId, recovery) {
    const phone = normalizePhone(payload.phone);
    if (!phone || !/^\+234[789]\d{9}$/.test(phone))
      throw fail("Enter a valid Nigerian mobile number.");
    const purpose = payload.purpose;
    if (
      !(
        ["registration", "phone_change", "partner"].includes(purpose) ||
        (purpose === "PASSWORD_RESET" && recovery === true) ||
        (purpose === "ADMIN_ACTIVATION" && recovery === "admin")
      ) ||
      (purpose !== "registration" && !ownerId)
    )
      throw fail("Sign in to verify this phone number.", 401);
    if (!this.config.configured)
      throw fail("SMS verification is not configured. Please contact support.", 503);
    const items = this.db
      .prepare("SELECT document FROM otp_challenges")
      .all()
      .map((row) => JSON.parse(row.document));
    const previous = items
      .filter((item) => item.phone === phone && item.mode === this.config.mode)
      .sort((a, b) => b.createdAt - a.createdAt)[0];
    if (previous && previous.resendAt > this.now())
      throw fail("Please wait 60 seconds before requesting another code.", 429);
    this.rate(`send-ip:${hash(String(ip))}`, 20, 3600000);
    this.rate(`send-phone:${hash(phone)}`, 5, 3600000);
    if (ownerId) this.rate(`send-owner:${hash(ownerId)}`, 10, 86400000);
    this.rate("send-global:hour", this.config.globalHourlyLimit ?? 60, 3600000);
    this.rate("send-global:day", this.config.globalDailyLimit ?? 300, 86400000);
    const item = {
      id: randomBytes(32).toString("hex"),
      phone,
      purpose,
      ownerId,
      mode: this.config.mode,
      createdAt: this.now(),
      expiresAt: this.now() + 300000,
      resendAt: this.now() + 60000,
      attempts: 0,
      status: "SENDING",
    };
    this.save(item);
    try {
      if (item.mode === "mock") {
        const code = String(randomInt(0, 1000000)).padStart(6, "0");
        item.codeHash = scryptSync(code, item.id, 32).toString("hex");
        item.mockReceipt = await this.mockSink(item.id, code);
      } else item.providerId = await this.provider.send(phone, purpose);
      for (const item of items) {
        if (
          item.phone === phone &&
          item.purpose === purpose &&
          item.ownerId === ownerId &&
          ["SENT", "VERIFIED", "VERIFYING"].includes(item.status)
        ) {
          item.status = "REPLACED";
          delete item.grantHash;
          delete item.codeHash;
          delete item.mockReceipt;
          this.save(item);
        }
      }

      item.status = "SENT";
      this.save(item);
      return this.visible(item);
    } catch (error) {
      item.status = "DELIVERY_ERROR";
      this.save(item);
      throw error;
    }
  }
  async verify(payload, ip, ownerId = null) {
    this.rate(`verify-ip:${hash(String(ip))}`, 60, 3600000);
    const item = this.get(payload.challengeId);
    if (item.ownerId !== ownerId) throw fail("Verification request not found", 404);
    if (item.status !== "SENT") throw fail("Request a new verification code.", 409);
    if (item.expiresAt <= this.now()) {
      item.status = "EXPIRED";
      this.save(item);
      throw fail("This code has expired. Request another code.");
    }
    item.attempts += 1;
    item.status = "VERIFYING";
    this.save(item);
    let valid = false;
    try {
      if (typeof payload.code === "string" && /^\d{6}$/.test(payload.code)) {
        valid =
          item.mode === "mock"
            ? equal(item.codeHash, scryptSync(payload.code, item.id, 32).toString("hex"))
            : await this.provider.verify(item.providerId, payload.code, item.phone);
      }
    } catch (error) {
      item.status = item.attempts >= 5 ? "LOCKED" : "SENT";
      this.save(item);
      throw error;
    }
    // A resend may have replaced this challenge while the provider was responding.
    if (this.get(item.id).status !== "VERIFYING")
      throw fail("Request a new verification code.", 409);
    if (!valid || item.expiresAt <= this.now()) {
      item.status = item.attempts >= 5 ? "LOCKED" : "SENT";
      this.save(item);
      throw fail(
        item.status === "LOCKED"
          ? "Too many attempts. Request a new code."
          : "Invalid or expired code. Please try again.",
        item.status === "LOCKED" ? 429 : 400,
      );
    }
    const grant = randomBytes(32).toString("hex");
    item.status = "VERIFIED";
    item.verifiedAt = this.now();
    item.grantHash = hash(grant);
    delete item.codeHash;
    delete item.mockReceipt;
    this.save(item);
    return { ...this.visible(item), verificationToken: `${item.id}.${grant}` };
  }
  authorize(token, phone, purpose, ownerId = null) {
    if (typeof token !== "string" || !/^[a-f0-9]{64}\.[a-f0-9]{64}$/.test(token))
      throw fail("Verify your phone number before continuing.", 403);
    const [id, grant] = typeof token === "string" ? token.split(".") : [];
    const item = this.get(id);
    if (
      item.status !== "VERIFIED" ||
      item.phone !== normalizePhone(phone) ||
      item.purpose !== purpose ||
      item.ownerId !== ownerId ||
      item.expiresAt <= this.now() ||
      !equal(item.grantHash, hash(grant || ""))
    )
      throw fail("Verify your phone number before continuing.", 403);
    return item;
  }
  consume(item, userId) {
    item.status = "CONSUMED";
    delete item.grantHash;
    this.save(item);
    this.db
      .prepare(
        "INSERT INTO phone_verifications VALUES (?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET phone=excluded.phone,environment=excluded.environment,verified_at=excluded.verified_at",
      )
      .run(userId, item.phone, item.mode, item.verifiedAt);
  }
  summary() {
    const rows = this.db
      .prepare("SELECT document FROM otp_challenges")
      .all()
      .map((row) => JSON.parse(row.document));
    return {
      provider: "Termii",
      mode: this.config.mode,
      configured: this.config.configured,
      totalRequests: rows.length,
      successfulVerifications: rows.filter((row) => row.verifiedAt).length,
      failedVerifications: rows.reduce(
        (total, row) => total + Math.max(0, row.attempts - (row.verifiedAt ? 1 : 0)),
        0,
      ),
      deliveryErrors: rows.filter((row) => row.status === "DELIVERY_ERROR").length,
      recent: rows
        .sort((a, b) => b.createdAt - a.createdAt)
        .slice(0, 100)
        .map((row) => ({
          ...this.visible(row),
          purpose: row.purpose,
          createdAt: row.createdAt,
          attempts: row.attempts,
        })),
    };
  }
}
