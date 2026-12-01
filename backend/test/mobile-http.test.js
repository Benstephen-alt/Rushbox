import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { io } from "socket.io-client";
import { mockOtp } from "./mock-otp-fixture.js";

test(
  "mobile HTTP and Socket.IO authenticate, survive restart, enforce roles and revoke",
  { timeout: 30000 },
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "rushbox-mobile-"));
    const children = [];
    const sockets = [];
    async function start() {
      const child = spawn(
        process.execPath,
        [fileURLToPath(new URL("../src/server.js", import.meta.url))],
        {
          cwd: new URL("../", import.meta.url),
          env: {
            ...process.env,
            PORT: "0",
            RUSHBOX_DATA_DIRECTORY: directory,
            RUSHBOX_DEMO_PASSWORD: "Mobile-http-password!2026",
          },
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        },
      );
      children.push(child);
      const base = await new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error("Test server startup timed out")),
          8000,
        );
        let output = "";
        child.stdout.on("data", (chunk) => {
          output += chunk;
          const url = output.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
          if (url) {
            clearTimeout(timer);
            resolve(url);
          }
        });
        child.once("error", (error) => {
          clearTimeout(timer);
          reject(error);
        });
        child.once("exit", () => {
          clearTimeout(timer);
          reject(new Error("Test server exited"));
        });
      });
      return { base, child };
    }
    async function stop(child) {
      if (child.exitCode !== null || child.signalCode !== null) return;
      await new Promise((resolve) => {
        child.once("exit", resolve);
        child.kill();
      });
    }
    try {
      let server = await start();
      const post = (path, body, token, extra = {}) =>
        fetch(server.base + path, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(token ? { Authorization: "Bearer " + token } : {}),
            ...extra,
          },
          body: JSON.stringify(body),
        });
      const me = (token) =>
        fetch(server.base + "/api/auth/me", {
          headers: { Authorization: "Bearer " + token },
        });
      const bad = await post("/api/mobile/auth/login", { deviceId: "short" });
      assert.equal(bad.status, 400);
      const login = await post("/api/mobile/auth/login", {
        phone: "08010000001",
        password: "Mobile-http-password!2026",
        deviceId: "mobile_http_installation_1",
      });
      assert.equal(login.status, 200);
      assert.equal(login.headers.get("set-cookie"), null);
      let credentials = await login.json();
      assert.equal(credentials.user.role, "customer");
      assert.equal(
        (await (await me(credentials.accessToken)).json()).user.id,
        credentials.user.id,
      );
      const photoUpload = await post(
        "/api/partners/profile",
        {
          photo:
            "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6H0cAAAAASUVORK5CYII=",
        },
        credentials.accessToken,
      );
      assert.equal(photoUpload.status, 200);
      const photoPath = (await (await me(credentials.accessToken)).json()).user
        .profileImage;
      assert.ok(photoPath);
      assert.equal((await fetch(server.base + photoPath)).status, 401);
      assert.equal(
        (
          await fetch(server.base + photoPath, {
            headers: { Authorization: "Bearer " + credentials.accessToken },
          })
        ).status,
        200,
      );
      assert.equal(
        (await post("/api/partners/profile", { photo: null }, credentials.accessToken))
          .status,
        200,
      );
      assert.equal(
        (
          await fetch(server.base + photoPath, {
            headers: { Authorization: "Bearer " + credentials.accessToken },
          })
        ).status,
        404,
      );
      const denied = await post(
        "/api/auth/mode",
        { mode: "partner" },
        credentials.accessToken,
      );
      assert.notEqual(denied.status, 200);
      assert.equal(
        (await post("/api/online", { id: "d1", online: true }, credentials.accessToken))
          .status,
        403,
      );
      assert.equal(
        (
          await post(
            "/api/mobile/auth/refresh",
            { refreshToken: credentials.refreshToken },
            null,
            { Origin: "https://attacker.example" },
          )
        ).status,
        403,
      );
      const socket = io(server.base, {
        transports: ["websocket"],
        reconnection: false,
        extraHeaders: { Authorization: "Bearer " + credentials.accessToken },
      });
      sockets.push(socket);
      await new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error("Native socket timed out")),
          3000,
        );
        socket.once("ride:snapshot", () => {
          clearTimeout(timer);
          resolve();
        });
        socket.once("connect_error", (error) => {
          clearTimeout(timer);
          reject(error);
        });
      });
      socket.disconnect();
      await stop(server.child);
      server = await start();
      assert.equal((await me(credentials.accessToken)).status, 200);
      const rotated = await post("/api/mobile/auth/refresh", {
        refreshToken: credentials.refreshToken,
      });
      assert.equal(rotated.status, 200);
      const previous = credentials;
      credentials = await rotated.json();
      assert.equal((await (await me(previous.accessToken)).json()).user, null);
      assert.equal((await me(credentials.accessToken)).status, 200);
      assert.equal(
        (
          await post("/api/mobile/auth/logout", {
            refreshToken: credentials.refreshToken,
          })
        ).status,
        200,
      );
      assert.equal((await (await me(credentials.accessToken)).json()).user, null);
      assert.equal(
        (
          await post("/api/mobile/auth/refresh", {
            refreshToken: credentials.refreshToken,
          })
        ).status,
        401,
      );
      const unverified = await post("/api/mobile/auth/signup", {
        name: "Mobile Fixture",
        phone: "08024569991",
        password: "Mobile-signup-password!2026",
        deviceId: "mobile_http_installation_2",
        phoneVerified: true,
      });
      assert.equal(unverified.status, 403);
      await post("/api/phone/send", { phone: "08024569991", purpose: "registration" });
      const otp = mockOtp(directory, "+2348024569991");
      const challengeStatus = await post("/api/phone/status", {
        challengeId: otp.challengeId,
        purpose: "registration",
      });
      assert.equal(challengeStatus.status, 200);
      const safeStatus = await challengeStatus.json();
      assert.equal(safeStatus.status, "SENT");
      assert.equal(safeStatus.code, undefined);
      assert.equal(safeStatus.codeHash, undefined);
      assert.equal(safeStatus.mockReceipt, undefined);
      assert.equal(
        (
          await post("/api/phone/send", {
            phone: "08024569991",
            purpose: "phone_change",
          })
        ).status,
        401,
      );
      const verified = await post("/api/phone/verify", {
        ...otp,
        purpose: "registration",
      });
      const grant = await verified.json();
      assert.equal(verified.status, 200);
      const signup = await post("/api/mobile/auth/signup", {
        name: "Mobile Fixture",
        phone: "08024569991",
        password: "Mobile-signup-password!2026",
        deviceId: "mobile_http_installation_2",
        role: "admin",
        verificationToken: grant.verificationToken,
      });
      assert.equal(signup.status, 201);
      assert.equal((await signup.json()).user.role, "customer");
      const web = await post("/api/auth/login", {
        phone: "08010000001",
        password: "Mobile-http-password!2026",
      });
      assert.equal(web.status, 200);
      assert.match(web.headers.get("set-cookie"), /HttpOnly; SameSite=Strict/);
    } finally {
      for (const socket of sockets) socket.disconnect();
      for (const child of children) await stop(child);
      await rm(directory, { recursive: true, force: true });
    }
  },
);
