import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const MARKER_RE = /<!--\s*ccflash:(standard|ptc|minimal):begin[^>]*-->[\s\S]*?<!--\s*ccflash:\1:end\s*-->/g;
const MARKER_ANY_RE = /<!--\s*ccflash:(standard|ptc|minimal):begin[^>]*-->[\s\S]*?<!--\s*ccflash:\1:end\s*-->/g;
const UPSTREAM_ANY_RE = /<!--\s*ccflash:upstream:begin[^>]*-->[\s\S]*?<!--\s*ccflash:upstream:end\s*-->/g;
const HANA_RUNTIME_HEADING = "## Hana 运行环境（移植校准）";
const HANA_MINIMAL_HEADING = "## Hana 环境";

const HANA_RUNTIME_SECTION = [
  HANA_RUNTIME_HEADING,
  "",
  "- 这是 Hana，不是 DSH：需要宿主能力时先查当前 Hana 的公开 SDK、扩展/应用清单和工具目录，不假设 DSH 专属工具或对象存在。",
  "- 做 Hana 扩展、应用、卡片或角色配置时，先读项目内 `AGENTS.md`、`sdk/` 契约和现有实现；不猜 API，不直接改宿主源码。",
  "- 交付文件走会话文件或资源入口；长结果先落盘或摘要，不把整段输出塞回上下文。",
  "- 上下文压缩、工具结果裁剪和 shell 平台切换由 Hana 原生负责；不硬编码窗口大小或压缩参数。",
  "- 角色管理只通过公开 REST/SDK；写角色前先备份，只改 `ccflash:*` 标记段。",
].join("\n");

const HANA_MINIMAL_SECTION = [
  HANA_MINIMAL_HEADING,
  "",
  "- 这是 Hana；需要宿主能力时先查当前公开能力，不假设 DSH 专属工具或对象存在。",
  "- 长结果先落盘或摘要；压缩和裁剪交给 Hana。",
].join("\n");

function withHanaSection(text, id) {
  const source = String(text || "").trim();
  const heading = id === "minimal" ? HANA_MINIMAL_HEADING : HANA_RUNTIME_HEADING;
  const section = id === "minimal" ? HANA_MINIMAL_SECTION : HANA_RUNTIME_SECTION;
  if (source.includes(heading)) return `${source}\n`;
  return source ? `${source}\n\n${section}\n` : `${section}\n`;
}

function hash(text) {
  return crypto.createHash("sha256").update(String(text || "")).digest("hex");
}

export function stripUpstreamAddendum(text) {
  return String(text || "")
    .replace(UPSTREAM_ANY_RE, "")
    .replace(/\n{3,}/g, "\n\n")
    .trimEnd();
}

export function composeAgents(base, addendum) {
  const cleaned = stripUpstreamAddendum(base);
  const extra = String(addendum || "").trim();
  return extra ? `${cleaned}\n\n${extra}\n` : `${cleaned}\n`;
}

export function loadPreset(presetsDir, id, overlayDir = null) {
  const dir = path.join(presetsDir, id);
  const meta = JSON.parse(fs.readFileSync(path.join(dir, "meta.json"), "utf8"));
  const read = (name) => fs.readFileSync(path.join(dir, name), "utf8").replace(/\r\n/g, "\n").trimEnd();
  const identity = read("identity.md");
  const publicAgents = read("public-agents.md");
  const ownAgents = read("AGENTS.md");
  let rawAgents = ownAgents;
  if (meta.extends) {
    const base = loadPreset(presetsDir, meta.extends, overlayDir);
    rawAgents = `${base.rawAgents.trim()}\n\n${ownAgents.trim()}\n`;
  }
  const baseKey = hash([meta.id, meta.promptVersion, identity, rawAgents, publicAgents].join("\0"));
  const agents = withHanaSection(rawAgents, meta.id);
  let upstreamBase = null;
  try {
    upstreamBase = JSON.parse(fs.readFileSync(path.join(dir, "upstream-base.json"), "utf8"));
  } catch {
    upstreamBase = null;
  }
  let upstreamRecord = null;
  let mergedAgents = agents;
  if (overlayDir) {
    try {
      const candidate = JSON.parse(fs.readFileSync(path.join(overlayDir, id, "upstream.json"), "utf8"));
      if (!candidate.baseKey || candidate.baseKey === baseKey) {
        upstreamRecord = candidate;
        let replaced = "";
        try {
          replaced = fs.readFileSync(path.join(overlayDir, id, "AGENTS.md"), "utf8").trimEnd();
        } catch {
          replaced = "";
        }
        mergedAgents = replaced
          ? withHanaSection(replaced, meta.id)
          : composeAgents(agents, candidate.addendum || "");
      }
    } catch {
      upstreamRecord = null;
    }
  }
  return {
    ...meta,
    dir,
    baseKey,
    upstreamBase,
    upstreamRecord,
    identity,
    agents: mergedAgents,
    rawAgents,
    baseAgents: agents,
    publicAgents,
  };
}

export function loadPresets(presetsDir, overlayDir = null) {
  return Object.fromEntries(
    ["standard", "ptc", "minimal"].map((id) => [id, loadPreset(presetsDir, id, overlayDir)]),
  );
}

export function findMarkers(text) {
  const found = [];
  const source = String(text || "");
  const re = new RegExp(MARKER_RE.source, "g");
  let match;
  while ((match = re.exec(source))) {
    found.push({
      preset: match[1],
      mode: /mode=([a-z]+)/.exec(match[0])?.[1] || null,
      start: match.index,
      end: match.index + match[0].length,
    });
  }
  return found;
}

export function stripCalibration(text) {
  return String(text || "")
    .replace(MARKER_ANY_RE, "")
    .replace(/\n{3,}/g, "\n\n")
    .trimEnd();
}

export function buildBlock(preset, promptVersion, mode = "overlay") {
  return [
    `<!-- ccflash:${preset.id}:begin v${promptVersion} mode=${mode} -->`,
    `<!-- 由 CC-Flash 底板 ${promptVersion} 写入；重跑会替换本段，不覆盖上方原有内容。 -->`,
    "",
    preset.agents.trim(),
    "",
    `<!-- ccflash:${preset.id}:end -->`,
  ].join("\n");
}

export function applyOverlay(original, preset, promptVersion) {
  const base = stripCalibration(original);
  const block = buildBlock(preset, promptVersion, "overlay");
  return base ? `${base}\n\n${block}\n` : `${block}\n`;
}

export function replaceAgents(original, preset, promptVersion) {
  const block = buildBlock(preset, promptVersion, "replace");
  return block.endsWith("\n") ? block : `${block}\n`;
}

export function shortDiff(before, after) {
  const a = String(before || "").split("\n");
  const b = String(after || "").split("\n");
  const setA = new Set(a);
  const setB = new Set(b);
  return {
    added: b.filter((line) => !setA.has(line)),
    removed: a.filter((line) => !setB.has(line)),
  };
}
