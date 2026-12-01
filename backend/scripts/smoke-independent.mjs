import { cp, mkdtemp, mkdir, copyFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import assert from "node:assert/strict";
const directory = await mkdtemp(join(tmpdir(), "rushbox-independent-"));
const app = join(directory, "app");
await mkdir(app);
for (const item of ["src", "scripts", "migrations", "package.json", "package-lock.json"])
  await cp(new URL("../" + item, import.meta.url), join(app, item), { recursive: true });
const install = spawnSync(
  process.platform === "win32" ? "npm.cmd" : "npm",
  ["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"],
  { cwd: app, shell: process.platform === "win32", encoding: "utf8", windowsHide: true },
);
if (install.status !== 0) throw Error("Independent npm ci failed");
const data = join(directory, "data");
const env = {
  ...process.env,
  NODE_ENV: "test",
  PAYMENTS_MODE: "mock",
  PAYMENTS_PUBLIC_ORIGIN: "http://127.0.0.1:3000",
  TERMII_MODE: "mock",
  PORT: "0",
  HOST: "127.0.0.1",
  RUSHBOX_DATA_DIRECTORY: data,
  RUSHBOX_DEMO_PASSWORD: "Isolated-smoke-password-2026",
  RUSHBOX_TRUST_PROXY: "",
  ADMIN_ORIGIN: "http://127.0.0.1:3200",
};
delete env.NODE_OPTIONS;
delete env.RUSHBOX_ENCRYPTION_KEY_FILE;
async function start(environment) {
  const child = spawn(process.execPath, ["scripts/start.mjs"], {
    cwd: app,
    env: environment,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  let output = "";
  const url = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      reject(Error("Isolated backend startup timeout"));
    }, 20000);
    child.stdout.on("data", (chunk) => {
      output += chunk;
      const m = output.match(/RushBox local demo: (http:\/\/127.0.0.1:\d+)/);
      if (m) {
        clearTimeout(timer);
        resolve(m[1]);
      }
    });
    child.stderr.on("data", (chunk) => (output += chunk));
    child.once("exit", () => {
      clearTimeout(timer);
      reject(Error("Isolated backend exited before listening: " + output.slice(-1800)));
    });
  });
  return { child, url };
}
async function stop(child) {
  if (child.exitCode !== null) return;
  await new Promise((r) => {
    child.once("exit", r);
    child.kill();
  });
}
let running = await start(env);
assert.equal((await fetch(running.url + "/healthz")).status, 200);
assert.equal((await fetch(running.url + "/")).status, 404);
await stop(running.child);
const { initialState } = await import(pathToFileURL(join(app, "src/domain.js")));
await writeFile(join(data, "state.json"), JSON.stringify(initialState()));
await mkdir(join(directory, "secrets"));
const key = join(directory, "secrets", "partner.key");
await copyFile(join(data, "partner-encryption.key"), key);
const production = {
  ...env,
  NODE_ENV: "production",
  HOST: "0.0.0.0",
  PAYMENTS_MODE: "test",
  PAYSTACK_SECRET_KEY: "sk_test_isolated_fixture",
  PAYSTACK_WEBHOOK_SECRET: "whsec_isolated_fixture",
  PAYMENTS_PUBLIC_ORIGIN: "https://rushbox-production.up.railway.app",
  TERMII_MODE: "live",
  TERMII_API_KEY: "isolated-not-a-real-key",
  TERMII_BASE_URL: "https://api.ng.termii.com",
  TERMII_SENDER_ID: "RushBox",
  RUSHBOX_ENCRYPTION_KEY_FILE: key,
  RUSHBOX_TRUST_PROXY: "platform",
  ADMIN_ORIGIN: "https://admin.example.com",
};
running = await start(production);
try {
  assert.equal((await fetch(running.url + "/healthz")).status, 200);
  assert.equal(
    (
      await fetch(running.url + "/api/auth/me", {
        headers: { "X-Forwarded-Proto": "https", "X-Forwarded-For": "203.0.113.5" },
      })
    ).status,
    200,
  );
  const cors = await fetch(running.url + "/api/admin/me", {
    method: "OPTIONS",
    headers: {
      Origin: "https://admin.example.com",
      "X-Forwarded-Proto": "https",
      "X-Forwarded-For": "203.0.113.5",
    },
  });
  assert.equal(cors.status, 204);
  assert.equal(
    cors.headers.get("access-control-allow-origin"),
    "https://admin.example.com",
  );
  assert.equal(
    (
      await fetch(running.url + "/api/auth/me", {
        headers: {
          Origin: "https://attacker.example",
          "X-Forwarded-Proto": "https",
          "X-Forwarded-For": "203.0.113.5",
        },
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await fetch(running.url + "/api/payments/webhook", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Forwarded-Proto": "https",
          "X-Forwarded-For": "203.0.113.5",
        },
        body: "{}",
      })
    ).status,
    401,
  );
  const duplicate = spawn(process.execPath, ["scripts/start.mjs"], {
    cwd: app,
    env: production,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  const code = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      duplicate.kill();
      reject(Error("Duplicate process did not fail"));
    }, 10000);
    duplicate.once("exit", (c) => {
      clearTimeout(timer);
      resolve(c);
    });
  });
  assert.notEqual(code, 0);
  console.log(
    "Independent production-mode smoke passed: isolated npm ci, health, API-only serving, CORS, unsigned-webhook rejection and duplicate-process lock. No admin/mobile/frontend or real credentials used.",
  );
} finally {
  await stop(running.child);
}
const migration = spawnSync(process.execPath, ["scripts/migrate.mjs"], {
  cwd: app,
  env: production,
  encoding: "utf8",
  windowsHide: true,
});
assert.equal(migration.status, 0, "Independent additive migration failed");
console.log("Independent migration completed without running admin or mobile.");
console.log("Isolated test directory: " + directory);
