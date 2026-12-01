import { acquireProcessLock } from "../src/deployment.js";
import { existsSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { RideStore } from "../src/ride-store.js";
if (existsSync(".env")) process.loadEnvFile(".env");
if (
  process.env.NODE_ENV === "production" &&
  !process.env.RUSHBOX_DATA_DIRECTORY &&
  !process.env.DATABASE_URL
)
  throw new Error("Set persistent RUSHBOX_DATA_DIRECTORY before migration");
const directory = resolve(process.env.RUSHBOX_DATA_DIRECTORY || "data");
mkdirSync(directory, { recursive: true });
const lock = acquireProcessLock(directory);
const store = new RideStore(resolve(directory, "rides.sqlite"));
console.log(
  store.database.kind === "postgres"
    ? "PostgreSQL migrations complete; readiness:"
    : "Additive SQLite migrations complete; integrity:",
  store.database.kind === "postgres"
    ? store.database.prepare("SELECT 1 AS ready").get().ready
    : store.database.prepare("PRAGMA quick_check").get().quick_check,
);
store.database.close();

lock.close();
