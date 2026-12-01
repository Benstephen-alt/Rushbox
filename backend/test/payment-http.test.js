import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import net from "node:net";

test("mobile HTTP funding, verified food/errand checkout, pending recovery and return routes preserve authorization", async (t) => {
  const listener = net.createServer();
  await new Promise((resolve) => listener.listen(0, "127.0.0.1", resolve));
  const port = listener.address().port;
  await new Promise((resolve) => listener.close(resolve));
  const directory = await mkdtemp(join(tmpdir(), "rushbox-payment-http-"));
  const server = spawn(
    process.execPath,
    [fileURLToPath(new URL("../src/server.js", import.meta.url))],
    {
      env: {
        ...process.env,
        PAYMENTS_MODE: "mock",
        PAYMENTS_PUBLIC_ORIGIN: `http://127.0.0.1:${port}`,
        PORT: String(port),
        RUSHBOX_DATA_DIRECTORY: directory,
        RUSHBOX_DEMO_PASSWORD: "PaymentTest!2026",
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    },
  );
  t.after(() => server.kill());
  let log = "";
  server.stderr.on("data", (chunk) => {
    log += chunk;
  });
  server.stdout.resume();
  const origin = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let n = 0; n < 70; n++) {
    try {
      const result = await fetch(origin + "/api/auth/me");
      if (result.ok) {
        ready = true;
        break;
      }
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.ok(ready, log);
  let token;
  async function api(path, body, authorized = true) {
    const result = await fetch(origin + path, {
      method: body ? "POST" : "GET",
      headers: {
        "Content-Type": "application/json",
        ...(authorized && token ? { Authorization: `Bearer ${token}` } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: result.status, body: await result.json() };
  }
  const login = await api("/api/mobile/auth/login", {
    phone: "08010000001",
    password: "PaymentTest!2026",
    deviceId: "payment_http_device_001",
  });
  assert.equal(login.status, 200);
  token = login.body.accessToken;
  assert.equal((await api("/api/payments/wallet", null, false)).status, 401);
  const fund = await api("/api/payments/initiate", {
    purpose: "funding",
    requestId: "http-funding-request-01",
    amount: 50000,
  });
  assert.equal(fund.status, 200, JSON.stringify(fund.body));
  assert.equal((await api("/api/payments/wallet")).body.balance, 0);
  await api(`/api/payments/${fund.body.id}/simulate`, {
    outcome: "successful",
    method: "opay",
  });
  assert.equal((await api("/api/payments/wallet")).body.balance, 50000);
  const items = [{ productId: "p1", quantity: 1 }];
  const quote = await api("/api/quote", { items });
  const payload = {
    type: "food",
    requestId: "http-food-booking-01",
    requiresPayment: true,
    destination: "QA address",
    items,
    expectedTotal: quote.body.total,
    destinationCoordinates: { latitude: 6.44, longitude: 3.47 },
  };
  assert.equal((await api("/api/create", payload)).status, 402);
  const checkout = await api("/api/payments/checkouts", { service: "food", payload });
  assert.equal(checkout.status, 200, JSON.stringify(checkout.body));
  assert.equal(checkout.body.status, "AWAITING_COMPLETION");
  const completed = await api(
    "/api/payments/checkouts/" + checkout.body.id + "/complete",
    {},
  );
  assert.equal(completed.status, 200, JSON.stringify(completed.body));
  assert.equal(completed.body.status, "COMPLETED");
  const order = completed.body.booking;
  const again = await api(
    "/api/payments/checkouts/" + checkout.body.id + "/complete",
    {},
  );
  assert.equal(again.body.booking.id, order.id);
  assert.equal(order.paymentStatus, "PAID");
  assert.equal(
    (await api("/api/payments/wallet")).body.balance,
    50000 - quote.body.total,
  );
  const errandPayload = {
    type: "errand",
    requestId: "http-errand-booking-01",
    requiresPayment: true,
    pickup: "QA pickup",
    destination: "QA destination",
    description: "Collect groceries",
    instructions: "QA only",
    budget: 5000,
  };
  const errandQuote = await api("/api/service-quote", errandPayload);
  assert.equal(errandQuote.status, 200, JSON.stringify(errandQuote.body));
  errandPayload.expectedTotal = errandQuote.body.total;
  const blocked = await api("/api/payments/initiate", {
    purpose: "checkout",
    requestId: errandPayload.requestId,
    service: "errand",
    choice: "direct",
    payload: errandPayload,
  });
  assert.equal(blocked.status, 409);
  const errandSession = await api("/api/payments/checkouts", {
    service: "errand",
    payload: errandPayload,
  });
  assert.equal(errandSession.status, 200, JSON.stringify(errandSession.body));
  const errand = await api(
    "/api/payments/checkouts/" + errandSession.body.id + "/complete",
    {},
  );
  assert.equal(errand.status, 200, JSON.stringify(errand.body));
  assert.equal(errand.body.booking.paymentMethod, "prepaid_wallet");
  const response = await fetch(
    origin + "/api/payments/return?status=successful&tx_ref=forged",
  );
  assert.equal(response.status, 200);
  assert.match(await response.text(), /rushbox:\/\/payments\/return/);
  assert.equal(
    (await api("/api/payments/webhook", { event: "charge.completed" }, false)).status,
    401,
  );
  assert.equal((await api("/api/admin/payments", null, false)).status, 401);
});
