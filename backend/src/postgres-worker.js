import { parentPort, workerData } from "node:worker_threads";
import { serialize } from "node:v8";
import pg from "pg";
import { postgresSql } from "./postgres-dialect.js";

function integer(value) {
  const number = Number(value);
  if (!Number.isSafeInteger(number))
    throw new Error("Database integer exceeds safe financial precision");
  return number;
}
pg.types.setTypeParser(20, integer);
pg.types.setTypeParser(1700, (value) => {
  const number = Number(value);
  if (!Number.isFinite(number) || Math.abs(number) > Number.MAX_SAFE_INTEGER)
    throw new Error("Unsafe database numeric value");
  return number;
});
const client = new pg.Client(workerData.config);
let columns = {};
let disconnected = false;
client.on("error", () => {
  disconnected = true;
});
let queue = Promise.resolve();
parentPort.on("message", (request) => {
  queue = queue.then(async () => {
    const signal = new Int32Array(request.buffer, 0, 4);
    let result;
    try {
      if (request.operation === "connect") {
        await client.connect();
        const encoding = await client.query("SHOW server_encoding");
        if (encoding.rows[0].server_encoding !== "UTF8")
          throw new Error("RushBox requires a UTF8 PostgreSQL database");
        const schema = workerData.schema;
        if (workerData.testSchema) await client.query('CREATE SCHEMA "' + schema + '"');
        await client.query(`SET search_path TO "${schema}"; SET timezone TO 'UTC'`);
        if (
          (await client.query("SELECT current_schema() AS name")).rows[0].name !== schema
        )
          throw new Error(
            "Configured PostgreSQL schema does not exist or is inaccessible",
          );
        // During a redeploy the previous instance may still be shutting down; its
        // session lock is released when its connection closes. Wait briefly (below
        // the 30 s bridge timeout) instead of failing the new deployment at once.
        let acquired = false;
        for (let attempt = 0; attempt < 25 && !acquired; attempt += 1) {
          if (attempt) await new Promise((done) => setTimeout(done, 1000));
          const lock = await client.query(
            "SELECT pg_try_advisory_lock(hashtextextended(current_database() || ':' || current_schema(), 0)) AS acquired",
          );
          acquired = lock.rows[0].acquired;
        }
        if (!acquired)
          throw new Error(
            "Another RushBox backend or migration owns this PostgreSQL database. Run one instance only.",
          );
        result = true;
      } else if (request.operation === "close") {
        if (workerData.testSchema)
          await client.query('DROP SCHEMA "' + workerData.schema + '" CASCADE');
        await client.end();
        result = true;
      } else {
        if (disconnected)
          throw Object.assign(
            new Error(
              "PostgreSQL connection lost; restart the backend before accepting more work",
            ),
            { code: "08006" },
          );
        if (request.operation === "columns") {
          const query = await client.query(
            "SELECT table_name,column_name FROM information_schema.columns WHERE table_schema=current_schema() AND column_name <> '_rushbox_order' ORDER BY table_name,ordinal_position",
          );
          columns = {};
          for (const row of query.rows)
            (columns[row.table_name] ||= []).push(row.column_name);
          result = columns;
        } else {
          const sql = request.raw ? request.sql : postgresSql(request.sql, columns);
          const values = (request.values || []).map((value) =>
            value instanceof Uint8Array
              ? Buffer.from(value)
              : value === undefined
                ? null
                : value,
          );
          const response = await client.query(sql, values.length ? values : undefined);
          const rows = request.raw
            ? response.rows
            : response.rows?.map(({ _rushbox_order, ...row }) => row);
          result =
            request.operation === "all"
              ? rows
              : request.operation === "get"
                ? rows[0]
                : { changes: response.rowCount || 0 };
        }
      }
      result = { value: result };
    } catch (error) {
      if (
        /^(08)/.test(error.code || "") ||
        /query read timeout|connection terminated|timeout expired|connection lost/i.test(
          error.message,
        )
      ) {
        disconnected = true;
        error.code = "08006";
        void client.end().catch(() => {});
      }
      result = {
        error: { message: error.message, code: error.code, constraint: error.constraint },
      };
    }
    let payload = serialize(result);
    if (payload.length > request.buffer.byteLength - 16)
      payload = serialize({
        error: {
          message:
            "Database response exceeds the configured transfer limit; paginate this operation",
        },
      });
    new Uint8Array(request.buffer, 16, payload.length).set(payload);
    Atomics.store(signal, 1, payload.length);
    Atomics.store(signal, 0, 1);
    Atomics.notify(signal, 0);
  });
});
