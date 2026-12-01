import { fileURLToPath } from "node:url";
import { readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
for (const directory of ["src", "scripts"])
  for (const file of readdirSync(new URL("../" + directory + "/", import.meta.url))) {
    if (!/\.(js|mjs)$/.test(file)) continue;
    const result = spawnSync(
      process.execPath,
      [
        "--check",
        fileURLToPath(new URL("../" + directory + "/" + file, import.meta.url)),
      ],
      { stdio: "inherit" },
    );
    if (result.status !== 0) process.exit(result.status || 1);
  }
console.log("Backend JavaScript checked; no compilation required.");
