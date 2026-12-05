import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  applyOverlay,
  buildBlock,
  findMarkers,
  loadPresets,
  replaceAgents,
  shortDiff,
  stripCalibration,
} from "../ccflash-manager/lib/presets.mjs";
import { setFollowDefault, setPinnedModel } from "../ccflash-manager/lib/model-mode.mjs";
import { buildUpstreamAgents, checkUpstream, compareSummaries } from "../ccflash-manager/lib/upstream.mjs";
import { CcflashEngine } from "../ccflash-manager/lib/engine.mjs";

const preset = {
  id: "standard",
  agents: "# 人格定义\n\n- 先看事实。",
};
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PRESETS = path.join(ROOT, "ccflash-manager", "presets");

test("overlay 保留原人格，且重复应用只替换标记段", () => {
  const original = "# 我原来的角色\n\n- 只写自己的设定。\n";
  const once = applyOverlay(original, preset, "0.1.0");
  const twice = applyOverlay(once, preset, "0.1.0");
  assert.ok(once.startsWith("# 我原来的角色"));
  assert.equal((twice.match(/ccflash:standard:begin/g) || []).length, 1);
  assert.equal(findMarkers(twice).length, 1);
  assert.equal(stripCalibration(twice).trim(), original.trim());
});

test("buildBlock 带版本，替换底板时旧标记被清掉", () => {
  const minimal = { id: "minimal", agents: "# 轻量\n\n- 短。" };
  const start = applyOverlay("# 原角色\n", preset, "0.1.0");
  const switched = applyOverlay(start, minimal, "0.2.0");
  assert.match(buildBlock(minimal, "0.2.0"), /ccflash:minimal:begin v0\.2\.0/);
  assert.equal((switched.match(/ccflash:standard:begin/g) || []).length, 0);
  assert.equal((switched.match(/ccflash:minimal:begin/g) || []).length, 1);
});

test("PTC 标记可识别，且切换到底板时旧标记被清掉", () => {
  const ptc = { id: "ptc", agents: "# PTC\n\n- 批量。" };
  const start = applyOverlay("# 原角色\n", preset, "0.1.0");
  const switched = applyOverlay(start, ptc, "0.1.0");
  assert.equal(findMarkers(switched)[0].preset, "ptc");
  assert.equal((switched.match(/ccflash:standard:begin/g) || []).length, 0);
  assert.equal((switched.match(/ccflash:ptc:begin/g) || []).length, 1);
});

test("标记段记录补充与覆盖方式", () => {
  const overlay = buildBlock(preset, "0.1.0", "overlay");
  const replace = buildBlock(preset, "0.1.0", "replace");
  assert.match(overlay, /mode=overlay/);
  assert.match(replace, /mode=replace/);
  assert.equal(findMarkers(overlay)[0].mode, "overlay");
  assert.equal(findMarkers(replace)[0].mode, "replace");
});

test("shortDiff 能分辨新增与移除", () => {
  const diff = shortDiff("a\nb\nc", "a\nc\nd");
  assert.deepEqual(diff.added, ["d"]);
  assert.deepEqual(diff.removed, ["b"]);
});

test("覆盖模式替换原提示词", () => {
  const original = "# 原角色\n\n- 只写自己的设定。\n";
  const replaced = replaceAgents(original, preset, "0.1.0");
  assert.equal(findMarkers(replaced).length, 1);
  assert.doesNotMatch(replaced, /只写自己的设定/);
  assert.match(replaced, /ccflash:standard:begin v0\.1\.0/);
});

