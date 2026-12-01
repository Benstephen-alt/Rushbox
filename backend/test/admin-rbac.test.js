import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { RideStore } from "../src/ride-store.js";
import { PartnerEngine } from "../src/partners.js";
import { createAuthentication, createDemoAccounts } from "../src/auth.js";
import { AdminSecurity, totp } from "../src/admin-security.js";
import { PhoneVerification, termiiConfiguration } from "../src/phone-verification.js";
import { permissionCatalog } from "../src/admin-permissions.js";

function fixture(t) {
  const store = new RideStore(":memory:");
  t.after(() => store.close());
  const accounts = createDemoAccounts("Private-admin-fixture-2026!");
  let timestamp = 1700000000000;
  const now = () => timestamp;
  const codes = new Map();
  const otp = new PhoneVerification(store, {
    config: termiiConfiguration({ TERMII_MODE: "mock" }),
    now,
    mockSink: (id, code) => codes.set(id, code),
  });
  const auth = createAuthentication(
    accounts,
    now,
    async () => {},
    (user) => user,
    null,
    otp,
  );
  const encryption = new PartnerEngine(
    store,
    accounts,
    () => ({ orders: [], drivers: [], vendors: [] }),
    randomBytes(32),
  );
  const security = new AdminSecurity(store, accounts, auth, encryption, now);
  const rbac = security.rbac;
  const login = (phone, password = "Private-admin-fixture-2026!") => {
    const challenge = security.login({ phone, password }, "fixture-ip");
    const staff = accounts.find(
      (a) => a.phone === phone || a.phone === "+234" + phone.slice(1),
    );
    const secret =
      challenge.secret || encryption.open(security.staff(staff.id).totp).secret;
    return security.verify(
      { challenge: challenge.challenge, code: totp(secret, now()) },
      "fixture-ip",
    );
  };
  const owner = login("08010000002");
  const assign = (userId, roleIds, permissions = []) => {
    security.saveStaff({ userId, active: true, role: roleIds[0], rbacVersion: 1 });
    rbac.assign(userId, rbac.validateAssignments(roleIds, permissions));
  };
  return {
    store,
    accounts,
    security,
    rbac,
    otp,
    codes,
    auth,
    owner,
    login,
    assign,
    advance: (ms) => (timestamp += ms),
    now,
  };
}

test("database role templates preserve the owner and protect primary access", (t) => {
  const f = fixture(t);
  assert.equal(f.owner.session.role, "SUPER_ADMIN");
  for (const p of permissionCatalog)
    assert.ok(f.owner.session.permissions.includes(p.id));
  for (const role of [
    "FINANCE_ADMIN",
    "DELIVERY_ADMIN",
    "TRANSPORT_ADMIN",
    "RESTAURANT_ADMIN",
    "SUPPORT_ADMIN",
    "VERIFICATION_ADMIN",
    "MARKETING_ADMIN",
    "OPERATIONS_ADMIN",
    "CUSTOM_ADMIN",
  ])
    assert.ok(f.rbac.roles().some((r) => r.id === role));
  assert.throws(
    () => f.rbac.updateAccount(f.owner.session, { userId: "admin-1", active: false }),
    /primary/,
  );
  assert.throws(
    () =>
      f.rbac.updateAccount(f.owner.session, {
        userId: "admin-1",
        roleIds: ["CUSTOM_ADMIN"],
      }),
    /primary/,
  );
  assert.throws(
    () => f.rbac.updateRole(f.owner.session, { id: "SUPER_ADMIN" }),
    /protected/,
  );
});

