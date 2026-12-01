import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acquireProcessLock,
  allowedOrigin,
  applyCors,
  serialJob,
} from "../src/deployment.js";
import { clientInfo } from "../src/client-address.js";
test("shared-volume lock rejects a second backend and releases on close", () => {
  const dir = mkdtempSync(join(tmpdir(), "rushbox-lock-"));
  const first = acquireProcessLock(dir);
  try {
    assert.throws(() => acquireProcessLock(dir), /Another backend/);
  } finally {
    first.close();
  }
  const second = acquireProcessLock(dir);
  second.close();
  rmSync(dir, { recursive: true, force: true });
});
test("CORS allows only explicit origins and native clients", () => {
  const env = { ADMIN_ORIGIN: "https://admin.example.com" };
  const req = {
    headers: { origin: "https://admin.example.com", host: "api.example.com" },
  };
  const headers = {};
  assert.equal(applyCors(req, { setHeader: (k, v) => (headers[k] = v) }, env), true);
  assert.equal(headers["Access-Control-Allow-Origin"], env.ADMIN_ORIGIN);
  assert.equal(headers["Access-Control-Allow-Credentials"], "true");
  assert.equal(
    allowedOrigin(
      { headers: { origin: "https://attacker.example", host: "api.example.com" } },
      env,
    ),
    false,
  );
  assert.equal(allowedOrigin({ headers: {} }, env), true);
});
test("platform proxy never treats gateway traffic as local", () => {
  const info = clientInfo(
    {
      headers: { "x-forwarded-for": "203.0.113.2", "x-forwarded-proto": "https" },
      socket: { remoteAddress: "10.0.0.2" },
    },
    { RUSHBOX_TRUST_PROXY: "platform" },
  );
  assert.equal(info.local, false);
  assert.equal(info.secure, true);
  assert.equal(info.ip, "203.0.113.2");
});
test("one recovery job cannot overlap itself", async () => {
  let count = 0,
    release;
  const job = serialJob(async () => {
    count++;
    await new Promise((r) => (release = r));
  });
  const pending = job();
  await job();
  assert.equal(count, 1);
  release();
  await pending;
});