test("deleteAgent 拒绝主角色，当前角色可删并返回接管角色", async () => {
  const rest = fakeRest({
    listAgents: async () => ({
      agents: [
        { id: "primary", name: "主角色", isCurrent: false, isPrimary: true },
        { id: "current", name: "当前", isCurrent: true, isPrimary: false },
        { id: "old", name: "旧角色", isCurrent: false, isPrimary: false },
      ],
    }),
    getAgentsMd: async () => ({ content: "# 旧角色\n" }),
    getIdentity: async () => ({ content: "# 旧角色" }),
    getConfig: async () => ({ models: {} }),
    deleteAgent: async (id) => {
      rest.calls.push(["delete", id]);
      return { ok: true, replacementAgentId: id === "current" ? "old" : null };
    },
  });
  const engine = new CcflashEngine({
    rest,
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), "ccflash-delete-")),
    presetsDir: PRESETS,
  });
  await assert.rejects(() => engine.deleteAgent({ agentId: "primary" }), /主角色/);
  const current = await engine.deleteAgent({ agentId: "current" });
  assert.equal(current.replacementAgentId, "old");
  const result = await engine.deleteAgent({ agentId: "old" });
  assert.ok(result.backupDir);
  assert.ok(rest.calls.some((call) => call[0] === "delete" && call[1] === "old"));
});

test("模型跟随会移除 models.chat，锁定会写回", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ccflash-model-"));
  const agentDir = path.join(dir, "agents", "demo");
  fs.mkdirSync(agentDir, { recursive: true });
  const file = path.join(agentDir, "config.yaml");
  fs.writeFileSync(file, [
    "models:",
    "  chat:",
    "    id: group/deepseek-v4.1-flash",
    "    provider: magpie",
    '  utility: ""',
    "",
  ].join("\n"), "utf8");
  const follow = setFollowDefault(file);
  assert.equal(follow.changed, true);
  assert.doesNotMatch(fs.readFileSync(file, "utf8"), /chat:/);
  setPinnedModel(file, { id: "group/deepseek-v4.1-flash", provider: "magpie" });
  assert.match(fs.readFileSync(file, "utf8"), /chat:\n {4}id: group\/deepseek-v4\.1-flash/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("上游摘要能算出工具增删与人格长度差", () => {
  const previous = {
    tools: { standard: ["a", "b"], ptc: ["a", "b"], minimal: ["a"] },
    personas: {
      standard: { prefixChars: 10, suffixChars: 5 },
      ptc: { prefixChars: 10, suffixChars: 8 },
      minimal: { prefixChars: 3, suffixChars: 2 },
    },
  };
  const next = {
    tools: { standard: ["b", "c"], ptc: ["a", "c"], minimal: ["a", "d"] },
    personas: {
      standard: { prefixChars: 12, suffixChars: 5 },
      ptc: { prefixChars: 10, suffixChars: 9 },
      minimal: { prefixChars: 3, suffixChars: 4 },
    },
  };
  const diff = compareSummaries(previous, next);
  assert.deepEqual(diff.standard.toolsAdded, ["c"]);
  assert.deepEqual(diff.standard.toolsRemoved, ["a"]);
  assert.equal(diff.standard.prefixDelta, 2);
  assert.deepEqual(diff.ptc.toolsAdded, ["c"]);
  assert.deepEqual(diff.ptc.toolsRemoved, ["b"]);
  assert.equal(diff.ptc.suffixDelta, 1);
  assert.deepEqual(diff.minimal.toolsAdded, ["d"]);
  assert.equal(diff.minimal.suffixDelta, 2);
});

test("checkUpstream 在 API 限流时用 releases atom 取 tag", async () => {
  const fetchImpl = async (url) => {
    if (url.includes("api.github.com") && url.includes("/releases/latest")) {
      return new Response("rate limit", { status: 403 });
    }
    if (url.includes("github.com") && url.includes("/releases/latest")) {
      return new Response("nope", { status: 403 });
    }
    if (url.includes("/releases.atom")) {
      return new Response(
        "<feed><entry><title>CC-Flash v1.0.4</title><updated>2026-12-06T00:00:00Z</updated></entry></feed>",
        { status: 200 },
      );
    }
    if (url.includes("/commits/main")) {
      return new Response(JSON.stringify({
        sha: "b".repeat(40),
        commit: { committer: { date: "2026-12-06T00:00:00Z" } },
      }), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  };
  const result = await checkUpstream({ fetchImpl });
  assert.equal(result.tag, "v1.0.4");
  assert.equal(result.commit, "b".repeat(40));
});

function fakeRest(overrides = {}) {
  const calls = [];
  const rest = {
    calls,
    listAgents: async () => ({ agents: [] }),
    createAgent: async (body) => { calls.push(["create", body]); return { ok: true }; },
    setIdentity: async (id, content) => { calls.push(["identity", id, content.length]); },
    setAgentsMd: async (id, content) => { calls.push(["agents", id, content]); },
    setPublicAgentsMd: async (id, content) => { calls.push(["public", id, content.length]); },
    getSkills: async () => [{ name: "a" }, { name: "b" }],
    setSkills: async (id, names) => { calls.push(["skills", names]); },
    updateConfig: async (id, partial) => { calls.push(["config", partial]); },
    getConfig: async () => ({ tools: { disabled: [] }, models: {} }),
    getIdentity: async () => ({ content: "" }),
    deleteAgent: async (id) => { calls.push(["delete", id]); },
    ...overrides,
  };
  return rest;
}

test("install 支持自定义名称、yuan、技能、工具与锁定模型", async () => {
  const rest = fakeRest();
  const modelCalls = [];
  const engine = new CcflashEngine({
    rest,
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), "ccflash-install-")),
    presetsDir: PRESETS,
    hanaHome: os.tmpdir(),
    appVersion: "0.1.0",
    modelMode: async (options) => { modelCalls.push(options); },
  });
  const result = await engine.install({
    preset: "minimal",
    name: "测试角色",
    yuan: "ming",
    skills: ["a"],
    tools: ["browser"],
    modelFollow: false,
    model: { provider: "p", id: "m" },
  });
  assert.equal(result.agent.yuan, "ming");
  assert.deepEqual(rest.calls.find((call) => call[0] === "create")[1], {
    name: "测试角色",
    id: "ccflash-minimal",
    yuan: "ming",
  });
  assert.deepEqual(rest.calls.find((call) => call[0] === "skills")[1], ["a"]);
  assert.deepEqual(rest.calls.find((call) => call[0] === "config")[1], { tools: { disabled: ["browser"] } });
  assert.ok(rest.calls.some((call) => call[0] === "config" && call[1]?.tool_call_mode === "minimal"));
  assert.equal(modelCalls[0].follow, false);
  assert.deepEqual(modelCalls[0].model, { provider: "p", id: "m" });
});

test("install 会跳过当前 Hana 不支持的可选工具", async () => {
  let attempt = 0;
  const rest = fakeRest({
    updateConfig: async (id, partial) => {
      attempt += 1;
      if (attempt === 1) {
        throw new Error("Invalid tool names in tools.disabled: beautify. Only optional tools can be disabled.");
      }
      rest.calls.push(["config", partial]);
    },
  });
  const engine = new CcflashEngine({
    rest,
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), "ccflash-install-")),
    presetsDir: PRESETS,
    hanaHome: os.tmpdir(),
    appVersion: "0.1.0",
  });
  const result = await engine.install({ preset: "minimal", modelFollow: false });
  assert.deepEqual(result.toolsDisabled, ["automation", "browser", "office", "session", "update_settings", "workflow"]);
});