test("multiple database roles and individual grants combine; unknown grants and self-promotion fail", (t) => {
  const f = fixture(t);
  const custom = f.rbac.updateRole(f.owner.session, {
    name: "Parcel viewer",
    description: "Read-only parcel operations",
    permissions: ["delivery.packages.view"],
  });
  f.assign("customer-1", [custom.id, "SUPPORT_ADMIN"], ["finance.wallets.view"]);
  const session = f.login("08010000001").session;
  assert.ok(session.permissions.includes("delivery.packages.view"));
  assert.ok(session.permissions.includes("support.respond"));
  assert.ok(session.permissions.includes("finance.wallets.view"));
  assert.throws(() => f.rbac.updateRole(session, { name: "Escalation" }), /Super Admin/);
  assert.throws(
    () =>
      f.rbac.updateAccount(session, { userId: session.userId, roleIds: ["SUPER_ADMIN"] }),
    /Super Admin/,
  );
  assert.throws(() => f.rbac.validateAssignments(["CUSTOM_ADMIN"], ["*"]), /Unsupported/);
  assert.throws(
    () =>
      f.rbac.validateAssignments(["CUSTOM_ADMIN"], ["administration.accounts.manage"]),
    /Unsupported/,
  );
  assert.throws(
    () => f.rbac.authorize(session, "packages/action", "POST", { action: "cancel" }),
    /permissions/,
  );
});

test("delivery administrators have scoped earnings visibility without payout authority; finance cannot manage administrators", (t) => {
  const f = fixture(t);
  for (const role of ["DELIVERY_ADMIN", "RESTAURANT_ADMIN"]) {
    f.assign("customer-1", [role]);
    const session = {
      userId: "customer-1",
      permissions: f.rbac.effective("customer-1").permissions,
      mfaVerifiedAt: f.now(),
    };
    for (const path of [
      "wallets",
      "payments",
      "ledger",
      ...(role === "RESTAURANT_ADMIN" ? ["finance-v2"] : []),
    ])
      assert.throws(() => f.rbac.authorize(session, path, "GET"), /permissions/);
    if (role === "DELIVERY_ADMIN") {
      assert.doesNotThrow(() => f.rbac.authorize(session, "finance-v2", "GET"));
      for (const path of [
        "finance-v2/pt-policy",
        "finance-v2/pt-bulk",
        "finance-v2/paystack-transfer",
      ])
        assert.throws(() => f.rbac.authorize(session, path, "POST", {}));
    }
  }
  f.assign("customer-1", ["FINANCE_ADMIN"]);
  const finance = f.login("08010000001").session;
  assert.throws(
    () => f.rbac.authorize(finance, "staff", "POST", { role: "SUPER_ADMIN" }),
    /Super Admin/,
  );
  assert.throws(() => f.rbac.snapshot(finance), /Super Admin/);
  const overview = f.rbac.project(
    "overview",
    { metrics: { "Platform revenue (NGN)": 5000, "Active taxi trips": 2 }, recent: [] },
    { userId: "partner-1", permissions: ["dashboard.view"] },
  );
  assert.deepEqual(overview.metrics, {});
});

test("permission edits and suspension invalidate sessions immediately", (t) => {
  const f = fixture(t);
  const role = f.rbac.updateRole(f.owner.session, {
    name: "Taxi viewer",
    description: "Read taxi bookings",
    permissions: ["taxi.view"],
  });
  f.assign("customer-1", [role.id]);
  const signedIn = f.login("08010000001");
  const before = f.rbac.roles().find((r) => r.id === role.id);
  f.rbac.updateRole(f.owner.session, {
    ...before,
    permissions: ["delivery.packages.view"],
  });
  assert.equal(f.security.session(signedIn.token), null);
  assert.equal(f.rbac.effective("customer-1").permissions.includes("taxi.view"), false);
  f.rbac.updateAccount(f.owner.session, { userId: "customer-1", active: false });
  assert.throws(() => f.login("08010000001"), /not authorized/);
  f.rbac.updateAccount(f.owner.session, { userId: "customer-1", active: true });
  assert.equal(f.security.staff("customer-1").active, true);
  assert.throws(
    () => f.rbac.updateRole(f.owner.session, { ...before, permissions: [] }),
    /changed/,
  );
});

