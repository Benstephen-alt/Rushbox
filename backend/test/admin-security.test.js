import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { RideStore } from "../src/ride-store.js";
import { PartnerEngine } from "../src/partners.js";
import { createAuthentication, createDemoAccounts } from "../src/auth.js";
import { AdminSecurity, adminRoles, base32, totp } from "../src/admin-security.js";

function fixture() {
  const store = new RideStore(":memory:");
  const accounts = createDemoAccounts("TestPassword!2026");
  const authentication = createAuthentication(accounts);
  const encryption = new PartnerEngine(
    store,
    accounts,
    () => ({ orders: [], drivers: [] }),
    randomBytes(32),
  );
  let timestamp = 1700000000000;
  const security = new AdminSecurity(
    store,
    accounts,
    authentication,
    encryption,
    () => timestamp,
  );
  return {
    store,
    accounts,
    security,
    advance: (milliseconds) => (timestamp += milliseconds),
  };
}
test("TOTP implements the RFC 6238 SHA-1 vector", () => {
  const secret = base32(Buffer.from("12345678901234567890"));
  assert.equal(totp(secret, 59000), "287082");
});
test("admin login requires password and MFA; encrypted enrollment persists and sessions expire", () => {
  const { store, security, advance } = fixture();
  try {
    const login = security.login(
      { phone: "08010000002", password: "TestPassword!2026" },
      "one",
    );
    assert.equal(login.enrollment, true);
    assert.throws(() =>
      security.verify({ challenge: login.challenge, code: "000000" }, "one"),
    );
    const result = security.verify(
      { challenge: login.challenge, code: totp(login.secret, 1700000000000) },
      "one",
    );
    assert.equal(result.session.role, "SUPER_ADMIN");
    assert.equal(security.session(result.token).userId, "admin-1");
    const persisted = store.database
      .prepare("SELECT document FROM admin_staff WHERE user_id='admin-1'")
      .get().document;
    assert.equal(persisted.includes(login.secret), false);
    assert.throws(() =>
      security.verify(
        { challenge: login.challenge, code: totp(login.secret, 1700000000000) },
        "one",
      ),
    );
    const next = security.login(
      { phone: "08010000002", password: "TestPassword!2026" },
      "two",
    );
    assert.equal(next.secret, undefined);
    assert.throws(() =>
      security.verify(
        { challenge: next.challenge, code: totp(login.secret, 1700000000000) },
        "two",
      ),
    );
    advance(8 * 3600000 + 1);
    assert.equal(security.session(result.token), null);
  } finally {
    store.database.close();
  }
});
test("customer signup identity cannot use admin login; finance and dispatch permissions are separated", () => {
  const { store, security } = fixture();
  try {
    assert.throws(
      () =>
        security.login(
          { phone: "08010000001", password: "TestPassword!2026" },
          "customer",
        ),
      /not authorized/,
    );
    security.require({ permissions: adminRoles.DISPATCH_ADMIN }, "dispatch");
    assert.throws(() =>
      security.require({ permissions: adminRoles.DISPATCH_ADMIN }, "finance"),
    );
    assert.throws(() =>
      security.require({ permissions: adminRoles.FINANCE_ADMIN }, "dispatch"),
    );
    assert.throws(() => security.csrf({ csrf: "correct" }, "wrong"));
    security.audit("admin-1", "TEST", "test");
    assert.throws(
      () => store.database.prepare("UPDATE admin_audit SET document='{}'").run(),
      /immutable/,
    );
  } finally {
    store.database.close();
  }
});
test("staff disable revokes sessions immediately and login attempts are bounded", () => {
  const { store, security } = fixture();
  try {
    const login = security.login(
      { phone: "08010000002", password: "TestPassword!2026" },
      "staff",
    );
    const result = security.verify(
      { challenge: login.challenge, code: totp(login.secret, 1700000000000) },
      "staff",
    );
    security.saveStaff({ ...security.staff("admin-1"), active: false });
    assert.equal(security.session(result.token), null);
    for (let index = 0; index < 10; index++)
      assert.throws(() => security.login({}, "attacker"));
    assert.throws(() => security.login({}, "attacker"), /Too many/);
    // The proxy shares one address; another account can still sign in from it.
    security.saveStaff({ ...security.staff("admin-1"), active: true });
    for (let index = 0; index < 10; index++)
      assert.throws(() =>
        security.login({ phone: "08010000001", password: "wrong" }, "proxy"),
      );
    assert.ok(
      security.login({ phone: "08010000002", password: "TestPassword!2026" }, "proxy")
        .challenge,
    );
  } finally {
    store.database.close();
  }
});
