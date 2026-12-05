#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { CcflashEngine } from "../ccflash-manager/lib/engine.mjs";
import { HanaRest } from "../ccflash-manager/lib/hana-rest.mjs";
import { setFollowDefault, setPinnedModel } from "../ccflash-manager/lib/model-mode.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PRESETS_DIR = path.join(ROOT, "ccflash-manager", "presets");
const VERSION_MAP = path.join(ROOT, "ccflash-manager", "version-map.json");

function curlFetch(url, init = {}) {
  const binary = process.platform === "win32" ? "curl.exe" : "curl";
  const args = ["-fsSL", "--max-time", "30", "-A", "ccflash-hana"];
  const headers = init.headers || {};
  for (const [key, value] of Object.entries(headers)) {
    if (value) args.push("-H", `${key}: ${value}`);
  }
  args.push(url);
  const result = spawnSync(binary, args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  if (result.error || result.status !== 0) {
    throw new Error(`curl 请求失败：${result.error?.message || result.stderr || url}`);
  }
  const text = result.stdout;
  return {
    ok: true,
    status: 200,
    headers: { get: () => null },
    text: async () => text,
    json: async () => JSON.parse(text),
  };
}

function parseArgs(argv) {
  const args = { _: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith("--")) {
      args._.push(token);
      continue;
    }
    const key = token.slice(2);
    const next = argv[index + 1];
    if (next && !next.startsWith("--")) {
      args[key] = next;
      index += 1;
    } else {
      args[key] = true;
    }
  }
  return args;
}

function dataDir() {
  return process.env.CCFLASH_DATA_DIR
    || path.join(os.homedir(), ".hanako", "app-data", "ccflash-manager");
}

function buildEngine() {
  const rest = HanaRest.from({ dataDir: dataDir() });
  const home = rest.home || path.join(os.homedir(), ".hanako");
  const engine = new CcflashEngine({
    rest,
    dataDir: dataDir(),
    presetsDir: PRESETS_DIR,
    appVersion: JSON.parse(fs.readFileSync(VERSION_MAP, "utf8")).appVersion,
    versionMapPath: VERSION_MAP,
    hanaHome: home,
    modelMode: async ({ agentId, follow, model }) => {
      const configPath = path.join(home, "agents", agentId, "config.yaml");
      if (follow) return setFollowDefault(configPath);
      return setPinnedModel(configPath, model);
    },
  });
  return { engine, rest, home };
}

function printTable(rows, columns) {
  if (rows.length === 0) {
    console.log("（空）");
    return;
  }
  const widths = columns.map((column) => Math.max(
    column.title.length,
    ...rows.map((row) => String(row[column.key] ?? "").length),
  ));
  const line = (cells) => cells.map((cell, index) => String(cell ?? "").padEnd(widths[index])).join("  ");
  console.log(line(columns.map((column) => column.title)));
  console.log(line(widths.map((width) => "-".repeat(width))));
  for (const row of rows) console.log(line(columns.map((column) => row[column.key] ?? "")));
}

