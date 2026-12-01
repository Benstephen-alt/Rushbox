import { execFileSync } from "node:child_process";

// Tests inspect their isolated temporary database through the local developer CLI.
export function mockOtp(directory, phone) {
  return JSON.parse(
    execFileSync(process.execPath, ["scripts/read-mock-otp.mjs", phone], {
      cwd: new URL("../", import.meta.url),
      env: {
        ...process.env,
        RUSHBOX_DATA_DIRECTORY: directory,
        TERMII_MODE: "mock",
        NODE_ENV: "test",
      },
      encoding: "utf8",
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    }),
  );
}
