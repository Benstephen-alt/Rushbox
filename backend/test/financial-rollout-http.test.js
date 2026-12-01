import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initialState } from "../src/domain.js";
import { totp } from "../src/admin-security.js";
import { pricingFixture } from "./support/financial-fixture.js";

test(
  "finance HTTP cutover, partner banks and subscription checkout enforce real sessions and ownership",
  { timeout: 25000 },
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "rushbox-finance-http-"));
    const state = initialState();
    state.orders = [];
    state.ledger = [];
    await writeFile(join(directory, "state.json"), JSON.stringify(state));
    const password = "Finance-HTTP-fixture!2026";
    const child = spawn(
      process.execPath,
      [fileURLToPath(new URL("../src/server.js", import.meta.url))],
      {
        cwd: new URL("../", import.meta.url),
        env: {
          ...process.env,
          PORT: "0",
          NODE_ENV: "test",
          PAYMENTS_MODE: "mock",
          RUSHBOX_DATA_DIRECTORY: directory,
          RUSHBOX_DEMO_PASSWORD: password,
        },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      },
    );
    try {
      const base = await new Promise((resolve, reject) => {
        let output = "";
        const timer = setTimeout(
          () => reject(new Error("Finance HTTP test server did not start")),
          7000,
        );
        child.stdout.on("data", (chunk) => {
          output += chunk;
          const address = output.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
          if (address) {
            clearTimeout(timer);
            resolve(address);
          }
        });
        child.on("error", reject);
        child.on("exit", () => {
          clearTimeout(timer);
          reject(new Error("Finance HTTP test server stopped"));
        });
      });
      async function request(path, body, session) {
        return fetch(base + path, {
          method: body ? "POST" : "GET",
          headers: {
            ...(path.startsWith("/api/admin/")
              ? { Origin: "http://127.0.0.1:3200" }
              : {}),
            ...(body ? { "Content-Type": "application/json" } : {}),
            ...(session
              ? { Cookie: session.cookie, "X-CSRF-Token": session.csrf || "" }
              : {}),
          },
          body: body ? JSON.stringify(body) : undefined,
        });
      }
      async function admin(phone) {
        const response = await request("/api/admin/login", { phone, password });
        assert.equal(response.status, 200);
        const challenge = await response.json();
        const verified = await request("/api/admin/verify", {
          challenge: challenge.challenge,
          code: totp(challenge.secret),
        });
        assert.equal(verified.status, 200);
        return {
          ...(await verified.json()),
          cookie: verified.headers.get("set-cookie").split(";")[0],
        };
      }
      const first = await admin("08010000002");
      assert.equal(
        (
          await request(
            "/api/admin/staff",
            { userId: "customer-1", role: "FINANCE_ADMIN" },
            first,
          )
        ).status,
        200,
      );
      const second = await admin("08010000001");
      const configured = await request(
        "/api/admin/finance-v2/pricing",
        {
          config: pricingFixture(),
          effectiveAt: "now",
          reason: "Configure isolated HTTP finance acceptance test",
        },
        first,
      );
      assert.equal(configured.status, 200);
      const proposalResponse = await request(
        "/api/admin/finance-v2/activation-propose",
        {
          reason: "Reviewed the empty fixture opening balances",
          evidenceReference: "fixture-reviewed-opening-statement",
        },
        first,
      );
      assert.equal(proposalResponse.status, 200);
      const proposal = await proposalResponse.json();
      const approval = {
        id: proposal.id,
        reason: "Independently reconciled fixture opening balances",
      };
      assert.equal(
        (await request("/api/admin/finance-v2/activation-approve", approval, first))
          .status,
        200,
      );
      assert.equal(
        (await request("/api/admin/finance-v2/activation-approve", approval, second))
          .status,
        409,
      );
      assert.equal((await request("/api/finance/summary", {})).status, 401);
      async function login(phone) {
        const result = await request("/api/auth/login", { phone, password });
        assert.equal(result.status, 200);
        return { cookie: result.headers.get("set-cookie").split(";")[0] };
      }
      const customer = await login("08010000001");
      assert.equal((await request("/api/finance/summary", {}, customer)).status, 403);
      const partner = await login("08010000003");
      assert.equal(
        (await request("/api/auth/mode", { mode: "partner" }, partner)).status,
        200,
      );
      const summaryResponse = await request("/api/finance/summary", {}, partner);
      assert.equal(summaryResponse.status, 200);
      const summary = await summaryResponse.json();
      const invoice = summary.subscriptions.find((row) => row.group === "taxi");
      assert.ok(invoice.id);
      assert.equal(
        (
          await request(
            "/api/finance/bank-save",
            { bankCode: "MOCK", accountNumber: "0123456789", password: "wrong-password" },
            partner,
          )
        ).status,
        403,
      );
      const bankResponse = await request(
        "/api/finance/bank-save",
        {
          bankCode: "MOCK",
          accountNumber: "0123456789",
          password,
          ownershipConfirmed: true,
        },
        partner,
      );
      assert.equal(bankResponse.status, 200);
      const bank = await bankResponse.json();
      assert.equal(bank.status, "VERIFIED");
      assert.equal(JSON.stringify(bank).includes("0123456789"), false);
      assert.equal(
        (
          await request(
            "/api/finance/withdraw",
            {
              kind: "RESTAURANT_AVAILABLE",
              bankId: bank.id,
              amountKobo: 10000,
              requestId: "http-unauthorized-withdraw-0001",
              password,
            },
            partner,
          )
        ).status,
        403,
      );
      const preview = await request(
        "/api/payments/preview",
        { service: "subscription", payload: { subscriptionId: invoice.id } },
        partner,
      );
      assert.equal(preview.status, 200);
      assert.equal((await preview.json()).amount, invoice.amountKobo / 100);
      const initiated = await request(
        "/api/payments/initiate",
        {
          purpose: "subscription",
          service: "subscription",
          requestId: "http-subscription-payment-0001",
          payload: { subscriptionId: invoice.id },
        },
        partner,
      );
      assert.equal(initiated.status, 200);
      const payment = await initiated.json();
      assert.equal(
        (
          await request(
            `/api/payments/${payment.id}/simulate`,
            { outcome: "successful", method: "card" },
            partner,
          )
        ).status,
        200,
      );
      const paid = await (await request("/api/finance/summary", {}, partner)).json();
      assert.equal(
        paid.subscriptions.find((row) => row.id === invoice.id).paymentStatus,
        "PAID",
      );
      assert.equal(
        (await request(`/api/payments/${payment.id}`, undefined, customer)).status,
        404,
      );
      assert.equal(
        (await request(`/api/payments/${payment.id}/refund`, {}, partner)).status,
        409,
      );

      const adjustment = {
        ownerId: "customer-1",
        amountKobo: 1500,
        direction: "CREDIT",
        requestId: "rbac-wallet-adjustment-fixture",
        evidenceReference: "verified-correction-document",
        reason: "Documented correction in isolated fixture",
      };
      const adjusted = await request(
        "/api/admin/finance-v2/wallet-adjustment",
        adjustment,
        first,
      );
      assert.equal(adjusted.status, 200, await adjusted.clone().text());
      assert.ok((await adjusted.json()).id);
      assert.equal(
        (await request("/api/admin/finance-v2/wallet-adjustment", adjustment, first))
          .status,
        200,
      );
      assert.equal(
        (
          await request(
            "/api/admin/finance-v2/wallet-adjustment",
            { ...adjustment, amountKobo: 1501 },
            first,
          )
        ).status,
        409,
      );
      const financial = await (
        await request("/api/admin/finance-v2", undefined, first)
      ).json();
      const matching = financial.journals.filter(
        (row) => row.reference === "admin-wallet-adjustment:" + adjustment.requestId,
      );
      assert.equal(matching.length, 1);
      assert.equal(
        matching[0].lines.reduce((sum, row) => sum + row.credit_kobo - row.debit_kobo, 0),
        0,
      );
      const excessive = await request(
        "/api/admin/finance-v2/wallet-adjustment",
        {
          ...adjustment,
          direction: "DEBIT",
          amountKobo: 100000000,
          requestId: "rbac-wallet-debit-too-large",
        },
        first,
      );
      assert.equal(excessive.status, 409);

      const policy = (await (await request("/api/admin/rbac", undefined, first)).json())
        .approvalPolicy;
      assert.equal(
        (
          await request(
            "/api/admin/rbac/approval-policy",
            {
              ...policy,
              enabled: true,
              thresholdsKobo: {
                withdrawals: 0,
                settlements: 0,
                refunds: 0,
                walletAdjustments: 0,
                highValuePayouts: 0,
              },
              reason: "Require independent fixture adjustment review",
            },
            first,
          )
        ).status,
        200,
      );
      const dualBody = {
        ...adjustment,
        amountKobo: 500,
        requestId: "dual-wallet-adjustment-fixture",
      };
      const pendingResponse = await request(
        "/api/admin/finance-v2/wallet-adjustment",
        dualBody,
        first,
      );
      assert.equal(pendingResponse.status, 202);
      const pendingApproval = await pendingResponse.json();
      assert.equal(
        (
          await request(
            "/api/admin/rbac/financial-approvals/review",
            {
              id: pendingApproval.id,
              decision: "APPROVED",
              reason: "Maker cannot approve this request",
            },
            first,
          )
        ).status,
        403,
      );
      assert.equal(
        (
          await request(
            "/api/admin/rbac/financial-approvals/review",
            {
              id: pendingApproval.id,
              decision: "APPROVED",
              reason: "Checked adjustment evidence independently",
            },
            second,
          )
        ).status,
        200,
      );
      assert.equal(
        (
          await request(
            "/api/admin/finance-v2/wallet-adjustment",
            { ...dualBody, approvalId: pendingApproval.id },
            first,
          )
        ).status,
        200,
      );
      assert.equal(
        (
          await request(
            "/api/admin/finance-v2/wallet-adjustment",
            { ...dualBody, approvalId: pendingApproval.id },
            first,
          )
        ).status,
        409,
      );
    } finally {
      child.kill();
      await new Promise((resolve) => {
        if (child.exitCode !== null) resolve();
        else child.once("exit", resolve);
      });
      await rm(directory, { recursive: true, force: true });
    }
  },
);