test("private expiring invitations require purpose-scoped phone verification, own password and MFA", async (t) => {
  const f = fixture(t);
  const invitation = f.rbac.invite(f.owner.session, {
    firstName: "Ada",
    lastName: "Operations",
    email: "ada@example.test",
    phone: "08012223334",
    roleIds: ["DELIVERY_ADMIN", "SUPPORT_ADMIN"],
    permissions: [],
  });
  const token = new URLSearchParams(new URL(invitation.activationUrl).hash.slice(1)).get(
    "invitation",
  );
  assert.ok(!JSON.stringify(f.rbac.invitations()).includes(token));
  assert.ok(!JSON.stringify(f.rbac.snapshot(f.owner.session)).includes(token));
  const challenge = await f.rbac.activationStart(
    { invitationToken: token },
    "invite-ip",
    f.otp,
  );
  assert.equal(
    f.accounts.some((a) => a.phone === "+2348012223334"),
    false,
  );
  const code = f.codes.get(challenge.challengeId);
  await assert.rejects(
    f.rbac.activationFinish(
      {
        invitationToken: token,
        challengeId: challenge.challengeId,
        code,
        password: "weak",
        confirmPassword: "weak",
      },
      "invite-ip",
      f.otp,
    ),
    /12/,
  );
  assert.equal(
    (
      await f.rbac.activationFinish(
        {
          invitationToken: token,
          challengeId: challenge.challengeId,
          code,
          password: "Private-invitation-2026!",
          confirmPassword: "Private-invitation-2026!",
        },
        "invite-ip",
        f.otp,
      )
    ).success,
    true,
  );
  const account = f.accounts.find((a) => a.phone === "+2348012223334");
  assert.deepEqual(
    f.rbac
      .effective(account.id)
      .roles.map((r) => r.id)
      .sort(),
    ["DELIVERY_ADMIN", "SUPPORT_ADMIN"],
  );
  const enrolled = f.security.login(
    { phone: account.phone, password: "Private-invitation-2026!" },
    "new-admin-ip",
  );
  assert.equal(enrolled.enrollment, true);
  assert.equal(
    f.store.database
      .prepare(
        "SELECT count(*) AS count FROM admin_sessions WHERE json_extract(document,'$.userId')=?",
      )
      .get(account.id).count,
    0,
  );
  const mfa = f.security.verify(
    { challenge: enrolled.challenge, code: totp(enrolled.secret, f.now()) },
    "new-admin-ip",
  );
  assert.ok(mfa.session.permissions.includes("delivery.assign"));
  await assert.rejects(
    f.rbac.activationFinish(
      {
        invitationToken: token,
        challengeId: challenge.challengeId,
        code,
        password: "Private-invitation-2026!",
        confirmPassword: "Private-invitation-2026!",
      },
      "invite-ip",
      f.otp,
    ),
    /invitation/,
  );
  assert.ok(
    !JSON.stringify(
      f.store.database.prepare("SELECT document FROM admin_audit").all(),
    ).includes(token),
  );
});

test("expired invitations and ordinary registration challenges cannot activate staff", async (t) => {
  const f = fixture(t);
  const invitation = f.rbac.invite(f.owner.session, {
    firstName: "Bola",
    lastName: "Finance",
    email: "bola@example.test",
    phone: "08015556667",
    roleIds: ["FINANCE_ADMIN"],
    permissions: [],
  });
  const token = new URLSearchParams(new URL(invitation.activationUrl).hash.slice(1)).get(
    "invitation",
  );
  const registration = await f.otp.send(
    { phone: "08015556667", purpose: "registration" },
    "signup-ip",
  );
  await assert.rejects(
    f.rbac.activationFinish(
      {
        invitationToken: token,
        challengeId: registration.challengeId,
        code: f.codes.get(registration.challengeId),
        password: "Private-invitation-2026!",
        confirmPassword: "Private-invitation-2026!",
      },
      "invite-ip",
      f.otp,
    ),
    /invitation phone/,
  );
  f.advance(86400001);
  await assert.rejects(
    f.rbac.activationStart({ invitationToken: token }, "invite-ip", f.otp),
    /expired/,
  );
});

