import test from "node:test";
import assert from "node:assert/strict";
import {
  createDemoAccounts,
  createAuthentication,
  authorizeAction,
  stateForUser,
  sessionCookie,
} from "../src/auth.js";
import { initialState, command } from "../src/domain.js";

const accounts = createDemoAccounts("Test-password-123!");

test("login uses account role, returns no hashes and rejects incorrect credentials", () => {
  const auth = createAuthentication(accounts);
  assert.equal(auth.login("08010000001", "wrong", "one").status, 401);
  const result = auth.login("08010000001", "Test-password-123!", "one");
  assert.equal(result.user.role, "customer");
  assert.equal(result.user.passwordHash, undefined);
  assert.equal(auth.userForToken(result.token).id, "customer-1");
  assert.match(sessionCookie(result.token), /HttpOnly; SameSite=Strict/);
});

test("sessions expire and logout revokes the token", () => {
  let timestamp = 0;
  const auth = createAuthentication(accounts, () => timestamp);
  const first = auth.login("08010000002", "Test-password-123!", "one");
  auth.logout(first.token);
  assert.equal(auth.userForToken(first.token), null);
  const second = auth.login("08010000002", "Test-password-123!", "two");
  timestamp += 8 * 60 * 60 * 1000;
  assert.equal(auth.userForToken(second.token), null);
});

test("customers cannot dispatch and partners cannot access another partner's job", () => {
  const state = initialState();
  const order = command(state, "create", {
    type: "package",
    pickup: "Lekki",
    destination: "Ikoyi",
  });
  order.driverId = "d2";
  assert.equal(authorizeAction({ role: "customer" }, "assign", {}, state), false);
  assert.equal(authorizeAction({ role: "customer" }, "create", {}, state), true);
  assert.equal(
    authorizeAction(
      { role: "partner", driverId: "d1" },
      "advance",
      { id: order.id },
      state,
    ),
    false,
  );
  assert.equal(
    authorizeAction(
      { role: "partner", driverId: "d2" },
      "advance",
      { id: order.id },
      state,
    ),
    true,
  );
  assert.equal(
    authorizeAction({ role: "partner", driverId: "d1" }, "online", { id: "d2" }, state),
    false,
  );
  assert.equal(authorizeAction({ role: "admin" }, "approve", {}, state), true);
});

test("state isolates customer records and redacts partner confirmation PINs", () => {
  const state = initialState();
  const first = command(state, "create", {
    type: "package",
    pickup: "Lekki",
    destination: "Ikoyi",
    customerId: "customer-1",
  });
  const second = command(state, "create", {
    type: "package",
    pickup: "Yaba",
    destination: "Ikeja",
    customerId: "customer-2",
  });
  first.driverId = "d1";
  second.driverId = "d2";
  const customerState = stateForUser(state, { role: "customer", id: "customer-1" }, {});
  assert.deepEqual(
    customerState.orders.map((order) => order.id),
    [first.id],
  );
  assert.equal(customerState.audit.length, 0);
  const partnerState = stateForUser(state, { role: "partner", driverId: "d1" }, {});
  assert.equal(partnerState.orders.length, 1);
  assert.equal(partnerState.orders[0].pin, undefined);
  assert.equal(partnerState.drivers.length, 1);
});

test("repeated login failures are rate limited", () => {
  const auth = createAuthentication(accounts);
  for (let attempt = 0; attempt < 10; attempt += 1) {
    assert.equal(auth.login("08010000001", "wrong", "one").status, 401);
  }
  assert.equal(auth.login("08010000001", "wrong", "one").status, 429);
});

test("failed passwords are capped per account across addresses", () => {
  const auth = createAuthentication(accounts);
  for (let attempt = 0; attempt < 10; attempt += 1)
    assert.equal(auth.login("08010000001", "wrong", "ip-" + attempt).status, 401);
  // A fresh address cannot keep guessing, even with the right password.
  assert.equal(auth.login("08010000001", "Test-password-123!", "fresh").status, 429);
  // Other accounts are unaffected.
  assert.ok(auth.login("08010000002", "Test-password-123!", "fresh").token);
});

test("the published demo password is never accepted", async () => {
  assert.throws(() => createDemoAccounts("RushBoxDemo!2026"), /published/);
  const { scryptSync, randomBytes } = await import("node:crypto");
  const salt = randomBytes(16).toString("hex");
  const legacy = [
    {
      id: "admin-1",
      phone: "08010000002",
      name: "Operations Admin",
      role: "admin",
      salt,
      passwordHash: scryptSync("RushBoxDemo!2026", salt, 64).toString("hex"),
    },
  ];
  const result = createAuthentication(legacy).login(
    "08010000002",
    "RushBoxDemo!2026",
    "one",
  );
  assert.equal(result.status, 403);
  assert.equal(result.token, undefined);
  assert.match(result.error, /reset-password/);
});
