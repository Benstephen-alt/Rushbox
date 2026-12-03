import { fileURLToPath } from "node:url";
import test from "node:test";
import { mockOtp } from "./mock-otp-fixture.js";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import { io } from "socket.io-client";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { totp } from "../src/admin-security.js";
import { seedServiceFinance } from "./support/seed-service-finance.mjs";

test(
  "authenticated WebSockets discover drivers, deliver offers, track GPS and scope chat",
  { timeout: 25000 },
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "rushbox-ride-"));
    seedServiceFinance(directory);
    const routes = http.createServer((request, response) => {
      response.setHeader("Content-Type", "application/json");
      response.end(
        JSON.stringify({
          code: "Ok",
          routes: [
            {
              distance: 4200,
              duration: 600,
              geometry: {
                type: "LineString",
                coordinates: [
                  [3.4723, 6.4474],
                  [3.48, 6.46],
                ],
              },
            },
          ],
        }),
      );
    });
    await new Promise((resolve) => routes.listen(0, "127.0.0.1", resolve));
    const sockets = [];
    const child = spawn(
      process.execPath,
      [fileURLToPath(new URL("../src/server.js", import.meta.url))],
      {
        cwd: new URL("../", import.meta.url),
        env: {
          ...process.env,
          PORT: "0",
          ROUTING_URL: `http://127.0.0.1:${routes.address().port}`,
          RUSHBOX_DATA_DIRECTORY: directory,
          RUSHBOX_DEMO_PASSWORD: "Ride-test-password!2026",
          ADMIN_ORIGIN: "http://127.0.0.1:3200",
        },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      },
    );
    const streamController = new AbortController();
    try {
      const base = await new Promise((resolveReady, reject) => {
        let output = "";
        const timer = setTimeout(
          () => reject(new Error("Test server did not start")),
          5000,
        );
        child.stdout.on("data", (chunk) => {
          output += chunk;
          const url = output.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
          if (url) {
            clearTimeout(timer);
            resolveReady(url);
          }
        });
        child.once("error", reject);
        child.once("exit", () => {
          clearTimeout(timer);
          reject(new Error("Test server exited"));
        });
      });

      let portalCookie;
      let portalCsrf;
      async function request(path, payload, cookie) {
        const response = await fetch(base + path, {
          method: payload ? "POST" : "GET",
          headers: {
            ...(payload ? { "Content-Type": "application/json" } : {}),
            ...(cookie ? { Cookie: cookie } : {}),
            ...(path.startsWith("/api/admin/")
              ? { Origin: "http://127.0.0.1:3200" }
              : {}),
            ...(cookie && cookie === portalCookie && payload
              ? { "X-CSRF-Token": portalCsrf }
              : {}),
          },
          ...(payload ? { body: JSON.stringify(payload) } : {}),
        });
        const data = await response.json();
        assert(response.ok, `${path}: ${JSON.stringify(data)}`);
        return { response, data };
      }
      async function login(phone) {
        const result = await request("/api/auth/login", {
          phone,
          password: "Ride-test-password!2026",
        });
        return result.response.headers.get("set-cookie").split(";")[0];
      }
      const customerCookie = await login("08010000001");
      const driverCookie = await login("08010000003");
      await request(
        "/api/driver-location",
        { id: "d1", latitude: 6.448, longitude: 3.474, accuracy: 12 },
        driverCookie,
      );
      const customerSocket = io(base, {
        transports: ["websocket"],
        extraHeaders: { Cookie: customerCookie },
      });
      const driverSocket = io(base, {
        transports: ["websocket"],
        extraHeaders: { Cookie: driverCookie },
      });
      sockets.push(customerSocket, driverSocket);
      const connected = (socket) =>
        new Promise((resolve, reject) => {
          socket.once("connect", resolve);
          socket.once("connect_error", reject);
        });
      await Promise.all([connected(customerSocket), connected(driverSocket)]);
      const unauthorized = io(base, { transports: ["websocket"], reconnection: false });
      sockets.push(unauthorized);
      await new Promise((resolve, reject) => {
        unauthorized.once("connect_error", resolve);
        unauthorized.once("connect", () =>
          reject(new Error("Unauthenticated socket connected")),
        );
      });
      const discovery = new Promise((resolve) =>
        customerSocket.once("ride:nearby", resolve),
      );
      customerSocket.emit("ride:discover", {
        pickup: { latitude: 6.4474, longitude: 3.4723 },
        category: "economy",
      });
      const nearby = await discovery;
      assert.equal(nearby.length, 1);
      assert.notEqual(nearby[0].id, "d1");
      assert.equal(nearby[0].name, undefined);
      assert.equal(nearby[0].latitude, 6.448);
      const quote = (
        await request(
          "/api/rides/quote",
          {
            pickup: { latitude: 6.4474, longitude: 3.4723, label: "Pickup" },
            destination: { latitude: 6.46, longitude: 3.48, label: "Destination" },
          },
          customerCookie,
        )
      ).data;
      const offered = new Promise((resolve) =>
        driverSocket.on("ride:snapshot", (data) => {
          if (data.rides.some((ride) => ride.status === "SEARCHING_DRIVER"))
            resolve(data);
        }),
      );
      const funded = await request(
        "/api/payments/initiate",
        { purpose: "funding", requestId: "socket-wallet-funding-0001", amount: 50000 },
        customerCookie,
      );
      await request(
        "/api/payments/" + funded.data.id + "/simulate",
        { outcome: "successful", method: "card" },
        customerCookie,
      );
      await assert.rejects(
        request(
          "/api/payments/checkouts",
          {
            service: "taxi",
            payload: {
              quoteId: quote.id,
              category: "economy",
              requestId: "socket-ride-checkout-0001",
            },
          },
          customerCookie,
        ),
        /arrival/,
      );
      const result = await request(
        "/api/rides/create",
        {
          quoteId: quote.id,
          category: "economy",
          paymentMethod: "wallet",
          requestId: "socket-ride-checkout-0001",
          requiresPayment: true,
        },
        customerCookie,
      );
      assert.equal(result.data.paymentStatus, "NOT_DUE");
      assert.equal(result.data.status, "SEARCHING_DRIVER");
      assert.equal(result.data.driverId, null);
      assert.equal(
        (
          await fetch(base + "/api/rides/share", {
            method: "POST",
            headers: { Cookie: customerCookie, "Content-Type": "application/json" },
            body: JSON.stringify({ rideId: result.data.id }),
          })
        ).status,
        400,
      );
      assert.equal((await offered).rides[0].pin, undefined);
      const adminCookie = await login("08010000002");
      const adminState = (await request("/api/state", undefined, adminCookie)).data;
      assert.deepEqual(adminState.recommendations, {});
      assert.equal(adminState.orders.length, 0);
      const legacyAdminDispatch = await fetch(base + "/api/pricing", {
        method: "POST",
        headers: { Cookie: adminCookie, "Content-Type": "application/json" },
        body: JSON.stringify({ base: 1 }),
      });
      assert.equal(legacyAdminDispatch.status, 403);
      const challenge = (
        await request("/api/admin/login", {
          phone: "08010000002",
          password: "Ride-test-password!2026",
        })
      ).data;
      const verifiedAdmin = await request("/api/admin/verify", {
        challenge: challenge.challenge,
        code: totp(challenge.secret),
      });
      portalCookie = verifiedAdmin.response.headers.get("set-cookie").split(";")[0];
      portalCsrf = verifiedAdmin.data.csrf;
      const missingCsrf = await fetch(base + "/api/admin/logout", {
        method: "POST",
        headers: {
          Cookie: portalCookie,
          Origin: "http://127.0.0.1:3200",
          "Content-Type": "application/json",
        },
        body: "{}",
      });
      assert.equal(missingCsrf.status, 403);
      await request(
        "/api/rides/action",
        { id: result.data.id, action: "accept" },
        driverCookie,
      );
      const accepted = (await request("/api/rides", undefined, customerCookie)).data;
      assert.equal(accepted.rides[0].driver.id, "d1");
      const shared = await request(
        "/api/rides/share",
        { rideId: result.data.id },
        customerCookie,
      );
      assert.equal(shared.response.status, 200);
      const trackingPage = await fetch(base + shared.data.path);
      assert.equal(trackingPage.status, 200);
      assert.match(
        trackingPage.headers.get("content-security-policy"),
        /frame-ancestors 'none'/,
      );
      const sharedData = await (
        await fetch(base + shared.data.path + "?format=json")
      ).json();
      assert.equal(sharedData.status, "DRIVER_ASSIGNED");
      assert.equal(sharedData.pin, undefined);
      assert.equal(sharedData.driverId, undefined);
      assert.equal(
        (
          await fetch(base + "/api/rides/share", {
            method: "POST",
            headers: { Cookie: driverCookie, "Content-Type": "application/json" },
            body: JSON.stringify({ rideId: result.data.id }),
          })
        ).status,
        400,
      );

      const unavailableCall = await fetch(base + "/api/rides/call-token", {
        method: "POST",
        headers: { Cookie: customerCookie, "Content-Type": "application/json" },
        body: JSON.stringify({ rideId: result.data.id }),
      });
      assert.equal(unavailableCall.status, 400);
      assert.match((await unavailableCall.json()).error, /not configured/);
      const message = await new Promise((resolve) =>
        customerSocket.emit(
          "ride:message",
          { rideId: result.data.id, body: "At the gate", requestId: "message-one" },
          resolve,
        ),
      );
      assert.equal(message.message.body, "At the gate");
      assert.equal(
        (await request("/api/rides", undefined, driverCookie)).data.messages[0].body,
        "At the gate",
      );
      await new Promise((resolve) => setTimeout(resolve, 2100));
      const movement = new Promise((resolve) =>
        customerSocket.on("ride:snapshot", (data) => {
          if (data.rides[0]?.driver?.location?.latitude === 6.449) resolve(data);
        }),
      );
      await request(
        "/api/driver-location",
        { id: "d1", latitude: 6.449, longitude: 3.475, accuracy: 10 },
        driverCookie,
      );
      assert.equal((await movement).rides[0].driver.location.latitude, 6.449);
      await request(
        "/api/rides/action",
        { id: result.data.id, action: "cancel" },
        customerCookie,
      );
      assert.equal(
        (await request("/api/rides", undefined, customerCookie)).data.rides[0].driver,
        undefined,
      );
      assert.equal((await fetch(base + shared.data.path + "?format=json")).status, 410);
      const packageNearby = new Promise((resolve) =>
        customerSocket.once("package:nearby", resolve),
      );
      customerSocket.emit("package:discover", {
        pickup: { latitude: 6.449, longitude: 3.475 },
        size: "small",
        weightKg: 1,
      });
      assert.equal((await packageNearby)[0].vehicleKind, "motorcycle");
      const packageQuote = (
        await request(
          "/api/packages/quote",
          {
            pickup: {
              latitude: 6.449,
              longitude: 3.475,
              label: "Fixture package pickup",
            },
            destination: {
              latitude: 6.4493,
              longitude: 3.4753,
              label: "Fixture package recipient",
            },
            package: {
              description: "Fixture documents",
              category: "documents",
              size: "small",
              weightKg: 1,
              recipientName: "Fixture recipient",
              recipientPhone: "08011112222",
              acceptedRestrictions: true,
            },
          },
          customerCookie,
        )
      ).data;
      const packageOffer = new Promise((resolve) =>
        driverSocket.on("package:snapshot", (snapshot) => {
          if (
            snapshot.deliveries.some((delivery) => delivery.status === "SEARCHING_RIDER")
          )
            resolve(snapshot);
        }),
      );
      const delivery = (
        await request(
          "/api/packages/create",
          {
            quoteId: packageQuote.id,
            paymentMethod: "wallet",
            cashPayer: "customer",
            requiresPayment: true,
            requestId: "fixture-package-checkout-0001",
          },
          customerCookie,
        )
      ).data;
      assert.equal((await packageOffer).deliveries[0].deliveryCode, undefined);
      assert.equal(delivery.riderId, null);
      for (const action of ["accept", "approach", "arrive-pickup"])
        await request("/api/packages/action", { id: delivery.id, action }, driverCookie);
      const checkoutAtPickup = await request(
        "/api/payments/checkouts",
        {
          service: "package",
          payload: { serviceBookingId: delivery.id, requestId: "arrival-" + delivery.id },
        },
        customerCookie,
      );
      await request(
        "/api/payments/checkouts/" + checkoutAtPickup.data.id + "/complete",
        {},
        customerCookie,
      );
      for (const action of ["collect", "start-transit"])
        await request("/api/packages/action", { id: delivery.id, action }, driverCookie);
      const packageMessage = await new Promise((resolve) =>
        customerSocket.emit(
          "package:message",
          {
            deliveryId: delivery.id,
            body: "Fixture package chat",
            requestId: "package-message",
          },
          resolve,
        ),
      );
      assert.equal(packageMessage.message.body, "Fixture package chat");
      const updatedPackages = (await request("/api/packages", undefined, driverCookie))
        .data;
      assert.equal(updatedPackages.messages[0].body, "Fixture package chat");
      assert.equal(updatedPackages.deliveries[0].deliveryCode, undefined);
      const forbiddenPhoto = await fetch(base + "/api/packages/photos/not-a-photo", {
        headers: { Cookie: customerCookie },
      });
      assert.equal(forbiddenPhoto.status, 404);
      await new Promise((resolve) => setTimeout(resolve, 2100));
      await request(
        "/api/driver-location",
        { id: "d1", latitude: 6.4493, longitude: 3.4753, accuracy: 10 },
        driverCookie,
      );
      await request(
        "/api/packages/action",
        { id: delivery.id, action: "arrive-destination" },
        driverCookie,
      );
      await request(
        "/api/packages/action",
        { id: delivery.id, action: "deliver", code: delivery.deliveryCode },
        driverCookie,
      );
      assert.equal(
        (await request("/api/packages", undefined, customerCookie)).data.deliveries[0]
          .paymentStatus,
        "PAID",
      );
      const rejectedCart = await fetch(base + "/api/create", {
        method: "POST",
        headers: { Cookie: customerCookie, "Content-Type": "application/json" },
        body: JSON.stringify({ type: "package" }),
      });
      assert.equal(rejectedCart.status, 400);
      await request("/api/phone/send", { phone: "08077778888", purpose: "registration" });
      const otp = mockOtp(directory, "+2348077778888");
      const grant = await request("/api/phone/verify", {
        ...otp,
        purpose: "registration",
      });
      const signup = await request("/api/auth/signup", {
        name: "Onboarding Fixture",
        phone: "08077778888",
        email: "fixture@example.test",
        password: "Fixture-password!2026",
        verificationToken: grant.data.verificationToken,
      });
      const applicantCookie = signup.response.headers.get("set-cookie").split(";")[0];
      const draft = (
        await request(
          "/api/partners/draft",
          {
            service: "DELIVERY_RIDER",
            fields: {
              fullName: "Onboarding Fixture",
              dateOfBirth: "1990-01-01",
              address: "Fixture home",
              emergencyName: "Fixture contact",
              emergencyPhone: "08011112222",
              identityType: "ID card",
              identityNumber: "FIXTURE-ID",
              licenceNumber: "FIXTURE-LICENCE",
              licenceExpiry: "2030-12-31",
              vehicleType: "MOTORCYCLE",
              vehicleMake: "Fixture",
              vehicleModel: "Motorcycle",
              registration: "FIXTURE-1",
              vehicleOwnership: "PARTNER_OWNED",
              bankName: "Fixture bank",
              bankCode: "MOCK",
              bankAccountName: "Fixture account",
              bankAccountNumber: "0123456789",
              consent: true,
            },
          },
          applicantCookie,
        )
      ).data;
      const deniedMode = await fetch(base + "/api/auth/mode", {
        method: "POST",
        headers: { Cookie: applicantCookie, "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "partner" }),
      });
      assert.equal(deniedMode.status, 400);
      const image =
        "data:image/png;base64," +
        Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0, 0, 0, 0, 0]).toString(
          "base64",
        );
      let identityId;
      for (const purpose of [
        "identity",
        "licence",
        "portrait",
        "vehicle_registration",
        "insurance",
        "roadworthiness",
      ]) {
        const uploaded = (
          await request(
            "/api/partners/upload",
            { applicationId: draft.id, purpose, dataUrl: image },
            applicantCookie,
          )
        ).data;
        if (purpose === "identity") identityId = uploaded.id;
      }
      const deniedDocument = await fetch(base + "/api/partners/documents/" + identityId, {
        headers: { Cookie: customerCookie },
      });
      assert.equal(deniedDocument.status, 404);
      await request(
        "/api/partners/bank-verify",
        {
          id: draft.id,
          bankCode: "MOCK",
          accountNumber: "0123456789",
          ownershipConfirmed: true,
        },
        applicantCookie,
      );
      await request("/api/partners/submit", { id: draft.id }, applicantCookie);
      await request(
        "/api/admin/partners/review",
        { id: draft.id, decision: "APPROVED", reason: "Fixture document review" },
        portalCookie,
      );
      const switched = (
        await request("/api/auth/mode", { mode: "partner" }, applicantCookie)
      ).data.user;
      assert.equal(switched.id, signup.data.user.id);
      assert(switched.roles.includes("CUSTOMER"));
      assert(switched.roles.includes("DELIVERY_RIDER"));
      assert.equal(switched.role, "partner");
      await request(
        "/api/online",
        { id: switched.driverId, online: true },
        applicantCookie,
      );
      await request(
        "/api/driver-location",
        { id: switched.driverId, latitude: 6.449, longitude: 3.475, accuracy: 10 },
        applicantCookie,
      );
      const foodQuote = (
        await request(
          "/api/quote",
          {
            items: [{ productId: "p1", quantity: 1 }],
            destination: "Fixture delivery address",
            destinationCoordinates: { latitude: 6.449, longitude: 3.475 },
          },
          customerCookie,
        )
      ).data;
      const foodSession = await request(
        "/api/payments/checkouts",
        {
          service: "food",
          payload: {
            type: "food",
            vendorId: "v1",
            quoteId: foodQuote.quoteId,
            destinationCoordinates: { latitude: 6.449, longitude: 3.475 },
            items: [{ productId: "p1", quantity: 1 }],
            destination: "Fixture delivery address",
            requestId: "onboarding-food-checkout-0001",
            requiresPayment: true,
          },
        },
        customerCookie,
      );
      const foodCompleted = await request(
        "/api/payments/checkouts/" + foodSession.data.id + "/complete",
        {},
        customerCookie,
      );
      const food = foodCompleted.data.booking;
      await request(
        "/api/admin/orders/action",
        {
          id: food.id,
          action: "assign",
          driverId: switched.driverId,
          pickup: { latitude: 6.4493, longitude: 3.4753 },
          reason: "Fixture food assignment",
        },
        portalCookie,
      );
      await request("/api/advance", { id: food.id }, applicantCookie);
      await request(
        "/api/orders/message",
        { orderId: food.id, body: "Fixture food chat", requestId: "food-message" },
        customerCookie,
      );
      const partnerState = (await request("/api/state", undefined, applicantCookie)).data;
      assert.equal(partnerState.orderCommunication.messages[0].body, "Fixture food chat");
      const busySwitch = await fetch(base + "/api/auth/mode", {
        method: "POST",
        headers: { Cookie: applicantCookie, "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "customer" }),
      });
      assert.equal(busySwitch.status, 400);
      streamController.abort();
    } finally {
      sockets.forEach((socket) => socket.disconnect());
      await new Promise((resolve) => routes.close(resolve));
      streamController.abort();
      if (child.exitCode === null) {
        await new Promise((resolveExit) => {
          child.once("exit", resolveExit);
          child.kill();
        });
      }
      // This directory is generated by mkdtemp and must remain a direct child of the OS temp directory.
      if (
        resolve(dirname(directory)) !== resolve(tmpdir()) ||
        !directory.startsWith(join(tmpdir(), "rushbox-ride-"))
      ) {
        throw new Error("Refusing cleanup outside the test temp directory");
      }
      await rm(directory, { recursive: true, force: true });
    }
  },
);
