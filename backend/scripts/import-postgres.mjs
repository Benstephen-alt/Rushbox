import { existsSync, writeFileSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PostgresDatabase } from "../src/postgres-database.js";
import { importSqliteSnapshot } from "../src/postgres-import.js";
import { createHash } from "node:crypto";

if (existsSync(".env")) process.loadEnvFile(".env");
const option = (name) => process.argv[process.argv.indexOf(name) + 1];
if (
  !process.env.DATABASE_URL ||
  !process.argv.includes("--source") ||
  !process.argv.includes("--source-stopped")
)
  throw new Error(
    "Set DATABASE_URL and use --source <consistent snapshot directory> --source-stopped. Stop the source backend before the final snapshot.",
  );
const source = resolve(option("--source"));
// Refuse key mismatch before touching the destination. Never log key material.
if (
  process.env.RUSHBOX_ENCRYPTION_KEY_BASE64 ||
  process.env.RUSHBOX_ENCRYPTION_KEY_FILE
) {
  const configured = process.env.RUSHBOX_ENCRYPTION_KEY_BASE64
    ? Buffer.from(process.env.RUSHBOX_ENCRYPTION_KEY_BASE64, "base64")
    : readFileSync(process.env.RUSHBOX_ENCRYPTION_KEY_FILE);
  const original = readFileSync(resolve(source, "partner-encryption.key"));
  const hash = (value) => createHash("sha256").update(value).digest("hex");
  if (configured.length !== 32 || hash(configured) !== hash(original))
    throw new Error("Target encryption key does not match the existing source key");
}
const db = new PostgresDatabase(process.env.DATABASE_URL);
try {
  const report = importSqliteSnapshot(db, source, {
    verifyOnly: process.argv.includes("--verify"),
  });
  if (process.argv.includes("--report"))
    writeFileSync(resolve(option("--report")), JSON.stringify(report, null, 2), {
      mode: 0o600,
    });
  console.log(
    `Verified ${report.tables.length} tables, ${report.accounts} accounts, ${report.orders} orders and ${report.restaurants} restaurants. ${report.alreadyImported ? "Matching import already exists." : "Import committed atomically."}`,
  );
} finally {
  db.close();
}
