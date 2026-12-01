import { Worker } from "node:worker_threads";
import { deserialize } from "node:v8";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";

export function postgresConfiguration(connectionString, env = process.env) {
  let url;
  try {
    url = new URL(connectionString);
  } catch {
    throw new Error("DATABASE_URL is not a valid PostgreSQL URL");
  }
  if (!["postgres:", "postgresql:"].includes(url.protocol))
    throw new Error("DATABASE_URL must use PostgreSQL");
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  // Railway does not issue a verifiable certificate for its Postgres. Its private
  // network (*.railway.internal) is an isolated encrypted WireGuard network, and its
  // TCP proxy (*.proxy.rlwy.net) only offers a self-signed certificate. Only those
  // hosts may use encrypted-but-unverified TLS ("no-verify"); everything else stays verified.
  const railwayPrivate = url.hostname.endsWith(".railway.internal");
  const railwayProxy = url.hostname.endsWith(".proxy.rlwy.net");
  const requested = env.PGSSLMODE || url.searchParams.get("sslmode");
  if (requested === "disable" && !local && !railwayPrivate && env.NODE_ENV !== "test")
    throw new Error("Remote PostgreSQL requires verified TLS");
  if (requested === "no-verify" && !local && !railwayPrivate && !railwayProxy)
    throw new Error(
      "PGSSLMODE=no-verify is only allowed for Railway's private network or TCP proxy",
    );
  // Do not let connection-string SSL parameters silently override certificate verification.
  for (const key of ["sslmode", "sslrootcert", "sslcert", "sslkey", "uselibpqcompat"])
    url.searchParams.delete(key);
  return {
    connectionString: url.toString(),
    ssl:
      requested === "disable" || (local && !requested)
        ? false
        : requested === "no-verify"
          ? { rejectUnauthorized: false }
          : {
            rejectUnauthorized: true,
            ...(env.PGSSLROOTCERT ? { ca: readFileSync(env.PGSSLROOTCERT, "utf8") } : {}),
          },
    // PGCONNECT_TIMEOUT (seconds, libpq convention) helps on slow networks, such as a
    // one-off import from a home connection. Capped below the 30 s bridge timeout.
    connectionTimeoutMillis:
      Math.min(20, Math.max(1, Number(env.PGCONNECT_TIMEOUT) || 5)) * 1000,
    statement_timeout: 15000,
    query_timeout: 20000,
    application_name: "rushbox-backend",
  };
}

// Existing services intentionally have synchronous, non-awaiting atomic sections.
// A dedicated worker owns ONE pg client and transaction/session advisory lock.
// This bounded bridge preserves those sections without rewriting wallet logic.
// Run one application replica; remote query latency blocks request processing.
export class PostgresDatabase {
  constructor(
    connectionString,
    { schema = process.env.DATABASE_SCHEMA || "public", testSchema = false } = {},
  ) {
    if (testSchema && process.env.NODE_ENV === "production")
      throw new Error("Test schemas are forbidden in production");
    if (
      schema.startsWith("pg_") ||
      schema === "information_schema" ||
      !/^[a-z][a-z0-9_]{0,62}$/.test(schema)
    )
      throw new Error("Invalid PostgreSQL schema");
    this.kind = "postgres";
    this.schema = schema;
    this.isTransaction = false;
    this.closed = false;
    this.buffer = new SharedArrayBuffer(32 * 1024 * 1024);
    this.worker = new Worker(new URL("./postgres-worker.js", import.meta.url), {
      workerData: { config: postgresConfiguration(connectionString), schema, testSchema },
    });
    this.worker.unref();
    // Error details are returned through the request buffer; never print connection credentials.
    this.worker.on("error", () => {});
    try {
      this.call("connect");
      this.migrate();
      this.call("columns");
    } catch (error) {
      this.worker.terminate();
      this.closed = true;
      throw error;
    }
  }
  call(operation, sql = "", values = [], raw = false) {
    if (this.closed) throw new Error("PostgreSQL database is closed");
    const buffer = this.buffer;
    const control = new Int32Array(buffer, 0, 4);
    Atomics.store(control, 0, 0);
    this.worker.postMessage({ operation, sql, values, raw, buffer });
    if (Atomics.wait(control, 0, 0, 30000) === "timed-out") {
      this.closed = true;
      this.worker.terminate();
      throw new Error(
        "PostgreSQL operation timed out; connection closed. Reconcile in-flight payments before retrying.",
      );
    }
    const reply = deserialize(Buffer.from(buffer, 16, Atomics.load(control, 1)));
    if (reply.error) {
      const error = Object.assign(new Error(reply.error.message), {
        code: reply.error.code,
        constraint: reply.error.constraint,
      });
      if (["23505", "23503", "23514", "P0001"].includes(error.code)) error.status = 409;
      throw error;
    }
    return reply.value;
  }
  migrate() {
    this.call(
      "exec",
      "CREATE TABLE IF NOT EXISTS rushbox_schema_migrations (id TEXT PRIMARY KEY, checksum TEXT NOT NULL, applied_at BIGINT NOT NULL)",
      [],
      true,
    );
    for (const name of readdirSync(new URL("../migrations/postgres/", import.meta.url))
      .filter((name) => name.endsWith(".sql"))
      .sort()) {
      const sql = readFileSync(
        new URL("../migrations/postgres/" + name, import.meta.url),
        "utf8",
      );
      const checksum = createHash("sha256").update(sql).digest("hex");
      const old = this.call(
        "get",
        "SELECT checksum FROM rushbox_schema_migrations WHERE id=$1",
        [name],
        true,
      );
      if (old) {
        if (old.checksum !== checksum)
          throw new Error("PostgreSQL migration checksum changed: " + name);
        continue;
      }
      this.call("exec", "BEGIN", [], true);
      try {
        this.call("exec", sql, [], true);
        this.call(
          "exec",
          "INSERT INTO rushbox_schema_migrations VALUES ($1,$2,$3)",
          [name, checksum, Date.now()],
          true,
        );
        this.call("exec", "COMMIT", [], true);
      } catch (error) {
        this.call("exec", "ROLLBACK", [], true);
        throw error;
      }
    }
  }
  prepare(sql) {
    return {
      run: (...values) => this.call("run", sql, values),
      get: (...values) => this.call("get", sql, values),
      all: (...values) => this.call("all", sql, values),
    };
  }
  exec(sql) {
    this.call("exec", sql);
    if (/^\s*BEGIN/i.test(sql)) this.isTransaction = true;
    if (/^\s*(COMMIT|ROLLBACK)/i.test(sql)) this.isTransaction = false;
  }
  close() {
    if (this.closed) return;
    try {
      this.call("close");
    } finally {
      this.closed = true;
      this.worker.terminate();
    }
  }
}

export function testPostgresOptions() {
  if (process.env.NODE_ENV === "production")
    throw new Error("PostgreSQL test schemas are forbidden in production");
  return { schema: "rushbox_test_" + randomUUID().replaceAll("-", ""), testSchema: true };
}
