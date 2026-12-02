import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { io } from "socket.io-client";
import { totp } from "../src/admin-security.js";
import { pricingFixture } from "./support/financial-fixture.js";

test(
  "independent admin API enforces MFA, CSRF, live RBAC, export security and socket tickets",
  { timeout: 25000 },
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "rushbox-admin-api-"));
    const origin = "http://127.0.0.1:3200";
    const child = spawn(
      process.execPath,
      [fileURLToPath(new URL("../src/server.js", import.meta.url))],
      {
        cwd: new URL("../", import.meta.url),
        env: {
          ...process.env,
          PORT: "0",
          ADMIN_ORIGIN: origin,
          RUSHBOX_DATA_DIRECTORY: directory,
          RUSHBOX_DEMO_PASSWORD: "Admin-test!2026",
        },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      },
    );
    const sockets = [];
    try {
      const base = await new Promise((resolve, reject) => {
        let output = "";
        const timer = setTimeout(
          () => reject(new Error("Admin test server did not start")),
          6000,
        );
        child.stdout.on("data", (chunk) => {
          output += chunk;
          const url = output.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
          if (url) {
            clearTimeout(timer);
            resolve(url);
          }
        });
        child.on("error", reject);
        child.on("exit", () => {
          clearTimeout(timer);
          reject(new Error("Admin test server exited"));
        });
      });
      async function request(path, body, session, extra = {}) {
        const response = await fetch(base + "/api/admin/" + path, {
          method: body ? "POST" : "GET",
          headers: {
            Origin: origin,
            ...(body ? { "Content-Type": "application/json" } : {}),
            ...(session ? { Cookie: session.cookie, "X-CSRF-Token": session.csrf } : {}),
            ...extra,
          },
          body: body ? JSON.stringify(body) : undefined,
        });
        return response;
      }
      const testAuthenticatorSecrets = new Map();
      async function login(phone, offset = 0) {
        const password = await request("login", { phone, password: "Admin-test!2026" });
        assert.equal(password.status, 200);
        const challenge = await password.json();
        assert.equal(password.headers.get("set-cookie"), null);
        if (challenge.secret) testAuthenticatorSecrets.set(phone, challenge.secret);
        const verified = await request("verify", {
          challenge: challenge.challenge,
          code: totp(testAuthenticatorSecrets.get(phone), Date.now() + offset),
        });
        assert.equal(verified.status, 200);
        const cookie = verified.headers.get("set-cookie");
        assert.match(cookie, /HttpOnly/);
        assert.match(cookie, /SameSite=Strict/);
        return { ...(await verified.json()), cookie: cookie.split(";")[0] };
      }
      assert.equal((await request("overview")).status, 401);
      assert.equal(
        (
          await request(
            "login",
            { phone: "08010000002", password: "Admin-test!2026" },
            null,
            { Origin: "https://untrusted.invalid" },
          )
        ).status,
        403,
      );
      const admin = await login("08010000002");
      const enrolledResponse = await fetch(base + "/api/mobile/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          phone: "08010000001",
          password: "Admin-test!2026",
          deviceId: "biometric_http_fixture_01_bio",
        }),
      });
      assert.equal(enrolledResponse.status, 200);
      const enrolled = await enrolledResponse.json();
      const biometricResponse = await fetch(base + "/api/mobile/auth/biometric-login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ refreshToken: enrolled.refreshToken }),
      });
      assert.equal(biometricResponse.status, 200);
      const biometric = await biometricResponse.json();
      const sessionSnapshot = await (await request("rbac", undefined, admin)).json();
      const mobileDevice = sessionSnapshot.mobileSessions.find(
        (row) => row.kind === "Biometric device credential",
      );
      assert.ok(mobileDevice?.active);
      assert.ok(!JSON.stringify(sessionSnapshot).includes(enrolled.refreshToken));
      assert.equal(
        (await request("rbac/mobile-session/revoke", { id: mobileDevice.id }, admin))
          .status,
        200,
      );
      const revoked = await fetch(base + "/api/mobile/auth/biometric-login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ refreshToken: biometric.biometricRefreshToken }),
      });
      assert.equal(revoked.status, 401);
      assert.equal((await request("finance-v2")).status, 401);
      const initialFinance = await (await request("finance-v2", undefined, admin)).json();
      assert.equal(initialFinance.pricing, null);
      assert.equal(initialFinance.migration.automaticOpeningBalances, false);
      assert.deepEqual(initialFinance.journals, []);
      const financialInput = {
        config: pricingFixture(),
        effectiveAt: "now",
        reason: "Configure mock finance through protected admin API",
      };
      assert.equal(
        (
          await request("finance-v2/pricing", financialInput, admin, {
            "X-CSRF-Token": "invalid",
          })
        ).status,
        403,
      );
      assert.equal(
        (
          await request(
            "finance-v2/pricing",
            { ...financialInput, reason: "short" },
            admin,
          )
        ).status,
        400,
      );
      assert.equal(
        (await request("finance-v2/pricing", financialInput, admin)).status,
        200,
      );
      const configuredFinance = await (
        await request("finance-v2", undefined, admin)
      ).json();
      assert.equal(configuredFinance.pricingHistory.length, 1);
      assert.equal(
        configuredFinance.pricing.config.subscriptions.taxi.amountKobo,
        100000,
      );
      assert.deepEqual(configuredFinance.journals, []);
      const termii = await request("termii", undefined, admin);
      assert.equal(termii.status, 200);
      const smsStatus = await termii.json();
      assert.equal(smsStatus.provider, "Termii");
      assert.equal(smsStatus.mode, "mock");
      assert.equal(smsStatus.configured, true);
      assert.equal((await request("termii")).status, 401);
      const unverifiedRestaurant = await request(
        "vendors/save",
        {
          id: "v1",
          name: "Restaurant fixture",
          category: "Local dishes",
          eta: 30,
          address: "Fixture address",
          ownerUserId: "customer-1",
        },
        admin,
      );
      assert.equal(unverifiedRestaurant.status, 400);
      assert.match((await unverifiedRestaurant.json()).error, /verify/);
      assert.equal(
        (await request("logout", {}, admin, { "X-CSRF-Token": "wrong" })).status,
        403,
      );
      assert.equal(
        (await request("staff", { userId: "customer-1", role: "FINANCE_ADMIN" }, admin))
          .status,
        200,
      );
      const finance = await login("08010000001");
      assert.equal((await request("termii", undefined, finance)).status, 403);
      const vehicleResponse = await request(
        "partners/vehicle",
        {
          registration: "FIXTURE-ADMIN-1",
          label: "Fixture company car",
          type: "CAR",
          companyId: "fixture-company",
        },
        admin,
      );
      assert.equal(vehicleResponse.status, 200);
      const vehicle = await vehicleResponse.json();
      const documentResponse = await request(
        "fleet/document",
        {
          vehicleId: vehicle.id,
          purpose: "INSURANCE",
          expiresAt: "2030-01-01",
          dataUrl:
            "data:application/pdf;base64," +
            Buffer.from("%PDF-1.4 private fixture insurance").toString("base64"),
        },
        admin,
      );
      assert.equal(documentResponse.status, 200);
      const document = await documentResponse.json();
      assert.equal(
        (await request("fleet-documents/" + document.id, undefined, finance)).status,
        403,
      );
      assert.match(
        await (await request("fleet-documents/" + document.id, undefined, admin)).text(),
        /private fixture insurance/,
      );
      assert.equal((await fetch(base + "/api/vendor-images/" + document.id)).status, 404);
      assert.equal(
        (
          await request(
            "fleet/maintenance",
            {
              id: vehicle.id,
              status: "MAINTENANCE",
              nextServiceAt: "2027-01-01",
              reason: "Fixture scheduled maintenance",
            },
            admin,
          )
        ).status,
        200,
      );
      const restaurantInput = {
        name: "Fixture restaurant",
        category: "Local Dishes",
        address: "Fixture address",
        eta: 25,
      };
      assert.equal((await request("vendors/save", restaurantInput, admin)).status, 400);
      const restaurantResponse = await request(
        "vendors/save",
        {
          ...restaurantInput,
          profileImage:
            "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6H0cAAAAASUVORK5CYII=",
        },
        admin,
      );
      assert.equal(restaurantResponse.status, 200);
      const createdRestaurant = await restaurantResponse.json();
      assert.ok(createdRestaurant.profileImageId);
      assert.equal(
        (
          await request(
            "vendors/save",
            { ...restaurantInput, id: createdRestaurant.id },
            admin,
          )
        ).status,
        200,
      );
      assert.equal(
        (
          await request(
            "vendors/save",
            { ...restaurantInput, id: createdRestaurant.id, profileImage: null },
            admin,
          )
        ).status,
        400,
      );
      const imageResponse = await request(
        "vendors/image",
        {
          vendorId: "v1",
          productId: "p1",
          dataUrl:
            "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6H0cAAAAASUVORK5CYII=",
        },
        admin,
      );
      assert.equal(imageResponse.status, 200);
      const image = await imageResponse.json();
      const publicImage = await fetch(base + "/api/vendor-images/" + image.id);
      assert.equal(publicImage.status, 200);
      assert.equal(publicImage.headers.get("content-type"), "image/png");
      assert.equal(
        (
          await request(
            "vendors/product",
            {
              vendorId: "v1",
              id: "p1",
              name: "Fixture bowl",
              price: 4500,
              available: true,
            },
            admin,
          )
        ).status,
        200,
      );
      const vendors = await (await request("vendors", undefined, admin)).json();
      assert.equal(
        vendors.rows
          .find((vendor) => vendor.id === "v1")
          .items.find((product) => product.id === "p1").imageId,
        image.id,
      );
      assert.equal((await request("map", undefined, finance)).status, 403);
      assert.equal((await request("customers", undefined, finance)).status, 403);
      assert.equal((await request("socket-ticket", undefined, finance)).status, 403);
      assert.equal(
        (await request("staff", { userId: "partner-1", role: "DISPATCH_ADMIN" }, admin))
          .status,
        200,
      );
      const dispatch = await login("08010000003");
      assert.equal((await request("finance-v2", undefined, dispatch)).status, 403);
      assert.equal(
        (await request("finance-v2/pricing", financialInput, dispatch)).status,
        403,
      );
      assert.equal((await request("ledger", undefined, dispatch)).status, 403);
      assert.equal(
        (await request("finance/request", { kind: "WALLET_ADJUSTMENT" }, dispatch))
          .status,
        403,
      );
      const adjustment = await request(
        "finance/request",
        {
          kind: "WALLET_ADJUSTMENT",
          userId: "customer-1",
          amount: 1200,
          reason: "Verified fixture adjustment",
          requestId: "admin-api-adjustment",
        },
        finance,
      );
      assert.equal(adjustment.status, 200);
      const record = await adjustment.json();
      assert.equal(
        (
          await request(
            "finance/review",
            {
              id: record.id,
              decision: "APPROVED",
              reason: "Verified single-admin fixture approval",
            },
            finance,
          )
        ).status,
        200,
      );
      assert.equal(
        (
          await request(
            "finance/review",
            {
              id: record.id,
              decision: "APPROVED",
              reason: "Verified independent fixture review",
            },
            admin,
          )
        ).status,
        409,
      );
      const wallets = await (await request("wallets", undefined, finance)).json();
      assert.equal(wallets.rows.find((row) => row.id === "customer-1").balance, 1200);
      const csv = await request("reports?resource=ledger&format=csv", undefined, finance);
      assert.equal(csv.status, 200);
      assert.match(await csv.text(), /admin-adjustment:/);
      const excel = await request(
        "reports?resource=ledger&format=xlsx",
        undefined,
        finance,
      );
      assert.equal(excel.status, 200);
      assert.equal(
        Buffer.from(await excel.arrayBuffer())
          .subarray(0, 2)
          .toString(),
        "PK",
      );
      const grant = await (await request("socket-ticket", undefined, dispatch)).json();
      const socket = io(base, {
        path: "/admin-socket.io",
        transports: ["websocket"],
        reconnection: false,
        auth: { ticket: grant.ticket },
        extraHeaders: { Origin: origin },
      });
      sockets.push(socket);
      await new Promise((resolve, reject) => {
        socket.once("connect", resolve);
        socket.once("connect_error", reject);
      });
      const reused = io(base, {
        path: "/admin-socket.io",
        transports: ["websocket"],
        reconnection: false,
        auth: { ticket: grant.ticket },
        extraHeaders: { Origin: origin },
      });
      sockets.push(reused);
      await new Promise((resolve, reject) => {
        reused.once("connect_error", resolve);
        reused.once("connect", () => reject(new Error("Reused admin ticket connected")));
      });
      assert.equal(
        (
          await request(
            "staff",
            { userId: "partner-1", role: "DISPATCH_ADMIN", active: false },
            admin,
          )
        ).status,
        200,
      );
      assert.equal((await request("map", undefined, dispatch)).status, 401);
      await new Promise((resolve) => socket.once("disconnect", resolve));
      // Exercise database-defined read-only access through real HTTP, not just sidebar flags.
      const rolesResponse = await request(
        "rbac/roles",
        {
          name: "Package observer",
          description: "Read packages without dispatch or finance",
          permissions: ["delivery.packages.view"],
        },
        admin,
      );
      assert.equal(rolesResponse.status, 200);
      const observerRole = await rolesResponse.json();
      const roleId = observerRole.id;
      assert.ok(roleId);
      assert.equal((await request("rbac", undefined, finance)).status, 403);
      assert.equal(
        (
          await request(
            "rbac/roles",
            {
              name: "Forbidden role",
              description: "Attempted escalation",
              permissions: [],
            },
            finance,
          )
        ).status,
        403,
      );
      assert.equal(
        (
          await request(
            "rbac/accounts",
            { userId: "customer-1", roleIds: [roleId], permissions: [] },
            admin,
          )
        ).status,
        200,
      );
      assert.equal(
        (await request("session", undefined, finance)).status,
        401,
        "role edit immediately revokes old cookie",
      );
      const observer = await login("08010000001", 30000);
      assert.equal((await request("packages", undefined, observer)).status, 200);
      assert.equal((await request("finance-v2", undefined, observer)).status, 403);
      assert.equal(
        (
          await request(
            "packages/action",
            { id: "unknown", action: "assign", reason: "Read only role may not assign" },
            observer,
          )
        ).status,
        403,
      );
      assert.equal((await request("rbac", undefined, observer)).status, 403);
      const protectedOwner = await request(
        "rbac/accounts",
        { userId: "admin-1", active: false },
        admin,
      );
      assert.equal(protectedOwner.status, 403);
      assert.equal(
        (
          await request(
            "packages/action",
            {
              id: "unknown",
              action: "assign",
              reason: "Attempted unauthorized assignment",
            },
            finance,
          )
        ).status,
        403,
      );
      // Restore original test fixture grant; the rest of this integration suite uses the owner session.
      assert.equal(
        (
          await request(
            "rbac/accounts",
            { userId: "customer-1", roleIds: ["FINANCE_ADMIN"], permissions: [] },
            admin,
          )
        ).status,
        200,
      );
      const invitation = await request(
        "rbac/invitations",
        {
          firstName: "Invited",
          lastName: "Operator",
          email: "operator@example.test",
          phone: "08015557788",
          roleIds: ["DELIVERY_ADMIN"],
          permissions: [],
        },
        admin,
      );
      assert.equal(invitation.status, 200);
      const invitationResult = await invitation.json();
      const invitationToken = new URLSearchParams(
        new URL(invitationResult.activationUrl).hash.slice(1),
      ).get("invitation");
      assert.equal(
        (await request("activation/start", { invitationToken: "invalid" })).status,
        400,
      );
      const snapshot = await (await request("rbac", undefined, admin)).json();
      assert.ok(!JSON.stringify(snapshot).includes(invitationToken));
      assert.ok(snapshot.invitations.some((row) => row.phone === "+2348015557788"));
    } finally {
      for (const socket of sockets) socket.disconnect();
      child.kill();
      if (child.exitCode === null)
        await new Promise((resolve) => child.once("exit", resolve));
      await rm(directory, {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 100,
      });
    }
  },
);
