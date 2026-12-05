import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const [method = "GET", apiPath = "/api/extensions?kind=app", bodyText] = process.argv.slice(2);
const info = JSON.parse(fs.readFileSync(path.join(os.homedir(), ".hanako", "server-info.json"), "utf8"));
const host = info.host === "0.0.0.0" ? "127.0.0.1" : info.host;
const response = await fetch(`http://${host}:${info.port}${apiPath}`, {
  method,
  headers: {
    Authorization: `Bearer ${info.token}`,
    ...(bodyText ? { "Content-Type": "application/json" } : {}),
  },
  body: bodyText || undefined,
});
const text = await response.text();
console.log(response.status, text.slice(0, 4000));