test("financial thresholds require another approver and reject changed/reused approvals", (t) => {
  const f = fixture(t);
  f.assign("customer-1", ["FINANCE_ADMIN"]);
  const checker = f.login("08010000001").session;
  let amountMinor = 10000;
  f.rbac.context = { payments: { get: (id) => ({ id, amountMinor, status: "PAID" }) } };
  const policy = f.rbac.setting("approval-policy");
  f.rbac.approvals.configure(f.owner.session, {
    enabled: true,
    revision: policy.revision,
    reason: "Apply independent refund approval thresholds",
    thresholdsKobo: {
      withdrawals: 5000,
      settlements: 5000,
      refunds: 5000,
      walletAdjustments: 5000,
      highValuePayouts: 1000000,
    },
  });
  const body = {
    paymentId: "fixture-payment",
    reason: "Verified refundable customer funding",
  };
  const pending = f.rbac.approvals.guard(
    f.owner.session,
    "finance-v2/funding-refund",
    body,
  );
  assert.equal(pending.approvalRequired, true);
  assert.throws(
    () =>
      f.rbac.approvals.review(f.owner.session, {
        id: pending.id,
        decision: "APPROVED",
        reason: "Cannot approve own request",
      }),
    /initiating/,
  );
  f.rbac.approvals.review(checker, {
    id: pending.id,
    decision: "APPROVED",
    reason: "Independently verified the source receipt",
  });
  amountMinor++;
  assert.throws(
    () =>
      f.rbac.approvals.guard(f.owner.session, "finance-v2/funding-refund", {
        ...body,
        approvalId: pending.id,
      }),
    /matching/,
  );
  amountMinor--;
  const executing = f.rbac.approvals.guard(f.owner.session, "finance-v2/funding-refund", {
    ...body,
    approvalId: pending.id,
  });
  f.rbac.approvals.finish(executing.executing, true);
  assert.throws(
    () =>
      f.rbac.approvals.guard(f.owner.session, "finance-v2/funding-refund", {
        ...body,
        approvalId: pending.id,
      }),
    /matching/,
  );
});

test("fresh MFA is required for financial changes and audit history cannot be modified", (t) => {
  const f = fixture(t);
  f.advance(300001);
  const current = f.security.session(f.owner.token);
  assert.throws(
    () => f.rbac.authorize(current, "finance-v2/pricing", "POST", { config: {} }),
    (error) => error.status === 428,
  );
  const secret = f.security.encryption.open(f.security.staff("admin-1").totp).secret;
  f.security.stepUp(current, totp(secret, f.now()));
  assert.ok(f.security.session(f.owner.token).mfaVerifiedAt > current.mfaVerifiedAt);
  assert.throws(
    () => f.store.database.prepare("DELETE FROM admin_audit").run(),
    /immutable/,
  );
});

