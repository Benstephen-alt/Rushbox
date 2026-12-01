import {
  createHash,
  randomBytes,
  randomUUID,
  scryptSync,
  timingSafeEqual,
} from "node:crypto";
import { normalizePhone, publishedDemoPasswords } from "./auth.js";

const digest = (value) => createHash("sha256").update(value).digest("hex");
const fail = (message, status = 400) => Object.assign(new Error(message), { status });
const generic =
  "If this number belongs to an eligible RushBox account, a verification code will be sent.";
export function validateRecoveryPassword(password, confirmation) {
  if (typeof password !== "string" || password.length < 8 || password.length > 200)
    throw fail("Use a password between 8 and 200 characters.");
  if (password !== confirmation) throw fail("The passwords do not match.");
  if (
    [
      "password",
      "password1",
      "password123",
      "12345678",
      "123456789",
      "qwerty123",
      "abcdefgh",
      "11111111",
      ...publishedDemoPasswords.map((p) => p.toLowerCase()),
    ].includes(password.toLowerCase())
  )
    throw fail("Choose a less common password.");
}

export class PasswordRecovery {
  constructor({
    store,
    accounts,
    phoneVerification,
    authentication,
    credentials,
    now = Date.now,
    holdHours = 24,
  }) {
    Object.assign(this, {
      store,
      accounts,
      otp: phoneVerification,
      authentication,
      credentials,
      now,
    });
    this.db = store.database;
    this.mode = phoneVerification.config.mode;
    this.holdHours = Number.isFinite(Number(holdHours))
      ? Math.min(168, Math.max(0, Number(holdHours)))
      : 24;
    this.queue = Promise.resolve();
  }
  get(id) {
    if (typeof id !== "string" || !/^[a-f0-9]{64}$/.test(id))
      throw fail("Invalid or expired verification request.");
    const row = this.db
      .prepare("SELECT document FROM password_recovery_requests WHERE id=?")
      .get(id);
    const item = row && JSON.parse(row.document);
    if (!item || item.environment !== this.mode)
      throw fail("Invalid or expired verification request.");
    return item;
  }
  save(item) {
    this.db
      .prepare(
        "INSERT INTO password_recovery_requests VALUES (?,?) ON CONFLICT(id) DO UPDATE SET document=excluded.document",
      )
      .run(item.id, JSON.stringify(item));
  }
  eligible(account) {
    return (
      account &&
      String(account.role).toLowerCase() !== "admin" &&
      !account.roles?.includes("ADMIN") &&
      !this.db.prepare("SELECT 1 FROM admin_staff WHERE user_id=?").get(account.id)
    );
  }
  audit(item, action) {
    const id = randomUUID();
    this.db.prepare("INSERT INTO admin_audit VALUES (?,?)").run(
      id,
      JSON.stringify({
        id,
        actorId: item.userId || "public-recovery",
        action,
        target: item.id,
        createdAt: new Date(this.now()).toISOString(),
        detail: {
          account:
            this.accounts.find((a) => a.id === item.userId)?.name ||
            "Unavailable account",
          accountType:
            this.accounts.find((a) => a.id === item.userId)?.role || "Unavailable",
          maskedPhone: item.maskedPhone,
          verificationStatus: item.verifiedAt ? "Verified" : "Not verified",
          completionStatus: item.completedAt ? "Completed" : "Not completed",
          failedAttempts: item.failedAttempts || 0,
          smsStatus: item.smsStatus,
          suspiciousActivity: (item.failedAttempts || 0) >= 5,
        },
      }),
    );
  }
  request(payload, ip) {
    const phone = normalizePhone(payload.phone);
    if (!phone || !/^\+234[789]\d{9}$/.test(phone))
      throw fail("Enter a valid Nigerian mobile number.");
    this.otp.rate(
      "reset-request-global:hour",
      this.otp.config.globalHourlyLimit ?? 60,
      3600000,
    );
    this.otp.rate(
      "reset-request-global:day",
      this.otp.config.globalDailyLimit ?? 300,
      86400000,
    );
    this.otp.rate(`reset-ip:${digest(String(ip))}`, 20, 3600000);
    this.otp.rate(`reset-phone:${digest(phone)}`, 3, 900000);
    const previous = this.db
      .prepare(
        "SELECT document FROM password_recovery_requests WHERE json_extract(document,'$.phone')=? AND json_extract(document,'$.environment')=? ORDER BY rowid DESC LIMIT 1",
      )
      .get(phone, this.mode);
    if (previous && JSON.parse(previous.document).resendAt > this.now())
      throw fail("Please wait 60 seconds before requesting another code.", 429);
    const account = this.accounts.find((a) => normalizePhone(a.phone) === phone);
    if (this.eligible(account))
      this.otp.rate(`reset-account:${digest(account.id)}`, 3, 900000);
    const item = {
      id: randomBytes(32).toString("hex"),
      phone,
      maskedPhone: `+234 ••• ••• ${phone.slice(-4)}`,
      userId: this.eligible(account) ? account.id : null,
      environment: this.mode,
      createdAt: this.now(),
      expiresAt: this.now() + 300000,
      resendAt: this.now() + 60000,
      smsStatus: "QUEUED",
      failedAttempts: 0,
      // Hashed requester address, so SMS limits apply per requester rather than
      // to every recovery at once. The raw IP is never stored.
      requesterKey: digest(String(ip)),
    };
    this.save(item);
    this.audit(item, "PASSWORD_RECOVERY_REQUESTED");
    // The public response never waits on the provider or reveals eligibility/delivery.
    this.queue = this.queue.then(() => this.deliver(item.id)).catch(() => {});
    return {
      message: generic,
      challengeId: item.id,
      maskedPhone: item.maskedPhone,
      expiresAt: item.expiresAt,
      resendAt: item.resendAt,
    };
  }
  async deliver(id) {
    const item = this.get(id);
    if (item.smsStatus !== "QUEUED") return;
    const account = this.accounts.find((a) => a.id === item.userId);
    if (!this.eligible(account)) {
      item.smsStatus = "NOT_SENT";
      this.save(item);
      return;
    }
    item.smsStatus = "SENDING";
    this.save(item);
    try {
      const sent = await this.otp.send(
        { phone: item.phone, purpose: "PASSWORD_RESET" },
        item.requesterKey ? "recovery:" + item.requesterKey : "recovery-service",
        item.userId,
        true,
      );
      item.otpId = sent.challengeId;
      item.smsStatus = "PROVIDER_ACCEPTED";
      // Only successful replacement invalidates prior grants, never a failed SMS.
      this.db
        .prepare(
          "UPDATE password_reset_tokens SET consumed_at=? WHERE user_id=? AND consumed_at IS NULL",
        )
        .run(this.now(), item.userId);
    } catch {
      item.smsStatus = "DELIVERY_ERROR";
    }
    this.save(item);
    this.audit(item, "PASSWORD_RECOVERY_SMS_STATUS");
  }
  async verify(payload, ip) {
    this.otp.rate(`reset-verify-ip:${digest(String(ip))}`, 60, 3600000);
    const item = this.get(payload.challengeId);
    if (item.failedAttempts >= 5 || item.verifiedAt || item.expiresAt <= this.now())
      throw fail("Invalid or expired code. Request a new code.");
    if (!item.otpId) {
      item.failedAttempts++;
      this.save(item);
      this.audit(item, "PASSWORD_RECOVERY_VERIFY_FAILED");
      throw fail(
        "Invalid or expired code. Request a new code.",
        item.failedAttempts >= 5 ? 429 : 400,
      );
    }
    const challenge = this.otp.get(item.otpId);
    if (challenge.purpose !== "PASSWORD_RESET" || challenge.ownerId !== item.userId)
      throw fail("Invalid verification request.");
    try {
      await this.otp.verify(
        { challengeId: item.otpId, code: payload.code },
        ip,
        item.userId,
      );
    } catch (error) {
      const latest = this.get(item.id);
      latest.failedAttempts++;
      this.save(latest);
      this.audit(latest, "PASSWORD_RECOVERY_VERIFY_FAILED");
      throw fail(
        "Invalid or expired code. Request a new code.",
        latest.failedAttempts >= 5 ? 429 : 400,
      );
    }
    const raw = randomBytes(32).toString("hex");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const verifiedOtp = this.otp.get(item.otpId);
      if (verifiedOtp.status !== "VERIFIED" || verifiedOtp.expiresAt <= this.now())
        throw fail("Invalid or expired code. Request a new code.");
      const fresh = this.get(item.id);
      if (fresh.verifiedAt) throw fail("This verification has already been used.");
      item.verifiedAt = this.now();
      this.save(item);
      this.db
        .prepare("INSERT INTO password_reset_tokens VALUES (?,?,?,?,?,NULL)")
        .run(digest(raw), item.id, item.userId, this.mode, this.now() + 600000);
      const otp = this.otp.get(item.otpId);
      delete otp.grantHash;
      otp.status = "RECOVERY_VERIFIED";
      this.otp.save(otp);
      this.audit(item, "PASSWORD_RECOVERY_VERIFIED");
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return { resetToken: raw, expiresAt: this.now() + 600000 };
  }
  reset(payload, ip) {
    this.otp.rate(`reset-complete-ip:${digest(String(ip))}`, 30, 3600000);
    validateRecoveryPassword(payload.password, payload.confirmPassword);
    if (
      typeof payload.resetToken !== "string" ||
      !/^[a-f0-9]{64}$/.test(payload.resetToken)
    )
      throw fail("Invalid or expired password reset authorization.", 403);
    this.db.exec("BEGIN IMMEDIATE");
    let item, account;
    try {
      const token = this.db
        .prepare("SELECT * FROM password_reset_tokens WHERE digest=?")
        .get(digest(payload.resetToken));
      if (
        !token ||
        token.consumed_at !== null ||
        token.expires_at <= this.now() ||
        token.environment !== this.mode
      )
        throw fail("Invalid or expired password reset authorization.", 403);
      item = this.get(token.request_id);
      account = this.accounts.find((a) => a.id === token.user_id);
      if (!this.eligible(account) || normalizePhone(account.phone) !== item.phone)
        throw fail("This account requires support assistance.", 403);
      const currentCredential = this.credentials.read(account.id);
      const previousSalt = currentCredential?.salt || account.salt;
      const previousHash = currentCredential?.password_hash || account.passwordHash;
      if (
        timingSafeEqual(
          scryptSync(payload.password, previousSalt, 64),
          Buffer.from(previousHash, "hex"),
        )
      )
        throw fail("Choose a password different from your previous password.");
      const salt = randomBytes(16).toString("hex");
      const passwordHash = scryptSync(payload.password, salt, 64).toString("hex");
      this.db
        .prepare(
          "INSERT INTO password_reset_credentials VALUES (?,?,?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET salt=excluded.salt,password_hash=excluded.password_hash,version=excluded.version,changed_at=excluded.changed_at,withdrawal_until=excluded.withdrawal_until",
        )
        .run(
          account.id,
          salt,
          passwordHash,
          randomUUID(),
          this.now(),
          this.now() + this.holdHours * 3600000,
        );
      this.db
        .prepare(
          "UPDATE password_reset_tokens SET consumed_at=? WHERE user_id=? AND consumed_at IS NULL",
        )
        .run(this.now(), account.id);
      for (const row of this.db
        .prepare(
          "SELECT document FROM otp_challenges WHERE json_extract(document,'$.ownerId')=? AND json_extract(document,'$.purpose')='PASSWORD_RESET'",
        )
        .all(account.id)) {
        const otp = JSON.parse(row.document);
        otp.status = "CONSUMED";
        delete otp.grantHash;
        delete otp.codeHash;
        delete otp.mockReceipt;
        this.otp.save(otp);
      }
      this.authentication.revokeUser(account.id);
      item.completedAt = this.now();
      item.notificationStatus = "QUEUED";
      this.save(item);
      this.audit(item, "PASSWORD_RESET_COMPLETED");
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    this.credentials.hydrate([account]);
    this.queue = this.queue.then(() => this.notify(item.id)).catch(() => {});
    return {
      success: true,
      message: "Password changed successfully. Sign in with your new password.",
    };
  }
  async notify(id) {
    const item = this.get(id);
    if (item.notificationStatus !== "QUEUED") return;
    item.notificationStatus = "SENDING";
    this.save(item);
    try {
      if (this.mode !== "mock") await this.otp.provider.notifyPasswordChanged(item.phone);
      item.notificationStatus = this.mode === "mock" ? "SIMULATED" : "PROVIDER_ACCEPTED";
    } catch {
      item.notificationStatus = "DELIVERY_ERROR";
    }
    this.save(item);
    this.audit(item, "PASSWORD_CHANGE_NOTIFICATION");
  }
  summary() {
    return this.db
      .prepare(
        "SELECT document FROM password_recovery_requests ORDER BY rowid DESC LIMIT 100",
      )
      .all()
      .map((row) => {
        const item = JSON.parse(row.document),
          account = this.accounts.find((a) => a.id === item.userId);
        return {
          id: item.id,
          account: account?.name || "Unavailable account",
          accountType: account?.role || "Unavailable",
          maskedPhone: item.maskedPhone,
          createdAt: item.createdAt,
          verification: item.verifiedAt ? "Verified" : "Not verified",
          completion: item.completedAt ? "Completed" : "Not completed",
          failedAttempts: item.failedAttempts || 0,
          smsStatus: item.smsStatus,
          notificationStatus: item.notificationStatus || "Not requested",
          suspicious: (item.failedAttempts || 0) >= 5,
        };
      });
  }
  async recover() {
    for (const row of this.db
      .prepare(
        "SELECT document FROM password_recovery_requests WHERE json_extract(document,'$.environment')=? ORDER BY rowid DESC LIMIT 100",
      )
      .all(this.mode)) {
      const item = JSON.parse(row.document);
      if (item.smsStatus === "QUEUED" && item.expiresAt > this.now())
        await this.deliver(item.id);
      if (item.notificationStatus === "QUEUED") await this.notify(item.id);
    }
  }
}
