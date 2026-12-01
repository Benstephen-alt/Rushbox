import { TermiiProvider } from "../src/phone-verification.js";
import test from "node:test";
import assert from "node:assert/strict";
import { RideStore } from "../src/ride-store.js";
import { PhoneVerification, termiiConfiguration } from "../src/phone-verification.js";
import { createAuthentication, createDemoAccounts } from "../src/auth.js";
import { MobileSessions } from "../src/mobile-sessions.js";
import { AccountCredentials } from "../src/account-credentials.js";
import { PasswordRecovery } from "../src/password-recovery.js";
import { FinancialLedger } from "../src/financial-ledger.js";
import { FinancialOperations } from "../src/financial-operations.js";

function setup(t, options = {}) {
  const store = new RideStore(":memory:");
  t.after(() => store.close());
  let clock = 1000000;
  const now = () => clock;
  const codes = new Map();
  const otp = new PhoneVerification(store, {
    config: termiiConfiguration({ TERMII_MODE: "mock" }),
    now,
    mockSink: (id, code) => {
      codes.set(id, code);
    },
    ...options,
  });
  const accounts = createDemoAccounts("Previous-private-2026!");
  const credentials = new AccountCredentials(store.database);
  const mobile = new MobileSessions(store.database, now);
  const auth = createAuthentication(
    accounts,
    now,
    async () => {},
    (user) => user,
    mobile,
    otp,
    credentials,
  );
  const recovery = new PasswordRecovery({
    store,
    accounts,
    phoneVerification: otp,
    authentication: auth,
    credentials,
    now,
  });
  const request = (phone = accounts[0].phone) => recovery.request({ phone }, "test-ip");
  const verified = async () => {
    const sent = request();
    await recovery.queue;
    const item = recovery.get(sent.challengeId);
    return recovery.verify(
      { challengeId: sent.challengeId, code: codes.get(item.otpId) },
      "test-ip",
    );
  };
  const reset = (token) =>
    recovery.reset(
      {
        resetToken: token,
        password: "New-long-private-2026!",
        confirmPassword: "New-long-private-2026!",
      },
      "test-ip",
    );
  return {
    store,
    accounts,
    credentials,
    mobile,
    auth,
    recovery,
    otp,
    codes,
    now,
    advance: (ms) => (clock += ms),
    request,
    verified,
    reset,
  };
}

test("recovery replaces password, revokes cookie/access/refresh sessions, preserves account and finance records", async (t) => {
  const f = setup(t);
  const account = f.accounts[0];
  Object.assign(account, {
    phoneVerified: true,
    approvalStatus: "PENDING",
    roles: ["CUSTOMER", "TAXI_DRIVER"],
    withdrawalPinHash: "unchanged-pin-hash",
  });
  const ledger = new FinancialLedger(f.store, { environment: "mock", now: f.now });
  ledger.post("fixture-wallet", [
    { kind: "PAYMENT_CLEARING", debitKobo: 250000 },
    { kind: "CUSTOMER_WALLET", owner: account.id, creditKobo: 250000 },
  ]);
  f.store.database.prepare("INSERT INTO finance_records VALUES (?,?,?,?)").run(
    "banks",
    "fixture-bank",
    "mock",
    JSON.stringify({
      id: "fixture-bank",
      ownerId: account.id,
      encrypted: "unchanged-bank-ciphertext",
    }),
  );
  const bankBefore = f.store.database
    .prepare("SELECT document FROM finance_records WHERE collection='banks'")
    .get().document;
  const original = { ...account };
  const cookie = f.auth.login(account.phone, "Previous-private-2026!", "login-ip");
  const otherCookie = f.auth.login(account.phone, "Previous-private-2026!", "another-ip");
  const tokens = f.auth.mobileExchange(otherCookie.token, "device-recovery-fixture-01");
  const verified = await f.verified();
  const rawStored = f.store.database
    .prepare("SELECT digest FROM password_reset_tokens")
    .get().digest;
  assert.notEqual(rawStored, verified.resetToken);
  assert.equal(f.reset(verified.resetToken).success, true);
  await f.recovery.queue;
  assert.equal(f.auth.userForToken(cookie.token), null);
  assert.equal(f.auth.userForToken(tokens.accessToken), null);
  assert.throws(() => f.auth.mobileRefresh(tokens.refreshToken));
  assert.equal(
    f.auth.login(account.phone, "Previous-private-2026!", "new-ip").status,
    401,
  );
  assert.ok(f.auth.login(account.phone, "New-long-private-2026!", "new-ip").token);
  for (const key of [
    "role",
    "roles",
    "approvalStatus",
    "phoneVerified",
    "withdrawalPinHash",
  ])
    assert.deepEqual(account[key], original[key]);
  assert.equal(ledger.balance("CUSTOMER_WALLET", account.id), 250000);
  assert.equal(
    f.store.database
      .prepare("SELECT document FROM finance_records WHERE collection='banks'")
      .get().document,
    bankBefore,
  );
  assert.throws(
    () => new FinancialOperations(ledger, {}).requireRecoveryClearance(account.id),
    /temporarily restricted/,
  );
  const restarted = createDemoAccounts("Previous-private-2026!");
  f.credentials.hydrate(restarted);
  const restartedAuth = createAuthentication(
    restarted,
    f.now,
    async () => {},
    (u) => u,
    f.mobile,
    f.otp,
    f.credentials,
  );
  assert.ok(
    restartedAuth.login(account.phone, "New-long-private-2026!", "restart-ip").token,
  );
  assert.throws(() => f.reset(verified.resetToken), /authorization/);
  assert.ok(!JSON.stringify(f.recovery.summary()).includes(verified.resetToken));
});

