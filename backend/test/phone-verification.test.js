import test from "node:test";
import assert from "node:assert/strict";
import { RideStore } from "../src/ride-store.js";
import {
  PhoneVerification,
  TermiiProvider,
  termiiConfiguration,
} from "../src/phone-verification.js";
import { createAuthentication, createDemoAccounts, normalizePhone } from "../src/auth.js";
import { MobileSessions } from "../src/mobile-sessions.js";

function fixture(t, options = {}) {
  const store = new RideStore(":memory:");
  t.after(() => store.close());
  let timestamp = 1000000;
  const codes = new Map();
  const otp = new PhoneVerification(store, {
    config: termiiConfiguration({ TERMII_MODE: "mock" }),
    now: () => timestamp,
    mockSink: (id, code) => {
      codes.set(id, code);
    },
    ...options,
  });
  const accounts = createDemoAccounts("Password-test-2026");
  const auth = createAuthentication(
    accounts,
    () => timestamp,
    async () => {},
    (user) => user,
    new MobileSessions(store.database, () => timestamp),
    otp,
  );
  return {
    store,
    otp,
    codes,
    accounts,
    auth,
    advance: (value) => (timestamp += value),
    send: (phone = "08012345678", purpose = "registration", owner = null) =>
      otp.send({ phone, purpose }, "ip-1", owner),
    verify: (challenge) =>
      otp.verify(
        { challengeId: challenge.challengeId, code: codes.get(challenge.challengeId) },
        "ip-1",
      ),
  };
}

test("normalization handles Nigerian local, international and digit-only forms", () => {
  for (const phone of ["08012345678", "+2348012345678", "2348012345678", "0801 234 5678"])
    assert.equal(normalizePhone(phone), "+2348012345678");
  for (const phone of ["080123", "abc", null]) assert.equal(normalizePhone(phone), null);
});

test("random six-digit mock codes are hashed, not returned or exposed by monitoring", async (t) => {
  const f = fixture(t);
  const first = await f.send();
  const code = f.codes.get(first.challengeId);
  assert.match(code, /^\d{6}$/);
  assert.ok(!JSON.stringify(first).includes(code));
  assert.ok(!JSON.stringify(f.otp.summary()).includes(code));
  const document = f.otp.get(first.challengeId);
  assert.ok(!JSON.stringify(document).includes(code));
  assert.notEqual(document.codeHash, code);
  assert.equal(document.expiresAt - document.createdAt, 300000);
});

test("registration requires a bound verified one-use grant and preserves legacy login", async (t) => {
  const f = fixture(t);
  const payload = {
    name: "New Customer",
    phone: "08012345678",
    password: "Password-test-2026",
  };
  await assert.rejects(
    f.auth.signup({ ...payload, phoneVerified: true }, "signup-1"),
    /Verify your phone/,
  );
  assert.equal(f.accounts.length, 3);
  const challenge = await f.send();
  const grant = await f.verify(challenge);
  await assert.rejects(
    f.auth.signup(
      { ...payload, phone: "08012345679", verificationToken: grant.verificationToken },
      "signup-2",
    ),
    /Verify/,
  );
  const result = await f.auth.signup(
    { ...payload, verificationToken: grant.verificationToken },
    "signup-3",
  );
  assert.equal(result.user.phoneVerified, true);
  assert.equal(f.otp.get(challenge.challengeId).status, "CONSUMED");
  assert.throws(
    () => f.otp.authorize(grant.verificationToken, payload.phone, "registration"),
    /Verify/,
  );
  await assert.rejects(
    f.auth.signup({ ...payload, verificationToken: grant.verificationToken }, "signup-4"),
    /Verify/,
  );
  // An unauthenticated probe cannot distinguish an existing phone from a new one.
  await assert.rejects(
    f.auth.signup({ ...payload, phone: "08010000001" }, "probe"),
    /Verify/,
  );
  f.advance(60001);
  const duplicateChallenge = await f.send();
  const duplicateGrant = await f.verify(duplicateChallenge);
  const duplicate = await f.auth.signup(
    { ...payload, verificationToken: duplicateGrant.verificationToken },
    "owned-duplicate",
  );
  assert.equal(duplicate.status, 409);
  assert.ok(f.auth.login("08010000001", "Password-test-2026", "legacy").token);
  assert.equal(
    f.store.database.prepare("SELECT COUNT(*) AS count FROM phone_verifications").get()
      .count,
    1,
  );
});

