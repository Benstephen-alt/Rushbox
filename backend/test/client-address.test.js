import test from "node:test";
import assert from "node:assert/strict";
import { clientInfo, trustProxyMode } from "../src/client-address.js";

const request = (peer, headers = {}, encrypted = false) => ({
  socket: { remoteAddress: peer, encrypted },
  headers,
});

test("without proxy trust the socket peer is the client", () => {
  const local = clientInfo(request("127.0.0.1", { "x-forwarded-for": "6.6.6.6" }), {});
  assert.deepEqual([local.ip, local.local, local.secure], ["127.0.0.1", true, false]);
  const remote = clientInfo(request("10.0.0.9", {}, true), {});
  assert.deepEqual([remote.ip, remote.local, remote.secure], ["10.0.0.9", false, true]);
});

test("behind a trusted proxy, forwarded traffic is never local", () => {
  const env = { RUSHBOX_TRUST_PROXY: "loopback" };
  const info = clientInfo(
    request("127.0.0.1", {
      // A client-supplied first hop must not win over the proxy's own entry.
      "x-forwarded-for": "1.2.3.4, 203.0.113.7",
      "x-forwarded-proto": "https",
    }),
    env,
  );
  assert.deepEqual([info.ip, info.local, info.secure], ["203.0.113.7", false, true]);
  const plain = clientInfo(request("127.0.0.1", { "x-forwarded-proto": "http" }), env);
  assert.equal(plain.local, false);
  assert.equal(plain.secure, false);
  // Headers from a non-loopback peer are ignored.
  const direct = clientInfo(
    request("198.51.100.2", { "x-forwarded-for": "9.9.9.9" }),
    env,
  );
  assert.equal(direct.ip, "198.51.100.2");
  assert.throws(() => trustProxyMode({ RUSHBOX_TRUST_PROXY: "yes" }));
});

test("platform mode reads forwarded headers from the platform gateway", () => {
  const env = { RUSHBOX_TRUST_PROXY: "platform" };
  const info = clientInfo(
    request("10.1.2.3", {
      "x-forwarded-for": "6.6.6.6, 203.0.113.50",
      "x-forwarded-proto": "https",
    }),
    env,
  );
  assert.deepEqual([info.ip, info.local, info.secure], ["203.0.113.50", false, true]);
  // Plain HTTP through the gateway is not treated as secure or local.
  const plain = clientInfo(request("127.0.0.1", { "x-forwarded-proto": "http" }), env);
  assert.deepEqual([plain.local, plain.secure], [false, false]);
});
