import { readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
const excluded = new Set([
  "google-address-ui.test.js",
  "ride-live-recovery.test.js",
  "ui-redesign.test.js",
  "mobile-test-proxy.test.js",
]);
const tests = readdirSync(new URL("../test/", import.meta.url))
  .filter((f) => f.endsWith(".test.js") && !excluded.has(f))
  .map((f) => fileURLToPath(new URL("../test/" + f, import.meta.url)));
const r = spawnSync(process.execPath, ["--test", "--test-concurrency=1", ...tests], {
  stdio: "inherit",
});
process.exit(r.status ?? 1);
