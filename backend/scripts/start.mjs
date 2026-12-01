import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
const localEnv = new URL("../.env", import.meta.url);
if (existsSync(localEnv)) process.loadEnvFile(fileURLToPath(localEnv));
process.env.RUSHBOX_API_ONLY = "true";
// Containers and hosting platforms need every interface; a same-host reverse
// proxy and local development need loopback only.
process.env.HOST ||=
  process.env.NODE_ENV === "production" && process.env.RUSHBOX_TRUST_PROXY !== "loopback"
    ? "0.0.0.0"
    : "127.0.0.1";
if (
  process.env.NODE_ENV === "production" &&
  !process.env.RUSHBOX_DATA_DIRECTORY &&
  !process.env.DATABASE_URL
)
  throw new Error("Set persistent RUSHBOX_DATA_DIRECTORY before production startup");
process.env.RUSHBOX_DATA_DIRECTORY ||= fileURLToPath(
  new URL("../data/", import.meta.url),
);
await import("../src/server.js");
