import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHmac } from "node:crypto";

test("dedicated whsec HTTP authentication precedes JSON parsing, checks raw bytes and rejects fallback/replay", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "rushbox-signing-audit-"));
  const key = "sk_test_signing_fixture";
  const signing = "whsec_signing_fixture";
  const child = spawn(
    process.execPath,
    [fileURLToPath(new URL("../src/server.js", import.meta.url))],
    {
      env: {
        ...process.env,
        PORT: "0",
        NODE_ENV: "test",
        RUSHBOX_DATA_DIRECTORY: directory,
        RUSHBOX_DEMO_PASSWORD: "SigningFixture!2026",
        PAYMENT_PROVIDER: "paystack",
        PAYMENTS_MODE: "test",
        PAYMENTS_PUBLIC_ORIGIN: "https://fixture.invalid",
        PAYSTACK_SECRET_KEY: key,
        PAYSTACK_WEBHOOK_SECRET: signing,
        PAYSTACK_PAYMENT_METHODS: "card,bank,banktransfer,ussd",
        PAYSTACK_LIVE_ENABLED: "false",
        PAYSTACK_WALLET_FUNDING_APPROVED: "false",
        PAYSTACK_TRANSFERS_ENABLED: "false",
        PAYSTACK_LIVE_TRANSFERS_ENABLED: "false",
        TERMII_MODE: "mock",
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    },
  );
  t.after(() => child.kill());
  const origin = await new Promise((resolve, reject) => {
    let output = "";
    const timer = setTimeout(
      () => reject(Error("Isolated backend startup timed out")),
      15000,
    );
    child.stdout.on("data", (chunk) => {
      output += chunk;
      const match = output.match(/http:\/\/127\.0\.0\.1:\d+/);
      if (match) {
        clearTimeout(timer);
        resolve(match[0]);
      }
    });
    child.on("error", reject);
  });
  const body = '{ "event": "ping", "data": { "note": "₦1.50" } }';
  const now = Math.floor(Date.now() / 1000);
  const header = (raw, timestamp = now) =>
    "t=" +
    timestamp +
    ",v1=whk_old:" +
    "0".repeat(128) +
    ",v1=whk_current:" +
    createHmac("sha512", signing)
      .update(timestamp + ".")
      .update(Buffer.from(raw))
      .digest("hex");
  const post = (raw, signature, extra = {}) =>
    fetch(origin + "/api/payments/webhook", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Paystack-Signature": signature,
        ...extra,
      },
      body: raw,
    });
  assert.equal((await post(body, header(body))).status, 200);
  assert.equal((await post(body, header(body))).status, 200);
  assert.equal((await post(JSON.stringify(JSON.parse(body)), header(body))).status, 401);
  assert.equal((await post(body, header(body, now - 301))).status, 401);
  assert.equal((await post(body, header(body, now + 301))).status, 401);
  assert.equal((await post("{", "invalid")).status, 401);
  assert.equal((await post("{", header("{"))).status, 400);
  const oldSignature = createHmac("sha512", key).update(body).digest("hex");
  assert.equal(
    (await post(body, "invalid", { "x-paystack-signature": oldSignature })).status,
    401,
  );
});
