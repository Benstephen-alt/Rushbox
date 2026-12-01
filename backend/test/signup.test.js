import test from "node:test";
import assert from "node:assert/strict";
import {
  createAuthentication,
  createDemoAccounts,
  normalizePhone,
  stateForUser,
} from "../src/auth.js";
import { initialState } from "../src/domain.js";

const payload = {
  name: "New Customer",
  phone: "08023456789",
  email: "customer@example.com",
  password: "A-test-password!123",
  role: "admin",
  driverId: "d1",
};

test("signup persists only hashed credentials and always grants the customer role", async () => {
  const accounts = [];
  let persisted;
  const auth = createAuthentication(accounts, Date.now, async (records) => {
    persisted = structuredClone(records);
  });
  const result = await auth.signup(payload, "test");
  assert.equal(result.user.role, "customer");
  assert.equal(result.user.driverId, undefined);
  assert.equal(result.user.phone, "+2348023456789");
  assert.equal(result.user.phoneVerified, false);
  assert.equal(result.user.passwordHash, undefined);
  assert.equal(persisted[0].password, undefined);
  assert.notEqual(persisted[0].passwordHash, payload.password);
  assert.equal(auth.userForToken(result.token).id, result.user.id);
  const restarted = createAuthentication(persisted);
  assert.equal(
    restarted.login("+234 802 345 6789", payload.password, "test").user.id,
    result.user.id,
  );
  assert.equal(stateForUser(initialState(), result.user, {}).orders.length, 0);
});

test("concurrent registrations for equivalent phone numbers create one account", async () => {
  const accounts = [];
  let writes = 0;
  const auth = createAuthentication(accounts, Date.now, async () => {
    writes += 1;
  });
  const results = await Promise.all([
    auth.signup(payload, "test"),
    auth.signup({ ...payload, phone: "+2348023456789" }, "test"),
  ]);
  assert.equal(results.filter((result) => result.user).length, 1);
  assert.equal(results.filter((result) => result.status === 409).length, 1);
  assert.equal(accounts.length, 1);
  assert.equal(writes, 1);
});

test("signup rejects invalid details and duplicate seeded phones", async () => {
  const auth = createAuthentication(createDemoAccounts("Seed-password!123"));
  for (const [index, invalid] of [
    { name: " " },
    { phone: "invalid" },
    { password: "short" },
    { email: "bad-email" },
  ].entries()) {
    assert.equal(
      (await auth.signup({ ...payload, ...invalid }, "test-" + index)).status,
      400,
    );
  }
  assert.equal(
    (await auth.signup({ ...payload, phone: "+2348010000001" }, "duplicate")).status,
    409,
  );
  assert.equal(normalizePhone("0802 345 6789"), "+2348023456789");
});

test("persistence failure does not create an in-memory account or usable session", async () => {
  const accounts = [];
  const auth = createAuthentication(accounts, Date.now, async () => {
    throw new Error("Storage unavailable");
  });
  await assert.rejects(auth.signup(payload, "test"), /Storage unavailable/);
  assert.equal(accounts.length, 0);
  assert.equal(auth.login(payload.phone, payload.password, "test").status, 401);
});

test("signup attempts are rate limited", async () => {
  const auth = createAuthentication([]);
  for (let attempt = 0; attempt < 5; attempt += 1) {
    assert.equal(
      (await auth.signup({ ...payload, password: "short" }, "test")).status,
      400,
    );
  }
  assert.equal((await auth.signup(payload, "test")).status, 429);
});