test("state 默认命中缓存，force 或角色变化才重读", async () => {
  let identity = "A";
  let reads = 0;
  const rest = fakeRest({
    listAgents: async () => ({
      agents: [{
        id: "demo",
        name: "Demo",
        yuan: "hanako",
        identity,
        chatModel: null,
        plugin: { visibility: "public" },
      }],
    }),
    getAgentsMd: async () => {
      reads += 1;
      return { content: "" };
    },
  });
  const engine = new CcflashEngine({
    rest,
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), "ccflash-cache-")),
    presetsDir: PRESETS,
  });
  const first = await engine.state();
  const second = await engine.state();
  assert.equal(first.cached, false);
  assert.equal(second.cached, true);
  assert.equal(first.upstream.synced, false);
  assert.equal(reads, 1);

  const forced = await engine.state({ force: true });
  assert.equal(forced.cached, false);
  assert.equal(reads, 2);

  identity = "B";
  const changed = await engine.state();
  assert.equal(changed.cached, false);
  assert.equal(reads, 3);
});

function indented(text) {
  return String(text).split("\n").map((line) => `      ${line}`).join("\n");
}

function yamlFromBase(base, extra = "") {
  const tools = base.tools.map((id) => `- id: ${id}\n  name: test`).join("\n");
  return [
    "- id: persona",
    "  name: '@deepseek-ai/dsh-persona'",
    "  config:",
    "    includeRuntimeContext: true",
    "    prefix: |-",
    indented(`${base.prefix}\n${extra}`),
    "    suffix: |-",
    indented(base.suffix),
    "",
    tools,
    "",
  ].join("\n");
}