test("custom read-only grants deny direct writes and keep partner service and financial data scoped", (t) => {
  const f = fixture(t);
  f.assign("customer-1", ["CUSTOM_ADMIN"], ["delivery.packages.view"]);
  const observer = f.login("08010000001").session;
  assert.doesNotThrow(() => f.rbac.authorize(observer, "packages", "GET", {}));
  for (const [route, body] of [
    ["packages/action", { action: "assign" }],
    ["packages/action", { action: "cancel" }],
    ["finance-v2", {}],
    ["rbac", {}],
  ]) {
    assert.throws(
      () =>
        f.rbac.authorize(
          observer,
          route,
          route.includes("action") ? "POST" : "GET",
          body,
        ),
      (error) => error.status === 403,
    );
  }
  f.assign("partner-1", ["DELIVERY_ADMIN"]);
  const delivery = f.login("08010000003").session;
  const memberships = [
    { id: "taxi", services: ["TAXI_DRIVER"], financial: { secret: 123 } },
    { id: "rider", services: ["DELIVERY_RIDER"], availableEarnings: 500 },
  ];
  assert.deepEqual(f.rbac.scopeRows("partners", memberships, delivery), [
    { id: "rider", services: ["DELIVERY_RIDER"] },
  ]);
  assert.deepEqual(
    f.rbac
      .scopeRows(
        "applications",
        [
          { id: "a", service: "TAXI_DRIVER" },
          { id: "b", service: "DELIVERY_RIDER" },
        ],
        delivery,
      )
      .map((row) => row.id),
    ["b"],
  );
  const projected = f.rbac.project(
    "finance-v2",
    {
      journals: [{ private: true }],
      trialBalance: [],
      transactions: [{ private: true }],
      webhookBacklog: 1,
      paymentConfiguration: { private: true },
    },
    delivery,
  );
  assert.deepEqual(projected.journals, []);
  assert.equal(projected.paymentConfiguration, undefined);
  assert.equal(projected.webhookBacklog, undefined);
});

test("refund initiators cannot approve or execute, even when optional dual approval is disabled", (t) => {
  const f = fixture(t);
  f.assign("customer-1", ["CUSTOM_ADMIN"], ["finance.refunds.initiate"]);
  f.assign("partner-1", ["CUSTOM_ADMIN"], ["finance.refunds.approve"]);
  const maker = f.login("08010000001").session,
    checker = f.login("08010000003").session;
  f.rbac.context = {
    payments: { get: (id) => ({ id, amountMinor: 1000, status: "PAID" }) },
  };
  const body = { paymentId: "paid-fixture", reason: "Valid refundable funding receipt" };
  assert.equal(f.rbac.setting("approval-policy").enabled, false);
  const pending = f.rbac.approvals.guard(maker, "finance-v2/funding-refund", body);
  assert.equal(pending.approvalRequired, true);
  assert.throws(
    () =>
      f.rbac.approvals.review(maker, {
        id: pending.id,
        decision: "APPROVED",
        reason: "Attempted unauthorized approval",
      }),
    /permission/,
  );
  f.rbac.approvals.review(checker, {
    id: pending.id,
    decision: "APPROVED",
    reason: "Independent receipt review completed",
  });
  for (const session of [maker, checker])
    assert.throws(
      () =>
        f.rbac.approvals.guard(session, "finance-v2/funding-refund", {
          ...body,
          approvalId: pending.id,
        }),
      /execute/,
    );
  assert.ok(
    f.rbac.approvals.guard(f.owner.session, "finance-v2/funding-refund", {
      ...body,
      approvalId: pending.id,
    }).executing,
  );
});

test("server-derived assignments and config differences prevent permission substitution", (t) => {
  const f = fixture(t);
  f.assign(
    "customer-1",
    ["CUSTOM_ADMIN"],
    ["delivery.assign", "delivery.food.view", "finance.config.taxi"],
  );
  const session = f.login("08010000001").session;
  f.rbac.context = {
    getState: () => ({
      orders: [{ id: "assigned", driverId: "rider-1", type: "food" }],
      vendors: [],
    }),
    store: { read: () => ({ packages: [] }) },
    financialPricing: {
      current: () => ({ config: { taxi: { enabled: false }, food: { enabled: false } } }),
    },
  };
  assert.throws(
    () =>
      f.rbac.authorize(session, "orders/action", "POST", {
        id: "assigned",
        action: "assign",
      }),
    /Reassign/,
  );
  assert.throws(
    () =>
      f.rbac.authorize(session, "finance-v2/pricing", "POST", {
        config: { taxi: { enabled: true }, food: { enabled: true } },
      }),
    /food/,
  );
  assert.doesNotThrow(() =>
    f.rbac.authorize(session, "finance-v2/pricing", "POST", {
      config: { taxi: { enabled: true }, food: { enabled: false } },
    }),
  );
});
