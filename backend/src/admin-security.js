import { AdminRbac } from "./admin-rbac.js";
import {
  createHash,
  createHmac,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import { normalizePhone } from "./auth.js";

export const adminRoles = {
  SUPER_ADMIN: [
    "overview",
    "customers",
    "operations",
    "dispatch",
    "partners",
    "fleet",
    "vendors",
    "finance",
    "support",
    "notifications",
    "settings",
    "staff",
    "audit",
  ],
  OPERATIONS_ADMIN: [
    "overview",
    "customers",
    "operations",
    "dispatch",
    "partners",
    "fleet",
    "vendors",
    "support",
    "notifications",
  ],
  DISPATCH_ADMIN: ["overview", "operations", "dispatch"],
  FINANCE_ADMIN: ["overview", "finance"],
  SUPPORT_ADMIN: ["overview", "customers", "support"],
  FLEET_MANAGER: ["overview", "operations", "partners", "fleet"],
  VENDOR_MANAGER: ["overview", "vendors"],
};
const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
export function base32(bytes) {
  let bits = "";
  for (const byte of bytes) bits += byte.toString(2).padStart(8, "0");
  return bits
    .match(/.{1,5}/g)
    .map((part) => alphabet[parseInt(part.padEnd(5, "0"), 2)])
    .join("");
}
export function totp(secret, timestamp = Date.now()) {
  const bits = [...secret]
    .map((char) => alphabet.indexOf(char).toString(2).padStart(5, "0"))
    .join("");
  const key = Buffer.from((bits.match(/.{8}/g) || []).map((byte) => parseInt(byte, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(timestamp / 30000)));
  const digest = createHmac("sha1", key).update(counter).digest();
  return ((digest.readUInt32BE(digest[19] & 15) & 0x7fffffff) % 1000000)
    .toString()
    .padStart(6, "0");
}
const hash = (value) =>
  createHash("sha256")
    .update(value || "")
    .digest("hex");
export function adminError(message, status = 403) {
  return Object.assign(new Error(message), { status });
}
export class AdminSecurity {
  constructor(store, accounts, authentication, encryption, now = Date.now) {
    this.db = store.database;
    this.accounts = accounts;
    this.authentication = authentication;
    this.encryption = encryption;
    this.now = now;
    this.challenges = new Map();
    this.attempts = new Map();
    // Only existing privileged identities bootstrap; public customer signup cannot.
    for (const account of accounts.filter((account) => account.role === "admin")) {
      this.db
        .prepare("INSERT OR IGNORE INTO admin_staff VALUES (?, ?)")
        .run(
          account.id,
          JSON.stringify({ userId: account.id, role: "SUPER_ADMIN", active: true }),
        );
    }
    this.rbac = new AdminRbac(this);
  }
  staff(id) {
    if (typeof id !== "string") return null;
    const row = this.db
      .prepare("SELECT document FROM admin_staff WHERE user_id=?")
      .get(id);
    return row ? JSON.parse(row.document) : null;
  }
  saveStaff(staff) {
    this.db
      .prepare(
        "INSERT INTO admin_staff VALUES (?, ?) ON CONFLICT(user_id) DO UPDATE SET document=excluded.document",
      )
      .run(staff.userId, JSON.stringify(staff));
  }
  audit(actorId, action, target, detail = {}) {
    const id = randomUUID();
    this.db.prepare("INSERT INTO admin_audit VALUES (?, ?)").run(
      id,
      JSON.stringify({
        id,
        actorId,
        action,
        target,
        detail,
        createdAt: new Date(this.now()).toISOString(),
      }),
    );
  }
  limit(address, maximum = 10) {
    const now = this.now();
    for (const [key, value] of this.attempts)
      if (value.until < now) this.attempts.delete(key);
    const attempt = this.attempts.get(address) || { count: 0, until: now + 60000 };
    this.attempts.set(address, attempt);
    if (++attempt.count > maximum)
      throw adminError("Too many attempts. Try again in a minute.", 429);
  }
  login(payload, address) {
    // Admin traffic arrives through the portal proxy, so the socket address is
    // shared by every staff member. Scope the per-minute limit to the account as
    // well; authentication.login also caps failures per account across addresses.
    const accountKey = normalizePhone(payload?.phone) || "";
    this.limit(`login:${address}:${accountKey}`);
    const result = this.authentication.login(
      payload.phone,
      payload.password,
      `admin:${address}:${accountKey}`,
    );
    if (result.error) {
      this.audit("anonymous", "ADMIN_LOGIN_FAILED", "", {
        ip: address,
        maskedPhone: accountKey
          ? accountKey.slice(0, 4) + "••••" + accountKey.slice(-4)
          : "Invalid number",
        result: "DENIED",
      });
      throw adminError(result.error, result.status);
    }
    this.authentication.logout(result.token);
    if (!result.user) throw adminError("This account is suspended.");
    const account = this.accounts.find(
      (account) => normalizePhone(account.phone) === normalizePhone(payload.phone),
    );
    const staff = this.staff(account.id);
    if (!staff?.active)
      throw adminError("This account is not authorized for the admin portal.");
    for (const [key, value] of this.challenges)
      if (value.expiresAt < this.now()) this.challenges.delete(key);
    const challenge = randomBytes(32).toString("hex");
    const secret = staff.totp
      ? this.encryption.open(staff.totp).secret
      : base32(randomBytes(20));
    this.challenges.set(challenge, {
      userId: account.id,
      secret,
      expiresAt: this.now() + 300000,
      attempts: 0,
    });
    this.audit(account.id, "PASSWORD_VERIFIED", account.id);
    return {
      challenge,
      enrollment: !staff.totp,
      ...(staff.totp
        ? {}
        : {
            secret,
            uri: `otpauth://totp/RushBox%20Admin:${encodeURIComponent(account.phone)}?secret=${secret}&issuer=RushBox%20Admin`,
          }),
    };
  }
  verify(payload, address, userAgent = "") {
    const challenge = this.challenges.get(payload.challenge);
    // Each challenge already allows only five codes; scope the address limit to it.
    this.limit(`verify:${address}:${challenge?.userId || ""}`);
    if (!challenge || challenge.expiresAt < this.now() || ++challenge.attempts > 5)
      throw adminError("MFA challenge expired. Sign in again.", 401);
    const staff = this.staff(challenge.userId);
    if (!staff?.active) throw adminError("Staff access is disabled.");
    const code = String(payload.code || "");
    const step = [-1, 0, 1]
      .map((offset) => this.now() + offset * 30000)
      .find(
        (time) =>
          /^\d{6}$/.test(code) &&
          timingSafeEqual(Buffer.from(totp(challenge.secret, time)), Buffer.from(code)),
      );
    if (step === undefined || Math.floor(step / 30000) <= (staff.lastTotpStep ?? -1)) {
      this.audit(staff.userId, "ADMIN_MFA_FAILED", staff.userId, {
        ip: address,
        result: "DENIED",
      });
      throw adminError("Invalid or already used authenticator code.", 401);
    }
    staff.totp ||= this.encryption.seal({ secret: challenge.secret });
    staff.lastTotpStep = Math.floor(step / 30000);
    staff.lastLoginAt = this.now();
    this.saveStaff(staff);
    this.challenges.delete(payload.challenge);
    const token = randomBytes(32).toString("hex");
    const session = {
      id: randomUUID(),
      issuedAt: this.now(),
      mfaVerifiedAt: this.now(),
      ip: String(address).slice(0, 100),
      userAgent: String(userAgent).slice(0, 300),
      userId: staff.userId,
      csrf: randomBytes(32).toString("hex"),
      expiresAt: this.now() + 8 * 3600000,
    };
    this.db
      .prepare(
        "DELETE FROM admin_sessions WHERE json_extract(document, '$.expiresAt') < ?",
      )
      .run(this.now());
    this.db
      .prepare("INSERT INTO admin_sessions VALUES (?, ?)")
      .run(hash(token), JSON.stringify(session));
    this.audit(staff.userId, "MFA_LOGIN", staff.userId);
    return { token, session: this.session(token) };
  }
  session(token) {
    const row = this.db
      .prepare("SELECT document FROM admin_sessions WHERE token_hash=?")
      .get(hash(token));
    if (!row) return null;
    const session = JSON.parse(row.document);
    const staff = this.staff(session.userId);
    if (session.expiresAt <= this.now() || !staff?.active) return null;
    const account = this.accounts.find((account) => account.id === staff.userId);
    if (!account) return null;
    const accountStatus = this.db
      .prepare(
        "SELECT document FROM admin_records WHERE collection='customer-status' AND id=?",
      )
      .get(account.id);
    if (accountStatus && JSON.parse(accountStatus.document).status === "SUSPENDED")
      return null;
    return {
      ...session,
      name: [staff.firstName, staff.lastName].filter(Boolean).join(" ") || account.name,
      role: this.rbac.effective(staff.userId).superAdmin ? "SUPER_ADMIN" : staff.role,
      roles: this.rbac
        .effective(staff.userId)
        .roles.map((r) => ({ id: r.id, name: r.name })),
      permissions: this.rbac.effective(staff.userId).permissions,
      access: this.rbac.access({
        ...session,
        permissions: this.rbac.effective(staff.userId).permissions,
      }),
    };
  }
  require(session, permission) {
    if (!session) throw adminError("Sign in to the admin portal.", 401);
    if (!session.permissions.includes(permission))
      throw adminError("Your admin role does not allow this operation.");
  }
  requireFreshMfa(session) {
    if (!session || !session.mfaVerifiedAt || this.now() - session.mfaVerifiedAt > 300000)
      throw Object.assign(
        adminError(
          "Confirm a fresh authenticator code before this sensitive action.",
          428,
        ),
        { code: "ADMIN_STEP_UP_REQUIRED" },
      );
  }
  stepUp(session, code) {
    this.require(session, session.permissions[0] || "unavailable");
    this.limit("step-up:" + session.userId, 5);
    const staff = this.staff(session.userId);
    if (!staff?.totp) throw adminError("Enroll an authenticator first.");
    const secret = this.encryption.open(staff.totp).secret;
    const step = [-1, 0, 1]
      .map((offset) => this.now() + offset * 30000)
      .find(
        (time) =>
          /^\d{6}$/.test(String(code || "")) &&
          timingSafeEqual(Buffer.from(totp(secret, time)), Buffer.from(String(code))),
      );
    if (step === undefined || Math.floor(step / 30000) <= (staff.lastTotpStep ?? -1))
      throw adminError("Invalid or already used authenticator code.", 401);
    staff.lastTotpStep = Math.floor(step / 30000);
    this.saveStaff(staff);
    for (const row of this.db
      .prepare(
        "SELECT token_hash,document FROM admin_sessions WHERE json_extract(document,'$.userId')=?",
      )
      .all(session.userId)) {
      const stored = JSON.parse(row.document);
      if (stored.csrf !== session.csrf) continue;
      stored.mfaVerifiedAt = this.now();
      this.db
        .prepare("UPDATE admin_sessions SET document=? WHERE token_hash=?")
        .run(JSON.stringify(stored), row.token_hash);
    }
    this.audit(session.userId, "ADMIN_STEP_UP_VERIFIED", session.userId);
    return { success: true };
  }
  csrf(session, value) {
    if (
      !session ||
      typeof value !== "string" ||
      value.length !== session.csrf.length ||
      !timingSafeEqual(Buffer.from(value), Buffer.from(session.csrf))
    )
      throw adminError("Invalid CSRF token.");
  }
  logout(token) {
    this.db.prepare("DELETE FROM admin_sessions WHERE token_hash=?").run(hash(token));
  }
}
