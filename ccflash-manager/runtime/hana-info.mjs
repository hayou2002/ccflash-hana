import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const extra = [];
for (let index = 2; index < process.argv.length; index += 1) {
  if (process.argv[index] === "--home") extra.push(process.argv[index + 1]);
}

const homes = [
  ...extra,
  process.env.HANA_HOME,
  process.env.HANA_DIR,
  process.env.HANAKO_HOME,
  path.join(os.homedir(), ".hanako"),
]
  .map((value) => (value === undefined || value === null ? "" : String(value).trim()))
  .filter((value) => value && value !== "undefined" && value !== "null");

for (const home of [...new Set(homes)]) {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(home, "server-info.json"), "utf8"));
    if (raw?.port && raw?.token) {
      process.stdout.write(JSON.stringify({
        port: raw.port,
        token: raw.token,
        home,
        version: raw.version || null,
      }));
      process.exit(0);
    }
  } catch {
    // try the next candidate
  }
}

process.exit(1);