function parsePin(value) {
  const text = String(value || "");
  const slash = text.indexOf("/");
  if (slash <= 0 || slash === text.length - 1) {
    throw new Error("--pin 需要 provider/model-id，例如 magpie/group/deepseek-v4.1-flash");
  }
  return { provider: text.slice(0, slash), id: text.slice(slash + 1) };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const command = args._[0] || "status";
  const json = Boolean(args.json);
  const { engine } = buildEngine();

  if (command === "status" || command === "list") {
    const state = await engine.state();
    if (json) return console.log(JSON.stringify(state, null, 2));
    console.log(`CC-Flash 底板 v${state.appVersion}`);
    console.log(`上游适配：${state.upstream.adapted?.tag || "未记录"}  最新：${state.upstream.latest?.tag || "未检查"}  状态：${state.upstream.needsManual ? "内容已同步，机制待人工" : state.upstream.behind === true ? "有新版本" : state.upstream.behind === false ? "已对齐" : "未检查"}`);
    console.log("");
    printTable(state.agents.map((agent) => ({
      ...agent,
      modelText: agent.model ? `${agent.model.provider}/${agent.model.id}` : "跟随默认",
      currentText: agent.isCurrent ? "是" : "",
    })), [
      { key: "id", title: "ID" },
      { key: "name", title: "名称" },
      { key: "yuan", title: "yuan" },
      { key: "preset", title: "底板" },
      { key: "modelText", title: "模型" },
      { key: "currentText", title: "当前" },
    ]);
    return;
  }

  if (command === "install") {
  if (!args.preset) throw new Error("install 需要 --preset standard|ptc|minimal");
    const result = await engine.install({
      preset: args.preset,
      name: args.name || null,
      modelFollow: !args["no-model-follow"],
      skills: args.skills || "all",
    });
    if (json) return console.log(JSON.stringify(result, null, 2));
    console.log(`已创建 ${result.agent.name}（${result.agent.id}）`);
    console.log(`底板：${result.agent.preset}  技能：${result.enabledSkills.length} 个  可选工具：${result.toolsDisabled.join(", ") || "全开"}`);
    console.log(`模型：${result.modelFollow ? "跟随当前默认" : "沿用创建时模型"}`);
    return;
  }

  if (command === "catalog") {
    const data = await engine.catalog();
    if (json) return console.log(JSON.stringify(data, null, 2));
    console.log(`技能目录来源：${data.sourceAgent?.name || "无"}（${data.skills.length} 个）`);
    console.log(`模型：${data.models.length} 个；当前 ${data.currentModel?.provider || "?"}/${data.currentModel?.id || "?"}`);
    return;
  }

  if (command === "preview") {
    if (!args.agent || !args.preset) throw new Error("preview 需要 --agent 和 --preset");
    const result = await engine.preview({
      agentId: args.agent,
      preset: args.preset,
      mode: args.mode || "overlay",
    });
    if (json) return console.log(JSON.stringify(result, null, 2));
    console.log(`变更：${result.changed ? "有" : "无"}  新增行：${result.added.length}  删除行：${result.removed.length}`);
    for (const line of result.added) console.log(`+ ${line}`);
    for (const line of result.removed) console.log(`- ${line}`);
    return;
  }

  if (command === "apply") {
    if (!args.agent || !args.preset) throw new Error("apply 需要 --agent 和 --preset");
    const result = await engine.apply({
      agentId: args.agent,
      preset: args.preset,
      mode: args.mode || "overlay",
      syncConfig: Boolean(args["sync-config"]),
      skills: args.skills === "all" ? "all" : args.skills ? String(args.skills).split(",") : null,
      tools: args.tools ? String(args.tools).split(",").filter(Boolean) : null,
      model: args.model || null,
    });
    if (json) return console.log(JSON.stringify(result, null, 2));
    console.log(`${result.changed ? "已更新" : "无需更新"} ${result.agentId}（${result.preset}）`);
    console.log(`备份：${result.backupDir}`);
    return;
  }

  if (command === "revert") {
    if (!args.agent) throw new Error("revert 需要 --agent");
    const result = await engine.revert({
      agentId: args.agent,
      restoreConfig: Boolean(args["restore-config"]),
    });
    if (json) return console.log(JSON.stringify(result, null, 2));
    console.log(result.changed ? `已撤销 ${result.agentId} 的校准段` : `${result.agentId} 没有校准段`);
    return;
  }

  if (command === "upgrade") {
    const result = await engine.upgrade();
    if (json) return console.log(JSON.stringify(result, null, 2));
    console.log(`已重放 ${result.updated} 个角色`);
    for (const item of result.results) {
      console.log(`${item.agentId}  ${item.preset}  ${item.changed ? "已更新" : "无变化"}`);
    }
    return;
  }

  if (command === "model") {
    if (!args.agent) throw new Error("model 需要 --agent");
    const { rest, home } = buildEngine();
    const configPath = path.join(rest.home || home, "agents", args.agent, "config.yaml");
    if (args.follow) {
      const result = setFollowDefault(configPath);
      return console.log(result.changed ? "已改为跟随当前默认模型" : "已经是跟随状态");
    }
    if (args.pin) {
      const model = parsePin(args.pin);
      setPinnedModel(configPath, model);
      return console.log(`已锁定模型：${model.provider}/${model.id}`);
    }
    throw new Error("model 需要 --follow 或 --pin provider/model-id");
  }

  if (command === "upstream") {
    const action = args._[1] || "check";
    if (action === "check") {
      const result = await engine.upstreamCheck({ fetchImpl: curlFetch });
      if (json) return console.log(JSON.stringify(result, null, 2));
      console.log(`本版适配：${result.adapted?.tag || "未记录"}（${result.adapted?.commit?.slice(0, 8) || "?"}）`);
      console.log(`上游最新：${result.latest?.tag || "?"}（${result.latest?.commit?.slice(0, 8) || "?"}）`);
      console.log(result.needsManual ? "状态：内容已同步，工具/机制需人工适配" : result.behind ? "状态：有新版本，需要适配" : "状态：已对齐");
      return;
    }
    if (action === "fetch") {
      const result = await engine.upstreamFetch({ ref: args.ref || null, fetchImpl: curlFetch });
      if (json) return console.log(JSON.stringify(result, null, 2));
      console.log(`已抓取 ${result.ref} 到 ${result.dir}`);
      if (result.diff) console.log(JSON.stringify(result.diff, null, 2));
      return;
    }
    if (action === "sync") {
      const result = await engine.upstreamSync({ replay: !args["no-replay"], fetchImpl: curlFetch });
      if (json) return console.log(JSON.stringify(result, null, 2));
      console.log(`已同步 ${result.ref}：${result.changedRules} 条规则变更，重放 ${result.replayed} 个角色`);
      if (result.needsManual) console.log("工具或运行机制有变化：内容已覆盖，配置需人工适配。");
      if (result.replayError) console.log(`角色重放失败：${result.replayError}`);
      return;
    }
    throw new Error(`未知 upstream 动作：${action}`);
  }

  if (command === "help" || args.help) {
    console.log(`用法：
  ccflash status
  ccflash catalog
ccflash install --preset standard|ptc|minimal [--name 名称] [--skills all|none|a,b] [--no-model-follow]
ccflash preview --agent <id> --preset standard|ptc|minimal [--mode overlay|replace]
ccflash apply --agent <id> --preset standard|ptc|minimal [--mode overlay|replace] [--sync-config]
  ccflash revert --agent <id> [--restore-config]
  ccflash model --agent <id> (--follow | --pin provider/model-id)
  ccflash upgrade
  ccflash upstream check|fetch|sync [--ref v1.0.2] [--no-replay]
所有命令都支持 --json。`);
    return;
  }

  throw new Error(`未知命令：${command}`);
}

main().catch((error) => {
  console.error(error?.message || error);
  process.exitCode = 1;
});
