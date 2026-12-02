import test from "node:test";
import assert from "node:assert/strict";
import { RideStore } from "../src/ride-store.js";
import { MobileSessions } from "../src/mobile-sessions.js";
import {
  createAuthentication,
  createDemoAccounts,
  tokenFromRequest,
} from "../src/auth.js";

const password = "Mobile-test-password!2026";
const device = "test_installation_0001";

function fixture() {
  const store = new RideStore(":memory:");
  let timestamp = 1000;
  let suspended = false;
  let approved = false;
  const accounts = createDemoAccounts(password);
  const now = () => timestamp;
  const resolve = (user, mode = "customer") =>
    suspended
      ? null
      : {
          ...user,
          role: mode === "partner" && approved ? "partner" : "customer",
        };
  const sessions = new MobileSessions(store.database, now);
  const makeAuth = () =>
    createAuthentication(accounts, now, async () => {}, resolve, sessions);
  const auth = makeAuth();
  const login = (installation = device) =>
    auth.mobileExchange(
      auth.login("08010000001", password, installation).token,
      installation,
    );
  return {
    store,
    sessions,
    auth,
    login,
    makeAuth,
    advance: (duration) => (timestamp += duration),
    suspend: () => (suspended = true),
    approve: () => (approved = true),
  };
}

test("mobile credentials survive auth reconstruction, are hashed and rotate with replay revocation", (t) => {
  const f = fixture();
  t.after(() => f.store.close());
  const first = f.login();
  assert.equal(f.makeAuth().userForToken(first.accessToken).id, "customer-1");
  const rows = JSON.stringify(
    f.store.database.prepare("SELECT * FROM mobile_credentials").all(),
  );
  assert.ok(!rows.includes(first.accessToken));
  assert.ok(!rows.includes(first.refreshToken));
  const next = f.auth.mobileRefresh(first.refreshToken);
  assert.equal(f.auth.userForToken(first.accessToken), null);
  assert.equal(f.auth.userForToken(next.accessToken).id, "customer-1");
  assert.throws(() => f.auth.mobileRefresh(first.refreshToken), { status: 401 });
  assert.equal(f.auth.userForToken(next.accessToken), null);
  assert.throws(() => f.auth.mobileRefresh(next.refreshToken), { status: 401 });
});

test("mobile role switching is approval gated, durable and immediately observes suspension", (t) => {
  const f = fixture();
  t.after(() => f.store.close());
  const first = f.login();
  assert.throws(() => f.auth.switchMode(first.accessToken, "partner"), /approved role/);
  assert.throws(() => f.auth.switchMode(first.accessToken, "admin"), /approved role/);
  f.approve();
  assert.equal(f.auth.switchMode(first.accessToken, "partner", true).role, "partner");
  assert.equal(f.auth.userForToken(first.accessToken).role, "customer");
  f.auth.switchMode(first.accessToken, "partner");
  assert.equal(f.makeAuth().userForToken(first.accessToken).role, "partner");
  f.suspend();
  assert.equal(f.auth.userForToken(first.accessToken), null);
  assert.throws(() => f.auth.mobileRefresh(first.refreshToken), { status: 401 });
});

test("expiry, device isolation, superseding login and refresh-based logout", (t) => {
  const f = fixture();
  t.after(() => f.store.close());
  const first = f.login();
  const other = f.login("test_installation_0002");
  const replacement = f.login();
  assert.equal(f.auth.userForToken(first.accessToken), null);
  f.advance(10 * 60 * 1000);
  assert.equal(f.auth.userForToken(replacement.accessToken), null);
  const refreshed = f.auth.mobileRefresh(replacement.refreshToken);
  assert.ok(f.auth.userForToken(refreshed.accessToken));
  f.auth.logout(refreshed.refreshToken);
  assert.equal(f.auth.userForToken(refreshed.accessToken), null);
  assert.doesNotThrow(() => f.auth.mobileRefresh(other.refreshToken));
  f.advance(31 * 24 * 60 * 60 * 1000);
  assert.throws(() => f.auth.mobileRefresh(other.refreshToken), { status: 401 });
});

test("native bearer extraction never falls back to a cookie for malformed authorization", () => {
  const token = "rbm_a_" + "a".repeat(64);
  assert.equal(
    tokenFromRequest({ headers: { authorization: "Bearer " + token } }),
    token,
  );
  assert.equal(
    tokenFromRequest({
      headers: { authorization: "Bearer invalid", cookie: "rushbox_session=web" },
    }),
    undefined,
  );
  assert.equal(tokenFromRequest({ headers: { cookie: "rushbox_session=web" } }), "web");
});

test("biometric family rotates separately from active access and has an absolute expiry", (t) => {
  const f = fixture();
  t.after(() => f.store.close());
  const normal = f.login();
  const protectedCredential = f.login(device + "_bio");
  assert.ok(f.auth.userForToken(normal.accessToken));
  f.advance(1000);
  const first = f.auth.mobileBiometricLogin(protectedCredential.refreshToken);
  assert.equal(first.refreshExpiresAt, protectedCredential.refreshExpiresAt);
  assert.equal(first.user.id, "customer-1");
  assert.equal(f.auth.userForToken(normal.accessToken), null);
  const active = f.auth.mobileRefresh(first.refreshToken);
  assert.ok(f.auth.userForToken(active.accessToken));
  assert.doesNotThrow(() => f.auth.mobileBiometricLogin(first.biometricRefreshToken));
  assert.throws(() => f.auth.mobileBiometricLogin(active.refreshToken), { status: 401 });
  f.advance(31 * 24 * 60 * 60 * 1000);
  assert.throws(() => f.auth.mobileBiometricLogin(first.biometricRefreshToken), {
    status: 401,
  });
});

test("biometric replay, suspension and account security revocation cannot restore a dashboard", (t) => {
  for (const reason of ["replay", "suspension", "recovery"]) {
    const f = fixture();
    t.after(() => f.store.close());
    const enrolled = f.login(device + "_bio");
    const next = f.auth.mobileBiometricLogin(enrolled.refreshToken);
    if (reason === "replay")
      assert.throws(() => f.auth.mobileBiometricLogin(enrolled.refreshToken), {
        status: 401,
      });
    if (reason === "suspension") f.suspend();
    if (reason === "recovery") f.auth.revokeUser("customer-1");
    assert.throws(() => f.auth.mobileBiometricLogin(next.biometricRefreshToken), {
      status: 401,
    });
  }
});

test("biometric disable and full installation logout are scoped to the current device", (t) => {
  const f = fixture();
  t.after(() => f.store.close());
  const normal = f.login();
  const enrolled = f.login(device + "_bio");
  const other = f.login("other_installation_0001_bio");
  f.auth.mobileRevokeBiometric(normal.accessToken);
  assert.throws(() => f.auth.mobileBiometricLogin(enrolled.refreshToken), {
    status: 401,
  });
  assert.ok(f.auth.userForToken(normal.accessToken));
  const reenrolled = f.login(device + "_bio");
  f.auth.mobileRevokeInstallation(normal.refreshToken);
  assert.equal(f.auth.userForToken(normal.accessToken), null);
  assert.throws(() => f.auth.mobileBiometricLogin(reenrolled.refreshToken), {
    status: 401,
  });
  assert.doesNotThrow(() => f.auth.mobileBiometricLogin(other.refreshToken));
});