test("unregistered and admin numbers get identical response shape without SMS; malformed numbers fail", async (t) => {
  const f = setup(t);
  const unknown = f.request("08019999999");
  const admin = f.request(f.accounts[1].phone);
  await f.recovery.queue;
  assert.equal(unknown.message, admin.message);
  assert.deepEqual(Object.keys(unknown), Object.keys(admin));
  assert.equal(f.codes.size, 0);
  assert.throws(() => f.request("123"), /Nigerian/);
  const staffId = "staff-fixture";
  f.store.database
    .prepare("INSERT INTO admin_staff VALUES (?,?)")
    .run(
      f.accounts[0].id,
      JSON.stringify({ userId: f.accounts[0].id, active: true, role: "FINANCE_ADMIN" }),
    );
  f.request();
  await f.recovery.queue;
  assert.equal(f.codes.size, 0);
});

test("wrong codes lock after five attempts and registration codes cannot reset a password", async (t) => {
  const f = setup(t);
  const sent = f.request();
  await f.recovery.queue;
  for (let i = 0; i < 5; i++)
    await assert.rejects(
      f.recovery.verify({ challengeId: sent.challengeId, code: "bad" }, "test-ip"),
    );
  const item = f.recovery.get(sent.challengeId);
  await assert.rejects(
    f.recovery.verify(
      { challengeId: sent.challengeId, code: f.codes.get(item.otpId) },
      "test-ip",
    ),
  );
  assert.equal(f.recovery.summary()[0].suspicious, true);
  f.advance(61000);
  const registration = await f.otp.send(
    { phone: "08018888888", purpose: "registration" },
    "registration-ip",
  );
  await assert.rejects(
    f.recovery.verify(
      {
        challengeId: registration.challengeId,
        code: f.codes.get(registration.challengeId),
      },
      "test-ip",
    ),
  );
  await assert.rejects(
    f.otp.send(
      { phone: "08018888887", purpose: "PASSWORD_RESET" },
      "attacker-ip",
      f.accounts[0].id,
    ),
  );
});

test("expired OTPs and reset tokens fail; cooldown and per-phone request caps apply", async (t) => {
  const f = setup(t);
  const sent = f.request();
  await f.recovery.queue;
  assert.throws(() => f.request(), /wait/);
  f.advance(300001);
  await assert.rejects(
    f.recovery.verify({ challengeId: sent.challengeId, code: "000000" }, "test-ip"),
    /expired/,
  );
  const verified = await f.verified();
  f.advance(600001);
  assert.throws(() => f.reset(verified.resetToken), /authorization/);
});

test("replacement invalidates previous OTP and token only on successful issuance", async (t) => {
  const f = setup(t);
  const token = await f.verified();
  f.advance(61000);
  const next = f.request();
  await f.recovery.queue;
  assert.throws(() => f.reset(token.resetToken), /authorization/);
  f.advance(61000);
  f.request();
  await f.recovery.queue;
  f.advance(61000);
  assert.throws(() => f.request(), /Too many/);
  const nextItem = f.recovery.get(next.challengeId);
  await assert.rejects(
    f.recovery.verify(
      { challengeId: next.challengeId, code: f.codes.get(nextItem.otpId) },
      "test-ip",
    ),
  );
});

