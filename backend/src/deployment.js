import { DatabaseSync } from "node:sqlite";
import { resolve } from "node:path";
export function acquireProcessLock(directory) {
  // The PostgreSQL adapter holds a database-scoped session advisory lock.
  if (process.env.DATABASE_URL) return { close() {} };
  const db = new DatabaseSync(resolve(directory, "backend-process-lock.sqlite"));
  try {
    db.exec("PRAGMA busy_timeout=0; PRAGMA journal_mode=DELETE;");
    db.exec("BEGIN EXCLUSIVE");
  } catch {
    db.close();
    throw new Error(
      "Another backend process owns this data volume. Run one instance only.",
    );
  }
  process.once("exit", () => {
    try {
      db.close();
    } catch {}
  });
  return db;
}
export function allowedOrigin(request, env = process.env) {
  if (!request.headers.origin) return true;
  try {
    const origin = new URL(request.headers.origin).origin;
    const configured = [
      env.ADMIN_ORIGIN || "http://127.0.0.1:3200",
      ...(env.RUSHBOX_CORS_ORIGINS || "").split(","),
    ]
      .filter(Boolean)
      .map((v) => new URL(v.trim()).origin);
    return (
      configured.includes(origin) ||
      new URL(request.headers.origin).host === request.headers.host
    );
  } catch {
    return false;
  }
}
export function applyCors(request, response, env = process.env) {
  if (!request.headers.origin) return true;
  if (!allowedOrigin(request, env)) return false;
  response.setHeader(
    "Access-Control-Allow-Origin",
    new URL(request.headers.origin).origin,
  );
  response.setHeader("Vary", "Origin");
  response.setHeader("Access-Control-Allow-Credentials", "true");
  response.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  response.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, Authorization, X-CSRF-Token",
  );
  return true;
}

export function serialJob(operation) {
  let running = false;
  return async () => {
    if (running) return;
    running = true;
    try {
      await operation();
    } catch {
      console.error("Background recovery remains pending");
    } finally {
      running = false;
    }
  };
}
