#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { loadPreset } from "../ccflash-manager/lib/presets.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PRESETS = path.join(ROOT, "ccflash-manager", "presets");
const OUT = path.join(ROOT, "outputs", "cards");

fs.mkdirSync(OUT, { recursive: true });
const built = [];
for (const id of ["standard", "ptc", "minimal"]) {
  const dir = path.join(PRESETS, id);
  const meta = loadPreset(PRESETS, id);
  const identity = meta.identity;
  const agents = meta.agents;
  const publicAgents = meta.publicAgents;
  const target = path.join(OUT, meta.agentId);
  fs.mkdirSync(target, { recursive: true });
  const card = {
    kind: "CharacterCard",
    schemaVersion: 1,
    package: { name: `CC-Flash ${meta.displayName.replace("CC-Flash · ", "")}底板` },
    agent: { name: meta.displayName, id: meta.agentId, yuan: meta.yuan },
    identity: { summary: identity.split("\n").find((line) => line.trim() && !line.startsWith("#"))?.trim() || meta.description, content: identity },
    prompts: { identity, agents, publicAgents },
    assets: {},
  };
  fs.writeFileSync(path.join(target, "card.json"), `${JSON.stringify(card, null, 2)}\n`, "utf8");
  fs.writeFileSync(path.join(target, "identity.md"), `${identity}\n`, "utf8");
  fs.writeFileSync(path.join(target, "AGENTS.md"), `${agents}\n`, "utf8");
  fs.writeFileSync(path.join(target, "AGENTS.public.md"), `${publicAgents}\n`, "utf8");
  fs.writeFileSync(path.join(target, "README.md"), [
    `# ${meta.displayName}`,
    "",
    meta.description,
    "",
    `- yuan：${meta.yuan}`,
    `- 建议关闭的可选工具：${meta.toolsDisabled.length ? meta.toolsDisabled.join(", ") : "无"}`,
    "- 技能：导入后默认按本机可见技能全量开启。",
    "- 模型：默认跟随安装时的当前模型；可在 Hana 设置里单独锁定。",
    "",
    "导入：Hana → 角色卡 → 导入本地目录（选这个文件夹）。",
    "",
  ].join("\n"), "utf8");

  const zip = path.join(OUT, `${meta.agentId}.zip`);
  try {
    fs.rmSync(zip, { force: true });
  } catch {
    // ignore
  }
  const result = process.platform === "win32"
    ? spawnSync("powershell.exe", [
      "-NoProfile", "-Command",
      `Compress-Archive -Path '${target.replace(/'/g, "''")}\\*' -DestinationPath '${zip.replace(/'/g, "''")}' -Force`,
    ], { encoding: "utf8" })
    : spawnSync("zip", ["-qr", zip, "."], { cwd: target, encoding: "utf8" });
  built.push({ id: meta.agentId, dir: target, zip: result.status === 0 ? zip : null });
}
console.log(JSON.stringify(built, null, 2));