function githubFetch(files) {
  return async (url) => {
    if (url.includes("/releases/latest")) {
      return new Response(JSON.stringify({
        tag_name: "v1.0.4",
        name: "v1.0.4",
        published_at: "2026-12-05T10:00:00Z",
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url.includes("/commits/main")) {
      return new Response(JSON.stringify({
        sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        commit: { committer: { date: "2026-12-05T10:00:00Z" } },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    const relative = url.split("/v1.0.4/")[1] || url.split("/main/")[1];
    if (relative && files[relative] !== undefined) {
      return new Response(files[relative], { status: 200 });
    }
    return new Response("not found", { status: 404 });
  };
}

test("upstreamSync 用上游整段覆盖本地规则，并重放时保留原提示词", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ccflash-sync-"));
  const presetsDir = path.join(dataDir, "presets-src");
  fs.cpSync(PRESETS, presetsDir, { recursive: true });
  for (const id of ["standard", "ptc", "minimal"]) {
    const file = path.join(presetsDir, id, "upstream-base.json");
    const base = JSON.parse(fs.readFileSync(file, "utf8"));
    base.hashes = { agent: null, preset: null, cordis: null };
    fs.writeFileSync(file, `${JSON.stringify(base, null, 2)}\n`, "utf8");
  }
  const standardBase = JSON.parse(fs.readFileSync(path.join(presetsDir, "standard", "upstream-base.json"), "utf8"));
  const ptcBase = JSON.parse(fs.readFileSync(path.join(presetsDir, "ptc", "upstream-base.json"), "utf8"));
  const minimalBase = JSON.parse(fs.readFileSync(path.join(presetsDir, "minimal", "upstream-base.json"), "utf8"));
  const files = {
    "README.md": "changed",
    "cordis.patch.yml": "changed",
    "presets/gemini-ccflash/agent.cordis.yml": yamlFromBase(standardBase, "- Upstream new rule: cite evidence first."),
    "presets/gemini-ccflash/preset.yml": "name: Standard\n",
    "presets/gemini-ccflash-ptc/agent.cordis.yml": yamlFromBase(ptcBase, "- Upstream PTC rule: batch reads."),
    "presets/gemini-ccflash-ptc/preset.yml": "name: PTC\n",
    "presets/gemini-ccflash-minimal/agent.cordis.yml": yamlFromBase(minimalBase, "- Upstream new rule: keep it short."),
    "presets/gemini-ccflash-minimal/preset.yml": "name: Minimal\n",
  };
  let agentText = [
    "# 原角色",
    "",
    "<!-- ccflash:standard:begin v0.0.1 -->",
    "# 旧规则",
    "- 旧中文规则。",
    "<!-- ccflash:standard:end -->",
    "",
  ].join("\n");
  const rest = fakeRest({
    listAgents: async () => ({
      agents: [{ id: "demo", name: "Demo", yuan: "hanako", isPrimary: false }],
    }),
    getAgentsMd: async () => ({ content: agentText }),
    setAgentsMd: async (id, content) => {
      agentText = content;
      rest.calls.push(["agents", id, content]);
    },
    getIdentity: async () => ({ content: "# CC-Flash 旧" }),
    getSkills: async () => [],
  });
  const engine = new CcflashEngine({
    rest,
    dataDir: path.join(dataDir, "app-data"),
    presetsDir,
    versionMapPath: path.join(ROOT, "ccflash-manager", "version-map.json"),
    appVersion: "0.0.1",
  });
  const result = await engine.upstreamSync({ fetchImpl: githubFetch(files), replay: true });
  assert.equal(result.needsManual, false);
  assert.equal(result.replayed, 1);
  assert.ok(result.changedRules > 0);
  assert.ok(agentText.startsWith("# 原角色"));
  assert.match(agentText, /Upstream new rule: cite evidence first\./);
  assert.doesNotMatch(agentText, /旧中文规则/);
  assert.doesNotMatch(agentText, /目标锚定/);
  assert.equal((agentText.match(/ccflash:standard:begin/g) || []).length, 1);
  const ptcAgents = fs.readFileSync(path.join(dataDir, "app-data", "presets", "ptc", "AGENTS.md"), "utf8");
  assert.match(ptcAgents, /PTC \/ codemode/);
  assert.doesNotMatch(ptcAgents, /run_code/);
  assert.match(ptcAgents, /Upstream PTC rule: batch reads\./);
  assert.doesNotMatch(ptcAgents, /tools\.(联网搜索|待办|子代理)/);
  assert.equal(engine.preset("ptc").upstreamRecord?.ref, "v1.0.4");
});

test("upstreamSync 网络失败时自动用本地基线重建覆盖层，不改角色", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ccflash-offline-"));
  const presetsDir = path.join(dataDir, "presets-src");
  fs.cpSync(PRESETS, presetsDir, { recursive: true });
  let agentText = [
    "# 原角色",
    "",
    "<!-- ccflash:standard:begin v0.0.1 mode=overlay -->",
    "# 旧底板",
    "<!-- ccflash:standard:end -->",
    "",
  ].join("\n");
  const rest = fakeRest({
    listAgents: async () => ({
      agents: [{ id: "demo", name: "Demo", yuan: "hanako", isPrimary: false }],
    }),
    getAgentsMd: async () => ({ content: agentText }),
    setAgentsMd: async (id, content) => {
      agentText = content;
      rest.calls.push(["agents", id, content]);
    },
    getIdentity: async () => ({ content: "# CC-Flash 旧" }),
    getSkills: async () => [],
  });
  const engine = new CcflashEngine({
    rest,
    dataDir: path.join(dataDir, "app-data"),
    presetsDir,
    versionMapPath: path.join(ROOT, "ccflash-manager", "version-map.json"),
    appVersion: "0.0.1",
  });
  const result = await engine.upstreamSync({
    fetchImpl: async () => {
      throw new Error("Connection was reset");
    },
    replay: true,
  });
  assert.equal(result.ok, true);
  assert.equal(result.offlineFallback, true);
  assert.equal(result.rebuilt, true);
  assert.match(result.networkError, /Connection was reset/);
  assert.equal(result.replayed, 0);
  assert.equal(agentText.includes("旧底板"), true);
  assert.equal((agentText.match(/ccflash:standard:begin/g) || []).length, 1);
  const overlay = fs.readFileSync(path.join(dataDir, "app-data", "presets", "standard", "AGENTS.md"), "utf8");
  assert.match(overlay, /Hana/);
  const state = await engine.state({ force: true });
  assert.equal(state.upstream.synced, true);
  assert.equal(state.upstream.offlineFallback, true);
});

test("upstreamSync 网络失败但覆盖层已有效时，不持久化离线状态", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ccflash-offline-ok-"));
  const presetsDir = path.join(dataDir, "presets-src");
  fs.cpSync(PRESETS, presetsDir, { recursive: true });
  const rest = fakeRest({
    listAgents: async () => ({
      agents: [{ id: "demo", name: "Demo", yuan: "hanako", isPrimary: false }],
    }),
    getAgentsMd: async () => ({ content: "# Demo\n" }),
    getSkills: async () => [],
  });
  const engine = new CcflashEngine({
    rest,
    dataDir: path.join(dataDir, "app-data"),
    presetsDir,
    versionMapPath: path.join(ROOT, "ccflash-manager", "version-map.json"),
    appVersion: "0.0.1",
  });
  const seeded = await engine.rebuildFromBase({ reason: "seed" });
  assert.equal(seeded.rebuilt, true);
  const result = await engine.upstreamSync({
    fetchImpl: async () => {
      throw new Error("Connection was reset");
    },
  });
  assert.equal(result.offlineFallback, true);
  assert.equal(result.rebuilt, false);
  const state = await engine.state({ force: true });
  assert.equal(state.upstream.synced, true);
  assert.equal(state.upstream.offlineFallback, false);
});

test("upgrade 按标记的覆盖方式重建，不会把覆盖角色改成补充", async () => {
  let agentText = [
    "# 用户在覆盖角色上后来加的内容",
    "",
    "<!-- ccflash:standard:begin v0.0.1 mode=replace -->",
    "# 旧底板",
    "<!-- ccflash:standard:end -->",
    "",
  ].join("\n");
  const rest = fakeRest({
    listAgents: async () => ({
      agents: [{ id: "demo", name: "Demo", yuan: "hanako", isPrimary: false }],
    }),
    getAgentsMd: async () => ({ content: agentText }),
    setAgentsMd: async (id, content) => {
      agentText = content;
      rest.calls.push(["agents", id, content]);
    },
    getIdentity: async () => ({ content: "# CC-Flash 旧" }),
    getSkills: async () => [],
  });
  const engine = new CcflashEngine({
    rest,
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), "ccflash-upgrade-")),
    presetsDir: PRESETS,
  });
  const result = await engine.upgrade();
  assert.equal(result.updated, 1);
  assert.equal(result.results[0].mode, "replace");
  assert.doesNotMatch(agentText, /后来加的内容/);
  assert.match(agentText, /mode=replace/);
  assert.equal((agentText.match(/ccflash:standard:begin/g) || []).length, 1);
});

test("buildUpstreamAgents 会替换 DSH 专属工具名", () => {
  const text = buildUpstreamAgents({
    prefix: "You are a DeepSeek Harness partner. Use `ask_user_question` only when needed.",
    suffix: [
      "On Windows (`pwsh`): check exits.",
      "Use `subagent_fork` for broad work.",
      "- Deliverables & DSH introspection: register finished files with `present`; inspect with `cordis` and load `dsh-doc`.",
      "Ignore `cordis` in Hana.",
    ].join("\n"),
    ref: "v1.0.4",
    commit: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  });
  assert.match(text, /向用户提问/);
  assert.match(text, /shell/);
  assert.match(text, /Hana partner/);
  assert.match(text, /交付与 Hana 内省/);
  assert.doesNotMatch(text, /DeepSeek Harness|DSH introspection/);
  assert.doesNotMatch(text, /pwsh|subagent_fork|cordis|dsh-doc|run_code/);
});

test("三套底板都带 Hana 运行环境校准，PTC 不重复", () => {
  const loaded = loadPresets(PRESETS);
  assert.match(loaded.standard.agents, /## Hana 运行环境/);
  assert.match(loaded.ptc.agents, /## Hana 运行环境/);
  assert.equal((loaded.ptc.agents.match(/## Hana 运行环境/g) || []).length, 1);
  assert.match(loaded.minimal.agents, /## Hana 环境/);
  assert.doesNotMatch(loaded.standard.agents, /cordis|dsh-doc|run_code/);
});

test("buildUpstreamAgents 的 PTC 档案把 run_code 段换成 codemode", () => {
  const text = buildUpstreamAgents({
    prefix: "You are direct.",
    suffix: [
      "## Programmatic tool calling (`run_code`)",
      "- `run_code` is the ONLY directly callable tool.",
      "- Combine independent calls with `Promise.all`.",
      "",
      "## Verification",
      "- Two-strike rule: switch approach after two failures.",
    ].join("\n"),
    ref: "v1.0.4",
    commit: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    profile: "ptc",
  });
  assert.match(text, /PTC \/ codemode/);
  assert.match(text, /Promise\.allSettled/);
  assert.match(text, /Two-strike rule/);
  assert.doesNotMatch(text, /run_code|ONLY directly callable/);
});
