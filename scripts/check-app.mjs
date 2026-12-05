#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { loadPresets } from "../ccflash-manager/lib/presets.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const APP = path.join(ROOT, "ccflash-manager");
const errors = [];

function fail(message) {
  errors.push(message);
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    fail(`${path.relative(ROOT, file)}: JSON 解析失败：${error.message}`);
    return null;
  }
}

function inside(base, target) {
  const relative = path.relative(base, target);
  return relative && !relative.startsWith("..") && !path.isAbsolute(relative);
}

function checkFile(base, relative, label) {
  const target = path.resolve(base, relative);
  if (!inside(base, target) || !fs.existsSync(target)) {
    fail(`${label} 不存在或越界：${relative}`);
    return false;
  }
  return true;
}

function checkModule(file) {
  const result = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
  if (result.status !== 0) {
    fail(`${path.relative(ROOT, file)}: 语法检查失败\n${result.stderr || result.stdout}`);
  }
}

const manifest = readJson(path.join(APP, "manifest.json"));
if (manifest) {
  if (manifest.manifestVersion !== 2) fail("manifestVersion 必须为 2");
  if (manifest.id !== path.basename(APP)) fail(`manifest.id 必须等于目录名 ${path.basename(APP)}`);
  if (!manifest.name || !manifest.version) fail("manifest 缺少 name 或 version");
  checkFile(APP, manifest.entry || "", "entry");
  checkFile(APP, manifest.icon || "", "icon");
  for (const card of manifest.contributes?.cards || []) {
    if (card.route) checkFile(path.join(APP, "ui"), card.route.replace(/^\//, ""), `card ${card.id} route`);
    if (card.face?.image) checkFile(path.join(APP, "ui"), card.face.image, `card ${card.id} cover`);
    if (card.pageIcon) {
      checkFile(path.join(APP, "ui"), card.pageIcon, `card ${card.id} pageIcon`);
      if (card.realization !== "page") fail(`card ${card.id} 声明 pageIcon 时必须同时声明 realization: page`);
    }
    if (card.realization && !["card", "page"].includes(card.realization)) {
      fail(`card ${card.id} realization 只能是 card 或 page`);
    }
    if ((card.siteNavEntry || card.fpFullPanel) && card.realization !== "page") {
      fail(`card ${card.id} 的 siteNavEntry / fpFullPanel 只在整页卡上生效`);
    }
  }
  for (const host of manifest.network?.allowedHosts || []) {
    if (typeof host !== "string" || !host.trim()) fail("network.allowedHosts 存在空值");
  }
}

const pkg = readJson(path.join(APP, "package.json"));
if (pkg && pkg.name !== "ccflash-manager") fail("package.json name 应为 ccflash-manager");

for (const relative of [
  "index.js",
  "lib/engine.mjs",
  "lib/hana-rest.mjs",
  "lib/model-mode.mjs",
  "lib/presets.mjs",
  "lib/upstream.mjs",
  "runtime/model-mode.mjs",
  "runtime/hana-info.mjs",
  "ui/card.js",
]) {
  const file = path.join(APP, relative);
  if (!fs.existsSync(file)) {
    fail(`缺少文件：ccflash-manager/${relative}`);
    continue;
  }
  if (/\.[cm]?js$/.test(relative)) checkModule(file);
}

for (const relative of [
  "scripts/ccflash.mjs",
  "scripts/build-cards.mjs",
  "scripts/update-upstream-baseline.mjs",
]) {
  const file = path.join(ROOT, relative);
  if (!fs.existsSync(file)) {
    fail(`缺少文件：${relative}`);
    continue;
  }
  checkModule(file);
}

const presetIds = ["standard", "ptc", "minimal"];
for (const preset of presetIds) {
  const dir = path.join(APP, "presets", preset);
  for (const name of ["identity.md", "AGENTS.md", "public-agents.md", "meta.json", "upstream-base.json"]) {
    if (!fs.existsSync(path.join(dir, name))) fail(`preset ${preset} 缺少 ${name}`);
  }
  const meta = readJson(path.join(dir, "meta.json"));
  if (meta) {
    if (meta.id !== preset) fail(`preset ${preset} 的 meta.id 不一致`);
    if (!["hanako", "butter", "ming", "kong"].includes(meta.yuan)) fail(`preset ${preset} 的 yuan 非法`);
    if (!Array.isArray(meta.toolsDisabled)) fail(`preset ${preset} 的 toolsDisabled 必须是数组`);
    if (meta.toolCallMode && !["minimal", "light", "standard", "full"].includes(meta.toolCallMode)) {
      fail(`preset ${preset} 的 toolCallMode 非法`);
    }
    if (meta.extends && !presetIds.includes(meta.extends)) fail(`preset ${preset} 的 extends 目标不存在`);
  }
  const upstreamBase = readJson(path.join(dir, "upstream-base.json"));
  if (upstreamBase) {
    if (!upstreamBase.prefix || !upstreamBase.ref) fail(`preset ${preset} 的 upstream-base.json 缺少 prefix/ref`);
    if (!Array.isArray(upstreamBase.tools)) fail(`preset ${preset} 的 upstream-base.tools 必须是数组`);
  }
}

try {
  const loaded = loadPresets(path.join(APP, "presets"));
  for (const preset of presetIds) {
    const hanaHeading = preset === "minimal" ? /## Hana 环境/ : /## Hana 运行环境/;
    if (!hanaHeading.test(loaded[preset].agents)) {
      fail(`preset ${preset} 缺少 Hana 运行环境校准段`);
    }
    for (const banned of ["run_code", "cordis", "dsh-doc", "todo_write", "subagent_fork", "pwsh"]) {
      if (loaded[preset].agents.includes(banned)) {
        fail(`preset ${preset} 的合并后 AGENTS.md 含 DSH 专属词：${banned}`);
      }
    }
  }
} catch (error) {
  fail(`预设加载失败：${error.message}`);
}

if (errors.length > 0) {
  console.error(`检查失败（${errors.length} 项）：`);
  for (const error of errors) console.error(`- ${error}`);
  process.exitCode = 1;
} else {
  console.log("检查通过：manifest、卡片资源、模块语法、三套预设与词表。");
}
