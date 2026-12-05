import fs from "node:fs";
import path from "node:path";

function assertConfigPath(configPath) {
  const resolved = path.resolve(configPath);
  const normalized = resolved.replace(/\\/g, "/");
  if (!/\/agents\/[^/]+\/config\.yaml$/.test(normalized)) {
    throw new Error(`拒绝写入非 agent 配置路径：${resolved}`);
  }
  return resolved;
}

export function setFollowDefault(configPath) {
  const file = assertConfigPath(configPath);
  const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
  const out = [];
  let removed = false;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (/^  chat:\s*$/.test(line)) {
      removed = true;
      index += 1;
      while (index < lines.length && (/^\s{4}/.test(lines[index]) || lines[index].trim() === "")) {
        index += 1;
      }
      index -= 1;
      continue;
    }
    out.push(line);
  }
  if (removed) fs.writeFileSync(file, out.join("\n"), "utf8");
  return { ok: true, follow: true, changed: removed };
}

export function setPinnedModel(configPath, { id, provider }) {
  const file = assertConfigPath(configPath);
  if (!id || !provider) throw new Error("锁定模型需要同时提供 id 和 provider");
  const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
  const hasChat = lines.some((line) => /^  chat:\s*$/.test(line));
  const out = [];
  let done = false;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (hasChat && /^  chat:\s*$/.test(line)) {
      out.push("  chat:", `    id: ${id}`, `    provider: ${provider}`);
      done = true;
      index += 1;
      while (index < lines.length && (/^\s{4}/.test(lines[index]) || lines[index].trim() === "")) {
        index += 1;
      }
      index -= 1;
      continue;
    }
    if (!hasChat && !done && /^models:\s*$/.test(line)) {
      out.push(line, "  chat:", `    id: ${id}`, `    provider: ${provider}`);
      done = true;
      continue;
    }
    out.push(line);
  }
  if (!done) {
    throw new Error("config.yaml 中找不到 models: 段，无法写入模型");
  }
  fs.writeFileSync(file, out.join("\n"), "utf8");
  return { ok: true, follow: false, changed: true };
}
