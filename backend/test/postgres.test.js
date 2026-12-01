import { io } from "socket.io-client";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes, createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { RideStore } from "../src/ride-store.js";
import {
  PostgresDatabase,
  testPostgresOptions,
  postgresConfiguration,
} from "../src/postgres-database.js";
import { postgresSql } from "../src/postgres-dialect.js";
import { importSqliteSnapshot } from "../src/postgres-import.js";
import { FinancialLedger } from "../src/financial-ledger.js";
import { createDemoAccounts } from "../src/auth.js";
import { initialState } from "../src/domain.js";
import { totp } from "../src/admin-security.js";

test("PostgreSQL dialect preserves parameters and rejects insecure remote TLS", () => {
  assert.equal(
    postgresSql(
      "SELECT '?' AS literal,? AS value,json_extract(document,'$.expiresAt') FROM x WHERE ? IS NULL",
    ),
    "SELECT '?' AS literal,$1 AS value,CAST((document::jsonb #>> '{expiresAt}') AS BIGINT) FROM x WHERE CAST($2 AS TEXT) IS NULL",
  );
  assert.match(
    postgresSql("INSERT OR IGNORE INTO records VALUES (?,?)", {
      records: ["id", "document"],
    }),
    /\$1,\$2\) ON CONFLICT DO NOTHING/,
  );
  assert.throws(
    () =>
      postgresConfiguration("postgresql://x:y@example.test/db?sslmode=disable", {
        NODE_ENV: "production",
      }),
    /TLS/,
  );
  assert.equal(
    postgresConfiguration("postgresql://x:y@example.test/db", {}).ssl.rejectUnauthorized,
    true,
  );
  // Railway: unverified TLS only for its private network and TCP proxy.
  const production = { NODE_ENV: "production", PGSSLMODE: "no-verify" };
  assert.equal(
    postgresConfiguration("postgresql://x:y@postgres.railway.internal:5432/db", production)
      .ssl.rejectUnauthorized,
    false,
  );
  assert.equal(
    postgresConfiguration("postgresql://x:y@abc.proxy.rlwy.net:12345/db", production).ssl
      .rejectUnauthorized,
    false,
  );
  assert.throws(
    () => postgresConfiguration("postgresql://x:y@example.test/db", production),
    /only allowed for Railway/,
  );
  assert.throws(
    () =>
      postgresConfiguration("postgresql://x:y@abc.proxy.rlwy.net:12345/db", {
        NODE_ENV: "production",
        PGSSLMODE: "disable",
      }),
    /verified TLS/,
  );
  assert.equal(
    postgresConfiguration("postgresql://x:y@postgres.railway.internal/db", {
      NODE_ENV: "production",
    }).ssl.rejectUnauthorized,
    true,
  );
});