test("expiry, five-attempt lockout and verification replay are enforced", async (t) => {
  const f = fixture(t);
  const first = await f.send();
  const incorrect = f.codes.get(first.challengeId) === "000000" ? "111111" : "000000";
  for (let attempt = 0; attempt < 5; attempt++)
    await assert.rejects(
      f.otp.verify({ challengeId: first.challengeId, code: incorrect }, "ip-1"),
      /Invalid|Too many/,
    );
  await assert.rejects(f.verify(first), /new verification/);
  const next = await f.send("08012345679");
  f.advance(300001);
  await assert.rejects(f.verify(next), /expired/);
  const third = await f.send("08012345670");
  await f.verify(third);
  await assert.rejects(f.verify(third), /new verification/);
});

test("resend cooldown, invalidation, phone and IP limits survive reconstruction", async (t) => {
  const f = fixture(t);
  const first = await f.send();
  await assert.rejects(f.send(), /60 seconds/);
  f.advance(60001);
  await f.send();
  await assert.rejects(f.verify(first), /new verification/);
  for (let attempt = 0; attempt < 3; attempt++) {
    f.advance(60001);
    await f.send();
  }
  f.advance(60001);
  await assert.rejects(f.send(), /Too many/);
  const rebuilt = new PhoneVerification(f.store, {
    config: f.otp.config,
    now: () => 1300005,
  });
  await assert.rejects(
    rebuilt.send({ phone: "08012345678", purpose: "registration" }, "ip-2"),
    /Too many/,
  );
  const g = fixture(t);
  for (let index = 0; index < 20; index++)
    await g.send(`0801234${String(index).padStart(4, "0")}`);
  await assert.rejects(g.send("08099999999"), /Too many/);
});

test("mock/live isolation and production fail closed without configured live SMS", async (t) => {
  assert.throws(() => termiiConfiguration({ NODE_ENV: "production" }), /cannot run/);
  assert.equal(termiiConfiguration({ TERMII_MODE: "live" }).configured, false);
  const f = fixture(t);
  const first = await f.send();
  const live = new PhoneVerification(f.store, {
    config: termiiConfiguration({ TERMII_MODE: "live" }),
  });
  await assert.rejects(
    live.send({ phone: "08012345679", purpose: "registration" }, "ip"),
    /not configured/,
  );
  await assert.rejects(
    live.verify(
      { challengeId: first.challengeId, code: f.codes.get(first.challengeId) },
      "ip",
    ),
    /new verification/,
  );
  assert.equal(
    termiiConfiguration({
      TERMII_MODE: "live",
      TERMII_API_KEY: "test",
      TERMII_SENDER_ID: "RushBox",
      TERMII_BASE_URL: "https://attacker.invalid",
    }).configured,
    false,
  );
});

test("Termii adapter uses documented token endpoints, formats and verifies phone ownership", async () => {
  const calls = [];
  const provider = new TermiiProvider(
    termiiConfiguration({
      TERMII_MODE: "live",
      TERMII_API_KEY: "fixture-secret",
      TERMII_SENDER_ID: "RushBox",
      TERMII_BASE_URL: "https://api.ng.termii.com",
    }),
    async (url, options) => {
      calls.push({ url, body: JSON.parse(options.body) });
      return {
        ok: true,
        json: async () =>
          url.endsWith("send")
            ? { pinId: "termii-id", smsStatus: "Message Sent" }
            : { verified: "True", msisdn: "2348012345678" },
      };
    },
  );
  assert.equal(await provider.send("+2348012345678"), "termii-id");
  assert.equal(calls[0].body.to, "2348012345678");
  assert.equal(calls[0].body.pin_length, 6);
  assert.equal(calls[0].body.pin_attempts, 5);
  assert.equal(calls[0].body.pin_time_to_live, 5);
  assert.equal(await provider.verify("termii-id", "123456", "+2348012345678"), true);
  assert.equal(await provider.verify("termii-id", "123456", "+2348012345679"), false);
  assert.equal(calls[1].body.pin_id, "termii-id");
});

