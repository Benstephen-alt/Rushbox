// Sets a new password for one account in data/accounts.json.
// Usage (with the backend stopped, same environment as the server):
//   npm run reset-password -- <phone>
// The new password is read from RUSHBOX_NEW_PASSWORD, or prompted for.
import { randomBytes, scryptSync } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { createInterface } from "node:readline/promises";
import { pathToFileURL } from "node:url";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { normalizePhone, publishedDemoPasswords } from "../src/auth.js";

const localEnv = new URL("../.env", import.meta.url);
if (existsSync(localEnv)) process.loadEnvFile(fileURLToPath(localEnv));

const dataDirectory = process.env.RUSHBOX_DATA_DIRECTORY
  ? pathToFileURL(resolve(process.env.RUSHBOX_DATA_DIRECTORY) + sep)
  : new URL("../data/", import.meta.url); // same default as scripts/start.mjs
const accountFile = new URL("accounts.json", dataDirectory);

const phone = normalizePhone(process.argv[2] || "");
if (!phone) {
  console.error("Usage: npm run reset-password -- <phone>");
  process.exit(1);
}
const accounts = JSON.parse(await readFile(accountFile, "utf8"));
const account = accounts.find((item) => normalizePhone(item.phone) === phone);
if (!account) {
  console.error("No account uses that phone number.");
  process.exit(1);
}

let password = process.env.RUSHBOX_NEW_PASSWORD;
if (!password) {
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  password = await prompt.question(`New password for ${account.name} (${phone}): `);
  prompt.close();
}
if (typeof password !== "string" || password.length < 12 || password.length > 200) {
  console.error("Use a password between 12 and 200 characters.");
  process.exit(1);
}
if (publishedDemoPasswords.includes(password)) {
  console.error("That password is published in the project history; choose another.");
  process.exit(1);
}

account.salt = randomBytes(16).toString("hex");
account.passwordHash = scryptSync(password, account.salt, 64).toString("hex");
account.passwordChangedAt = new Date().toISOString();
const temporary = new URL("accounts.next.json", dataDirectory);
await writeFile(temporary, JSON.stringify(accounts, null, 2), { mode: 0o600 });
await rename(temporary, accountFile);
// A password set through in-app recovery is stored in the database and takes
// precedence at startup, so update it there too when present.
{
  const { DatabaseSync } = await import("node:sqlite");
  const { fileURLToPath: toPath } = await import("node:url");
  const { existsSync: exists } = await import("node:fs");
  const databaseFile = toPath(new URL("rides.sqlite", dataDirectory));
  if (exists(databaseFile)) {
    const database = new DatabaseSync(databaseFile);
    const table = database
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='password_reset_credentials'")
      .get();
    if (table)
      database
        .prepare(
          "UPDATE password_reset_credentials SET salt=?,password_hash=?,version=?,changed_at=? WHERE user_id=?",
        )
        .run(account.salt, account.passwordHash, randomBytes(16).toString("hex"), Date.now(), account.id);
    database.close();
  }
}
console.log(
  `Password updated for ${account.name}. Start the server again; it loads accounts at startup.`,
);