test(
  "PostgreSQL imports exact SQLite data, enforces safeguards and boots APIs without JSON files",
  { skip: !process.env.RUSHBOX_POSTGRES_TEST_URL, timeout: 60000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "rushbox-pg-import-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const password = "Postgres-fixture-private-2026!";
    const accounts = createDemoAccounts(password),
      state = initialState();
    const key = randomBytes(32);
    await writeFile(join(directory, "accounts.json"), JSON.stringify(accounts, null, 2));
    await writeFile(join(directory, "state.json"), JSON.stringify(state, null, 2));
    await writeFile(join(directory, "partner-encryption.key"), key);
    const source = new RideStore(join(directory, "rides.sqlite"));
    const ledger = new FinancialLedger(source, { environment: "test" });
    ledger.post(
      "migration-fixture-funding",
      [
        { kind: "PAYMENT_CLEARING", debitKobo: 12345 },
        { kind: "CUSTOMER_WALLET", owner: "customer-1", creditKobo: 12345 },
      ],
      { verifiedFixture: true },
    );
    const bytes = Buffer.from([0, 255, 13, 10, 128, 1]);
    source.database
      .prepare("INSERT INTO admin_assets VALUES (?,?,?,?,?,?)")
      .run(
        "fixture-binary",
        "TEST",
        "customer-1",
        "application/octet-stream",
        bytes,
        "{}",
      );
    source.database.prepare("INSERT INTO admin_audit VALUES (?,?)").run(
      "preserved-audit",
      JSON.stringify({
        actorId: "admin-1",
        action: "FIXTURE",
        createdAt: new Date().toISOString(),
      }),
    );
    source.database.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    source.close();
    const hash = async () =>
      createHash("sha256")
        .update(await readFile(join(directory, "rides.sqlite")))
        .digest("hex");
    const before = await hash();
    const options = testPostgresOptions();
    const destination = new PostgresDatabase(process.env.RUSHBOX_POSTGRES_TEST_URL, {
      ...options,
      testSchema: true,
    });
    const schema = options.schema;
    let child;
    t.after(async () => {
      if (child && child.exitCode === null && child.signalCode === null) {
        child.kill();
        await new Promise((resolve) => child.once("exit", resolve));
      }
      destination.close();
    });
    const report = importSqliteSnapshot(destination, directory);
    assert.equal(report.accounts, 3);
    assert.equal(
      report.encryptionKeySha256,
      createHash("sha256").update(key).digest("hex"),
    );
    assert.equal(
      "_rushbox_order" in
        destination
          .prepare("SELECT * FROM admin_assets WHERE id=?")
          .get("fixture-binary"),
      false,
    );
    assert.ok(report.tables.length > 40);
    assert.equal(await hash(), before, "source SQLite is read-only");
    assert.equal(importSqliteSnapshot(destination, directory).alreadyImported, true);
    assert.deepEqual(
      destination
        .prepare("SELECT content FROM admin_assets WHERE id=?")
        .get("fixture-binary").content,
      bytes,
    );
    assert.equal(
      destination
        .prepare("SELECT credit_kobo FROM finance_lines WHERE credit_kobo>0")
        .get().credit_kobo,
      12345,
    );
    assert.throws(
      () => destination.prepare("DELETE FROM admin_audit").run(),
      /immutable/,
    );
    assert.throws(
      () => destination.prepare("DELETE FROM finance_journals").run(),
      /cannot be deleted/,
    );
    assert.throws(
      () => new PostgresDatabase(process.env.RUSHBOX_POSTGRES_TEST_URL, { schema }),
      /Another RushBox/,
    );
    const newLedger = new FinancialLedger(
      { database: destination },
      { environment: "test" },
    );
    newLedger.post("after-import-funding", [
      { kind: "PAYMENT_CLEARING", debitKobo: 100 },
      { kind: "CUSTOMER_WALLET", owner: "customer-1", creditKobo: 100 },
    ]);
    assert.equal(newLedger.balance("CUSTOMER_WALLET", "customer-1"), 12445);
    assert.equal(
      destination.prepare("SELECT count(*) AS count FROM finance_lines").get().count,
      4,
    );
    const userDocuments = destination
      .prepare("SELECT document FROM rushbox_documents WHERE id=?")
      .get("accounts");
    assert.deepEqual(JSON.parse(userDocuments.document), accounts);
    // Release the DB session lock without deleting this test schema for API boot.
    destination.call(
      "get",
      "SELECT pg_advisory_unlock(hashtextextended(current_database() || ':' || current_schema(),0))",
      [],
      true,
    );
    const ephemeral = await mkdtemp(join(tmpdir(), "rushbox-pg-api-"));
    t.after(() => rm(ephemeral, { recursive: true, force: true }));
    child = spawn(
      process.execPath,
      [fileURLToPath(new URL("../scripts/start.mjs", import.meta.url))],
      {
        env: {
          ...process.env,
          DATABASE_URL: process.env.RUSHBOX_POSTGRES_TEST_URL,
          DATABASE_SCHEMA: schema,
          RUSHBOX_TEST_POSTGRES_URL: "",
          RUSHBOX_DATA_DIRECTORY: ephemeral,
          RUSHBOX_ENCRYPTION_KEY_BASE64: key.toString("base64"),
          NODE_ENV: "production",
          RUSHBOX_TRUST_PROXY: "platform",
          PAYMENTS_MODE: "test",
          PAYSTACK_SECRET_KEY: "sk_test_isolated_postgres_fixture",
          TERMII_MODE: "live",
          TERMII_API_KEY: "isolated-test-not-a-provider-key",
          TERMII_BASE_URL: "https://api.ng.termii.com",
          TERMII_SENDER_ID: "RushBox",
          PORT: "0",
          HOST: "127.0.0.1",
          ADMIN_ORIGIN: "https://admin.example.test",
          PAYMENTS_PUBLIC_ORIGIN: "https://api.example.test",
        },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      },
    );
    t.after(async () => {
      child.kill();
      if (child.exitCode === null && child.signalCode === null)
        await new Promise((resolve) => child.once("exit", resolve));
    });
    const base = await new Promise((resolve, reject) => {
      let output = "";
      const timer = setTimeout(
        () => reject(new Error("PostgreSQL API startup timeout")),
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
      child.once("exit", () => {
        clearTimeout(timer);
        reject(new Error("PostgreSQL API startup failed"));
      });
    });
    const headers = {
      Origin: "https://admin.example.test",
      "X-Forwarded-Proto": "https",
      "Content-Type": "application/json",
    };
    const request = (path, body, cookie) =>
      fetch(base + path, {
        method: body ? "POST" : "GET",
        headers: { ...headers, ...(cookie ? { Cookie: cookie } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
    assert.equal((await request("/healthz")).status, 200);
    assert.equal(
      (await request("/api/payments/webhook", { event: "charge.success", data: {} }))
        .status,
      401,
    );
    const challengeResponse = await request("/api/admin/login", {
      phone: "08010000002",
      password,
    });
    assert.equal(challengeResponse.status, 200);
    const challenge = await challengeResponse.json();
    const verified = await request("/api/admin/verify", {
      challenge: challenge.challenge,
      code: totp(challenge.secret),
    });
    assert.equal(verified.status, 200);
    const cookie = verified.headers.get("set-cookie").split(";")[0];
    assert.equal((await request("/api/admin/rbac", undefined, cookie)).status, 200);
    const grant = await (
      await request("/api/admin/socket-ticket", undefined, cookie)
    ).json();
    const socket = io(base, {
      path: "/admin-socket.io",
      transports: ["websocket"],
      reconnection: false,
      auth: { ticket: grant.ticket },
      extraHeaders: {
        Origin: "https://admin.example.test",
        "X-Forwarded-Proto": "https",
      },
    });
    try {
      await new Promise((resolve, reject) => {
        socket.once("connect", resolve);
        socket.once("connect_error", reject);
      });
      assert.equal(socket.connected, true);
    } finally {
      socket.disconnect();
    }
    const mobile = await request("/api/mobile/auth/login", {
      phone: "08010000001",
      password,
      deviceId: "postgres-integration-fixture",
    });
    assert.equal(mobile.status, 200);
    const mobileSession = await mobile.json();
    assert.ok(mobileSession.accessToken);
    assert.equal((await request("/api/admin/finance-v2")).status, 401);
    const { existsSync } = await import("node:fs");
    assert.equal(existsSync(join(ephemeral, "accounts.json")), false);
    assert.equal(existsSync(join(ephemeral, "state.json")), false);
    child.kill();
    if (child.exitCode === null && child.signalCode === null)
      await new Promise((resolve) => child.once("exit", resolve));
    const reset = spawn(
      process.execPath,
      [
        fileURLToPath(new URL("../scripts/reset-password.mjs", import.meta.url)),
        "08010000001",
      ],
      {
        env: {
          ...process.env,
          DATABASE_URL: process.env.RUSHBOX_POSTGRES_TEST_URL,
          DATABASE_SCHEMA: schema,
          RUSHBOX_NEW_PASSWORD: "New-private-postgres-fixture!2026",
          RUSHBOX_DATA_DIRECTORY: ephemeral,
          NODE_ENV: "test",
        },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      },
    );
    const resetStatus = await new Promise((resolve) => reset.once("exit", resolve));
    assert.equal(resetStatus, 0, "offline PostgreSQL password maintenance succeeds");
    assert.notEqual(
      JSON.parse(
        destination
          .prepare("SELECT document FROM rushbox_documents WHERE id=?")
          .get("accounts").document,
      ).find((account) => account.id === "customer-1").passwordHash,
      accounts.find((account) => account.id === "customer-1").passwordHash,
    );
  },
);