test("provider failures are sanitized, persisted and cannot bypass registration", async (t) => {
  const f = fixture(t, {
    config: { mode: "live", configured: true },
    provider: {
      send: async () => {
        throw Object.assign(new Error("SMS unavailable"), { status: 503 });
      },
    },
  });
  await assert.rejects(f.send(), /unavailable/);
  assert.equal(f.otp.summary().deliveryErrors, 1);
  const provider = new TermiiProvider(
    { configured: true, baseUrl: "https://api.ng.termii.com" },
    async () => {
      throw new Error("secret-api-key");
    },
  );
  await assert.rejects(
    provider.send("+2348012345678"),
    (error) => !error.message.includes("secret-api-key") && error.status === 503,
  );
});

test("phone changes require authenticated owner, password and matching purpose; no duplicate accounts", async (t) => {
  const f = fixture(t);
  const first = await f.send("08012345678", "phone_change", "customer-1");
  await assert.rejects(
    f.otp.verify(
      { challengeId: first.challengeId, code: f.codes.get(first.challengeId) },
      "ip",
      "partner-1",
    ),
    /not found/,
  );
  const grant = await f.otp.verify(
    { challengeId: first.challengeId, code: f.codes.get(first.challengeId) },
    "ip",
    "customer-1",
  );
  await assert.rejects(
    f.auth.changePhone(
      {
        phone: "08012345678",
        verificationToken: grant.verificationToken,
        password: "wrong",
      },
      { id: "customer-1" },
    ),
    /password/,
  );
  const result = await f.auth.changePhone(
    {
      phone: "08012345678",
      verificationToken: grant.verificationToken,
      password: "Password-test-2026",
    },
    { id: "customer-1" },
  );
  assert.equal(result.user.phoneVerified, true);
  assert.equal(result.user.phone, "+2348012345678");
  assert.equal(f.accounts.length, 3);
  assert.equal(
    f.auth.login("08010000001", "Password-test-2026", "old-phone").status,
    401,
  );
});

test("concurrent verification and signup requests cannot reuse a challenge", async (t) => {
  const f = fixture(t);
  const challenge = await f.send();
  const results = await Promise.allSettled([f.verify(challenge), f.verify(challenge)]);
  assert.equal(results.filter((item) => item.status === "fulfilled").length, 1);
  const grant = results.find((item) => item.status === "fulfilled").value
    .verificationToken;
  const payload = {
    name: "New Customer",
    phone: "08012345678",
    password: "Password-test-2026",
    verificationToken: grant,
  };
  const registrations = await Promise.allSettled([
    f.auth.signup(payload, "1"),
    f.auth.signup(payload, "2"),
  ]);
  assert.equal(
    registrations.filter((item) => item.status === "fulfilled" && item.value.token)
      .length,
    1,
  );
});

test("service-wide caps bound SMS sends across addresses and numbers", async (t) => {
  const { otp } = fixture(t, {
    config: {
      ...termiiConfiguration({ TERMII_MODE: "mock" }),
      globalHourlyLimit: 3,
    },
  });
  for (let index = 0; index < 3; index += 1)
    await otp.send(
      { phone: `0803000000${index}`, purpose: "registration" },
      "ip-" + index,
    );
  await assert.rejects(
    otp.send({ phone: "08030000009", purpose: "registration" }, "ip-9"),
    (error) => error.status === 429,
  );
});
