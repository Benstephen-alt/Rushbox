import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { mockOtp } from "./mock-otp-fixture.js";

test(
  "HTTP recovery grants no login session, revokes mobile tokens and persists the new password across restart",
  { timeout: 30000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "rushbox-password-http-"));
    let child;
    t.after(async () => {
      if (child?.exitCode === null) await stop();
      await rm(directory, { recursive: true, force: true });
    });
    async function stop() {
      await new Promise((resolve) => {
        child.once("exit", resolve);
        child.kill();
      });
    }
    async function start() {
      child = spawn(
        process.execPath,
        [fileURLToPath(new URL("../src/server.js", import.meta.url))],
        {
          env: {
            ...process.env,
            NODE_ENV: "test",
            PAYMENTS_MODE: "mock",
            TERMII_MODE: "mock",
            PORT: "0",
            RUSHBOX_DATA_DIRECTORY: directory,
            RUSHBOX_DEMO_PASSWORD: "Old-http-fixture-2026!",
          },
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      child.stderr.resume();
      return new Promise((resolve, reject) => {
        let output = "";
        const timer = setTimeout(
          () => reject(Error("Test backend did not start")),
          10000,
        );
        child.once("exit", () => {
          clearTimeout(timer);
          reject(Error("Test backend stopped"));
        });
        child.stdout.on("data", (chunk) => {
          output += chunk;
          const address = output.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
          if (address) {
            clearTimeout(timer);
            resolve(address);
          }
        });
      });
    }
    let base = await start();
    const post = (path, body) =>
      fetch(base + path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    const login = await post("/api/mobile/auth/login", {
      phone: "08010000001",
      password: "Old-http-fixture-2026!",
      deviceId: "http-password-fixture-device",
    });
    assert.equal(login.status, 200);
    const tokens = await login.json();
    const requested = await post("/api/auth/password/request", { phone: "08010000001" });
    assert.equal(requested.status, 202);
    assert.equal(requested.headers.get("set-cookie"), null);
    const challenge = await requested.json();
    let otp;
    for (let attempt = 0; attempt < 30; attempt++) {
      try {
        otp = mockOtp(directory, "+2348010000001");
        break;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
    assert.ok(otp);
    const verified = await post("/api/auth/password/verify", {
      challengeId: challenge.challengeId,
      code: otp.code,
    });
    assert.equal(verified.status, 200);
    const grant = await verified.json();
    const body = {
      resetToken: grant.resetToken,
      password: "New-http-fixture-2026!",
      confirmPassword: "New-http-fixture-2026!",
    };
    const reset = await post("/api/auth/password/reset", body);
    assert.equal(reset.status, 200);
    assert.equal(reset.headers.get("set-cookie"), null);
    assert.equal((await post("/api/auth/password/reset", body)).status, 403);
    assert.equal(
      (await post("/api/mobile/auth/refresh", { refreshToken: tokens.refreshToken }))
        .status,
      401,
    );
    assert.equal(
      (
        await post("/api/auth/login", {
          phone: "08010000001",
          password: "Old-http-fixture-2026!",
        })
      ).status,
      401,
    );
    await stop();
    base = await start();
    assert.equal(
      (
        await post("/api/auth/login", {
          phone: "08010000001",
          password: "New-http-fixture-2026!",
        })
      ).status,
      200,
    );
  },
);