test("weak, mismatched and previous passwords cannot consume a valid reset token", async (t) => {
  const f = setup(t);
  const token = await f.verified();
  for (const [password, confirmation] of [
    ["short", "short"],
    ["password123", "password123"],
    ["Strong-private-2026!", "different"],
    ["Previous-private-2026!", "Previous-private-2026!"],
  ])
    assert.throws(() =>
      f.recovery.reset(
        { resetToken: token.resetToken, password, confirmPassword: confirmation },
        "test-ip",
      ),
    );
  assert.equal(f.reset(token.resetToken).success, true);
  await f.recovery.queue;
});

test("Termii failure remains generic, does not grant reset authority and does not leak provider errors", async (t) => {
  const f = setup(t, {
    config: { mode: "live", configured: true },
    provider: {
      send: async () => {
        throw Error("provider private payload");
      },
    },
  });
  const response = f.request();
  await f.recovery.queue;
  assert.equal(f.recovery.get(response.challengeId).smsStatus, "DELIVERY_ERROR");
  assert.ok(!JSON.stringify(response).includes("private"));
  await assert.rejects(
    f.recovery.verify({ challengeId: response.challengeId, code: "123456" }, "test-ip"),
  );
  assert.throws(() => f.reset("0".repeat(64)), /authorization/);
});

test("failed replacement delivery preserves verified reset authorization", async (t) => {
  const f = setup(t);
  const token = await f.verified();
  f.advance(61000);
  f.otp.mockSink = () => {
    throw Error("simulated failure");
  };
  const replacement = f.request();
  await f.recovery.queue;
  assert.equal(f.recovery.get(replacement.challengeId).smsStatus, "DELIVERY_ERROR");
  assert.equal(f.reset(token.resetToken).success, true);
  await f.recovery.queue;
});
test("Termii recovery reuses sender/channel and sends password-change notice", async () => {
  const calls = [];
  const config = termiiConfiguration({
    TERMII_MODE: "live",
    TERMII_API_KEY: "fixture-only",
    TERMII_SENDER_ID: "RushBox",
    TERMII_CHANNEL: "dnd",
    TERMII_BASE_URL: "https://api.ng.termii.com",
  });
  const provider = new TermiiProvider(config, async (url, options) => {
    calls.push({ url, body: JSON.parse(options.body) });
    return {
      ok: true,
      json: async () =>
        url.includes("/otp/")
          ? { pinId: "fixture-id", smsStatus: "Message Sent" }
          : { message_id: "notice-fixture" },
    };
  });
  await provider.send("+2348010000001", "PASSWORD_RESET");
  await provider.notifyPasswordChanged("+2348010000001");
  assert.equal(calls[0].body.pin_length, 6);
  assert.equal(calls[0].body.pin_attempts, 5);
  assert.equal(calls[0].body.pin_time_to_live, 5);
  assert.match(calls[0].body.message_text, /password reset code/);
  assert.equal(calls[1].url, "https://api.ng.termii.com/api/sms/send");
  assert.equal(calls[1].body.from, "RushBox");
  assert.equal(calls[1].body.channel, "dnd");
  assert.equal(calls[1].body.to, "2348010000001");
});

test("recovery SMS limits apply per requester, not to everyone at once", async (t) => {
  const { otp, accounts, recovery } = setup(t);
  const { createHash } = await import("node:crypto");
  accounts.push({ ...accounts[0], id: "customer-extra", phone: "08030000123" });
  const first = recovery.request({ phone: accounts[0].phone }, "attacker-ip");
  await recovery.queue;
  const key = recovery.get(first.challengeId).requesterKey;
  assert.match(key, /^[a-f0-9]{64}$/);
  // Use up the OTP per-address allowance for this requester only.
  const bucket = "send-ip:" + createHash("sha256").update("recovery:" + key).digest("hex");
  for (let index = 0; index < 25; index += 1)
    try {
      otp.rate(bucket, 20, 3600000);
    } catch {}
  const blocked = recovery.request({ phone: accounts[2].phone }, "attacker-ip");
  await recovery.queue;
  assert.equal(recovery.get(blocked.challengeId).smsStatus, "DELIVERY_ERROR");
  // A different person's recovery still sends their code.
  const honest = recovery.request({ phone: "08030000123" }, "honest-ip");
  await recovery.queue;
  assert.equal(recovery.get(honest.challengeId).smsStatus, "PROVIDER_ACCEPTED");
});
