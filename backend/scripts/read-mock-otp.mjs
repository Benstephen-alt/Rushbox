import { PostgresDatabase } from "../src/postgres-database.js";
// Local developer access only. This command is deliberately not an HTTP route.
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { createDecipheriv } from "node:crypto";

if (
  process.env.NODE_ENV === "production" ||
  (process.env.TERMII_MODE || "mock") !== "mock"
)
  throw new Error("Mock OTP inspection is disabled in this environment");
const directory = resolve(process.env.RUSHBOX_DATA_DIRECTORY || "data");
const db = process.env.DATABASE_URL
  ? new PostgresDatabase(process.env.DATABASE_URL)
  : new DatabaseSync(join(directory, "rides.sqlite"), { readOnly: true });
const phone = process.argv[2];
if (!/^\+234[789]\d{9}$/.test(phone || ""))
  throw new Error("Usage: node scripts/read-mock-otp.mjs +2348012345678");
const challenges = db
  .prepare("SELECT document FROM otp_challenges")
  .all()
  .map((row) => JSON.parse(row.document))
  .filter(
    (item) =>
      item.mode === "mock" &&
      item.phone === phone &&
      item.status === "SENT" &&
      item.expiresAt > Date.now(),
  )
  .sort((a, b) => b.createdAt - a.createdAt);
const challenge = challenges[0];
if (!challenge?.mockReceipt) throw new Error("No current mock challenge for this phone");
const sealed = challenge.mockReceipt;
const decipher = createDecipheriv(
  "aes-256-gcm",
  process.env.RUSHBOX_ENCRYPTION_KEY_BASE64
    ? Buffer.from(process.env.RUSHBOX_ENCRYPTION_KEY_BASE64, "base64")
    : readFileSync(
        process.env.RUSHBOX_ENCRYPTION_KEY_FILE ||
          join(directory, "partner-encryption.key"),
      ),
  Buffer.from(sealed.iv, "base64"),
);
decipher.setAuthTag(Buffer.from(sealed.tag, "base64"));
const value = JSON.parse(
  Buffer.concat([
    decipher.update(Buffer.from(sealed.data, "base64")),
    decipher.final(),
  ]).toString(),
);
console.log(
  JSON.stringify({
    challengeId: challenge.id,
    code: value.code,
    expiresAt: challenge.expiresAt,
  }),
);
db.close();
