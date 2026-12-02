import { createHash, randomBytes, randomUUID } from "node:crypto";

const accessLifetime = 10 * 60 * 1000;
const refreshLifetime = 30 * 24 * 60 * 60 * 1000;
const digest = (token) => createHash("sha256").update(token).digest("hex");
const validToken = (token) =>
  typeof token === "string" && /^rbm_[ar]_[a-f0-9]{64}$/.test(token);
const unauthorized = () =>
  Object.assign(new Error("Session expired. Please sign in again."), { status: 401 });

// Opaque credentials are stored only as hashes. Consumed refresh hashes remain
// until the family's absolute expiry so reuse can revoke the entire device session.
export class MobileSessions {
  constructor(database, now = Date.now) {
    this.database = database;
    this.now = now;
  }

  issue(
    userId,
    deviceId,
    mode = "customer",
    absoluteExpiry = this.now() + refreshLifetime,
  ) {
    if (typeof deviceId !== "string" || !/^[a-zA-Z0-9_-]{16,100}$/.test(deviceId))
      throw Object.assign(new Error("A valid installation ID is required"), {
        status: 400,
      });
    if (!["customer", "partner"].includes(mode)) throw unauthorized();
    return this.transaction(() => {
      this.prune();
      // A fresh login supersedes the previous login on this installation only.
      this.database
        .prepare(
          "UPDATE mobile_sessions SET revoked_at=? WHERE user_id=? AND device_id=? AND revoked_at IS NULL",
        )
        .run(this.now(), userId, deviceId);
      const session = {
        id: randomUUID(),
        user_id: userId,
        device_id: deviceId,
        mode,
        expires_at: Math.min(this.now() + refreshLifetime, absoluteExpiry),
      };
      this.database
        .prepare("INSERT INTO mobile_sessions VALUES (?, ?, ?, ?, ?, NULL)")
        .run(session.id, userId, deviceId, mode, session.expires_at);
      return this.credentials(session);
    });
  }

  credentials(session) {
    const accessToken = "rbm_a_" + randomBytes(32).toString("hex");
    const refreshToken = "rbm_r_" + randomBytes(32).toString("hex");
    const accessExpiresAt = Math.min(this.now() + accessLifetime, session.expires_at);
    const insert = this.database.prepare(
      "INSERT INTO mobile_credentials VALUES (?, ?, ?, ?, NULL)",
    );
    insert.run(digest(accessToken), session.id, "access", accessExpiresAt);
    insert.run(digest(refreshToken), session.id, "refresh", session.expires_at);
    return {
      accessToken,
      refreshToken,
      accessExpiresAt,
      refreshExpiresAt: session.expires_at,
      tokenType: "Bearer",
    };
  }

  lookup(token, kind) {
    if (!validToken(token)) return null;
    return this.database
      .prepare(
        `SELECT s.*, c.kind, c.expires_at AS credential_expiry, c.consumed_at
      FROM mobile_credentials c JOIN mobile_sessions s ON s.id=c.session_id WHERE c.digest=? AND c.kind=?`,
      )
      .get(digest(token), kind);
  }

  session(token) {
    const row = this.lookup(token, "access");
    if (
      !row ||
      row.revoked_at !== null ||
      row.credential_expiry <= this.now() ||
      row.expires_at <= this.now()
    )
      return null;
    return row;
  }

  refresh(token, resolve) {
    // A replay must commit its revocation, rather than roll it back with an exception.
    const result = this.transaction(() => {
      const row = this.lookup(token, "refresh");
      if (!row || row.revoked_at !== null || row.expires_at <= this.now()) return null;
      if (row.consumed_at !== null || !resolve(row.user_id, row.mode)) {
        if (row.device_id.endsWith("_bio")) this.revokeInstallation(token);
        else this.revokeId(row.id);
        return null;
      }
      this.database
        .prepare("UPDATE mobile_credentials SET consumed_at=? WHERE digest=?")
        .run(this.now(), digest(token));
      // Expire earlier access credentials on rotation; reconnect using the new one.
      this.database
        .prepare(
          "UPDATE mobile_credentials SET expires_at=? WHERE session_id=? AND kind='access'",
        )
        .run(this.now(), row.id);
      return { ...this.credentials(row), user: resolve(row.user_id, row.mode) };
    });
    if (!result) throw unauthorized();
    return result;
  }

  mode(token, mode) {
    const row = this.session(token);
    if (!row) throw unauthorized();
    this.database
      .prepare("UPDATE mobile_sessions SET mode=? WHERE id=?")
      .run(mode, row.id);
  }

  revokeId(id) {
    this.database
      .prepare("UPDATE mobile_sessions SET revoked_at=? WHERE id=?")
      .run(this.now(), id);
  }

  revoke(token) {
    const row = this.lookup(token, "access") || this.lookup(token, "refresh");
    if (row) this.revokeId(row.id);
  }

  // Biometric credentials use a separate, finite session family. Its refresh
  // secret is never needed for ordinary in-app access-token rotation.
  biometricLogin(token, resolve) {
    const row = this.lookup(token, "refresh");
    if (!row?.device_id.endsWith("_bio")) throw unauthorized();
    const rotated = this.refresh(token, resolve);
    const current = this.issue(
      row.user_id,
      row.device_id.slice(0, -4),
      row.mode,
      row.expires_at,
    );
    return {
      ...current,
      user: rotated.user,
      biometricRefreshToken: rotated.refreshToken,
      biometricExpiresAt: rotated.refreshExpiresAt,
    };
  }

  revokeInstallation(token) {
    const row = this.lookup(token, "access") || this.lookup(token, "refresh");
    if (!row) return;
    const installation = row.device_id.replace(/_bio$/, "");
    this.database
      .prepare(
        "UPDATE mobile_sessions SET revoked_at=? WHERE user_id=? AND device_id IN (?, ?)",
      )
      .run(this.now(), row.user_id, installation, installation + "_bio");
  }

  revokeBiometric(token) {
    const row = this.session(token);
    if (!row) throw unauthorized();
    this.database
      .prepare("UPDATE mobile_sessions SET revoked_at=? WHERE user_id=? AND device_id=?")
      .run(this.now(), row.user_id, row.device_id.replace(/_bio$/, "") + "_bio");
  }

  prune() {
    this.database
      .prepare(
        "DELETE FROM mobile_credentials WHERE session_id IN (SELECT id FROM mobile_sessions WHERE expires_at<=?)",
      )
      .run(this.now());
    this.database
      .prepare("DELETE FROM mobile_sessions WHERE expires_at<=?")
      .run(this.now());
  }

  transaction(operation) {
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.database.exec("COMMIT");
      return result;
    } catch (error) {
      this.database.exec("ROLLBACK");
      throw error;
    }
  }
}
