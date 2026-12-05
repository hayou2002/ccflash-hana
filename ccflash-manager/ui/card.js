import { hana } from "./assets/sdk.js";
import { createCardKit } from "./assets/hana-card.js";

const kit = createCardKit({
  route: "/api/apps/ccflash-manager/routes",
  hana,
  errorText: "无法连接 CC-Flash 底板服务",
});

let toastTimer = null;
const baseNotify = kit.notify.bind(kit);
kit.notify = (text, tone = "", timeout = 4200) => {
  baseNotify(text, tone, timeout);
  const toast = document.getElementById("toast");
  if (!toast) return;
  toast.hidden = !text;
  toast.textContent = text || "";
  toast.classList.remove("ok", "bad", "warn");
  if (tone) toast.classList.add(tone);
  clearTimeout(toastTimer);
  if (text) toastTimer = setTimeout(() => { toast.hidden = true; }, timeout);
};

const $ = (id) => document.getElementById(id);
let state = null;
let catalog = null;
let selectedPreset = "standard";
let nameTouched = false;
let activeTab = "create";
let confirmResolve = null;
let presetAgentId = null;
let presetDraft = "standard";

function askConfirm(text, title = "确认", danger = false) {
  return new Promise((resolve) => {
    confirmResolve = resolve;
    $("confirm-title").textContent = title;
    $("confirm-text").textContent = text;
    $("confirm-accept").classList.toggle("danger", danger);
    $("confirm-dialog").showModal();
  });
}

function settleConfirm(value) {
  $("confirm-dialog").close();
  if (!confirmResolve) return;
  const resolve = confirmResolve;
  confirmResolve = null;
  resolve(value);
}

function presetLabel(id) {
  if (id === "standard") return "标准";
  if (id === "ptc") return "PTC";
  if (id === "minimal") return "轻量";
  return "未应用";
}

function modelText(model) {
  return model ? `${model.provider}/${model.id}` : "跟随默认";
}

function currentPreset() {
  return state.presets.find((preset) => preset.id === selectedPreset) || state.presets[0];
}

function chosenModel() {
  const value = $("new-model").value;
  const split = value.indexOf("::");
  if (split < 0) return null;
  return { provider: value.slice(0, split), id: value.slice(split + 2) };
}

function renderTabs() {
  for (const tab of document.querySelectorAll("[data-tab]")) {
    const active = tab.dataset.tab === activeTab;
    tab.classList.toggle("active", active);
    tab.setAttribute("aria-selected", String(active));
  }
  for (const panel of document.querySelectorAll("[data-panel]")) {
    panel.hidden = panel.dataset.panel !== activeTab;
  }
}

function renderPresetSeg() {
  const root = $("preset-seg");
  root.replaceChildren();
  for (const preset of state.presets) {
    const button = kit.node("button", "cc-seg-btn", preset.displayName.replace("CC-Flash · ", ""));
    button.type = "button";
    button.role = "tab";
    button.classList.toggle("active", preset.id === selectedPreset);
    button.addEventListener("click", () => {
      selectedPreset = preset.id;
      if (!nameTouched) $("new-name").value = preset.displayName;
      renderPresetSeg();
      renderSummary();
    });
    root.append(button);
  }
  const preset = currentPreset();
  $("preset-desc").textContent = `${preset.description}（人格 ${preset.identityChars} 字，纪律 ${preset.agentsChars} 字）`;
}

function renderModels() {
  const select = $("new-model");
  select.replaceChildren();
  const models = catalog?.models || [];
  if (!catalog) {
    select.append(new Option("正在读取模型…", ""));
    $("model-hint").textContent = "";
    $("new-follow").checked = true;
    $("new-follow").disabled = true;
    select.disabled = true;
    return;
  }
  if (models.length === 0) {
    select.append(new Option("没有读取到模型目录", ""));
    $("model-hint").textContent = "当前只能跟随默认模型；需要锁定模型时请到 Hana 设置里选择。";
    $("new-follow").checked = true;
    $("new-follow").disabled = true;
    select.disabled = true;
    return;
  }
  const byProvider = new Map();
  for (const model of models) {
    if (!byProvider.has(model.provider)) byProvider.set(model.provider, []);
    byProvider.get(model.provider).push(model);
  }
  for (const [provider, items] of byProvider) {
    const group = document.createElement("optgroup");
    group.label = provider;
    for (const model of items) {
      group.append(new Option(`${model.name}${model.isCurrent ? "（当前）" : ""}`, `${model.provider}::${model.id}`));
    }
    select.append(group);
  }
  const current = models.find((model) => model.isCurrent);
  if (current) select.value = `${current.provider}::${current.id}`;
  $("model-hint").textContent = `共 ${models.length} 个模型；取消“跟随”后可指定。`;
  $("new-follow").disabled = false;
  select.disabled = $("new-follow").checked;
}

function renderSummary() {
  const preset = currentPreset();
  const name = $("new-name").value.trim() || preset.displayName;
  const skills = $("new-skills").checked
    ? (catalog ? `全部 ${catalog.skills?.length || 0} 个技能` : "全部技能（读取中）")
    : "不启用技能";
  const follow = $("new-follow").checked;
  const model = follow
    ? "跟随默认模型"
    : (chosenModel() ? `${chosenModel().provider}/${chosenModel().id}` : "未选择模型");
  $("create-summary").textContent = `将创建：${name} · ${preset.displayName} / ${skills} / ${model}`;
}

function agentRow(agent) {
  const row = kit.node("div", "cc-agent");
  const main = kit.node("div", "cc-agent-main");
  const name = kit.node("div", "cc-agent-name");
  name.append(kit.node("span", "", agent.name));
  if (agent.preset) name.append(kit.node("span", `cc-pill ${agent.preset}`, presetLabel(agent.preset)));
  if (agent.isCurrent) name.append(kit.node("span", "cc-pill", "当前"));
  const sub = kit.node("div", "cc-agent-sub", `${agent.id} · ${agent.yuan} · ${modelText(agent.model)}`);
  main.append(name, sub);

  const actions = kit.node("div", "cc-agent-actions");
  const presetButton = kit.node("button", "cc-btn", "套用");
  presetButton.type = "button";
  presetButton.dataset.action = "preset";
  presetButton.dataset.agent = agent.id;
  actions.append(presetButton);

  if (agent.preset) {
    const preview = kit.node("button", "cc-btn ghost", "预览");
    preview.type = "button";
    preview.dataset.action = "preview";
    preview.dataset.agent = agent.id;
    preview.dataset.preset = agent.preset;
    actions.append(preview);

    const revert = kit.node("button", "cc-btn danger", "撤销");
    revert.type = "button";
    revert.dataset.action = "revert";
    revert.dataset.agent = agent.id;
    actions.append(revert);
  }

  if (agent.model) {
    const follow = kit.node("button", "cc-btn ghost", "跟随默认");
    follow.type = "button";
    follow.dataset.action = "follow";
    follow.dataset.agent = agent.id;
    actions.append(follow);
  }

  if (!agent.isPrimary) {
    const remove = kit.node("button", "cc-btn danger", "删除");
    remove.type = "button";
    remove.dataset.action = "delete";
    remove.dataset.agent = agent.id;
    actions.append(remove);
  }

  for (const button of actions.querySelectorAll("button")) {
    button.addEventListener("click", () => handleAction(button));
  }

  row.append(main, actions);
  return row;
}

function renderGroup(root, agents, emptyText) {
  root.replaceChildren();
  if (agents.length === 0) {
    root.append(kit.node("div", "cc-empty", emptyText));
    return;
  }
  for (const agent of agents) root.append(agentRow(agent));
}

function renderAgents() {
  const calibrated = state.agents.filter((agent) => agent.preset);
  const others = state.agents.filter((agent) => !agent.preset);
  $("manage-count").textContent = state.agents.length;
  $("calibrated-count").textContent = `${calibrated.length} 个`;
  $("other-count").textContent = `${others.length} 个`;
  renderGroup($("calibrated-agents"), calibrated, "还没有用底板创建的角色。");
  renderGroup($("other-agents"), others, "没有其他角色。");
}

function renderUpstream() {
  const root = $("upstream");
  root.replaceChildren();
  const adapted = state.upstream.adapted;
  const latest = state.upstream.latest;
  const contentRef = state.upstream.contentRef;
  const synced = Boolean(state.upstream.synced || contentRef);
  const offlineFallback = Boolean(state.upstream.offlineFallback);
  const needsManual = Boolean(state.upstream.needsManual);
  const status = offlineFallback
    ? "网络不可用 · 本地基线"
    : !synced
      ? "本地基线 · 待同步上游"
      : needsManual
        ? "内容已同步 · 机制待适配"
        : state.upstream.behind === true
          ? "上游有新版本"
          : state.upstream.behind === false
            ? "已对齐"
            : "尚未检查";

  const row1 = kit.node("div", "cc-upstream-row");
  row1.append(kit.node("span", "", "本版适配"));
  row1.append(kit.node("strong", "", adapted ? `${adapted.tag || "commit"} · ${String(adapted.commit || "").slice(0, 8)}` : "未记录"));
  const row2 = kit.node("div", "cc-upstream-row");
  row2.append(kit.node("span", "", "上游最新"));
  row2.append(kit.node("strong", "", latest
    ? `${latest.tag || "main"} · ${String(latest.commit || "").slice(0, 8)}`
    : "点击检查"));
  const row3 = kit.node("div", "cc-upstream-row");
  row3.append(kit.node("span", "", "状态"));
  row3.append(kit.node("span", `cc-pill ${offlineFallback || !synced || needsManual || state.upstream.behind === true ? "minimal" : "standard"}`, status));

  const actions = kit.node("div", "cc-upstream-actions");
  const sync = kit.node("button", "cc-btn primary", "检查并更新");
  sync.type = "button";
  sync.dataset.action = "upstream-sync";
  const upgrade = kit.node("button", "cc-btn ghost", "仅重放角色");
  upgrade.type = "button";
  upgrade.dataset.action = "upgrade";
  actions.append(sync, upgrade);
  for (const button of actions.querySelectorAll("button")) {
    button.addEventListener("click", () => handleAction(button));
  }

  root.append(row1, row2, row3, actions);
  if (offlineFallback) {
    root.append(kit.node("div", "cc-muted", "上次检查 GitHub 失败，已用本地基线恢复底板；未确认上游最新版本。"));
  }
  if (!synced) {
    root.append(kit.node("div", "cc-muted", "当前使用安装包内的本地基线；点「检查并更新」同步上游完整规则。"));
  }
  if (contentRef && needsManual) {
    root.append(kit.node("div", "cc-muted", `内容已同步到 ${contentRef.tag || String(contentRef.commit || "").slice(0, 8)}；工具或运行机制有变化，本次未自动应用。`));
  }
  if (state.upstream.changedRules > 0) {
    root.append(kit.node("div", "cc-muted", `本次同步了 ${state.upstream.changedRules} 条上游规则变更。`));
  }
  if (state.upstream.checkedAt) {
    root.append(kit.node("div", "cc-muted", `上次检查：${kit.displayDate(state.upstream.checkedAt)}`));
  }
  root.append(kit.node("div", "cc-muted", "自动更新人格与纪律；工具/机制变化只标记，不改本机配置。"));
}

function render() {
  $("version-line").textContent = `v${state.appVersion} · ${state.agents.length} 个角色 · ${state.presets.length} 套底板`;
  $("foot-version").textContent = state.appVersion;
  if (!$("new-name").value) $("new-name").value = currentPreset().displayName;
  renderTabs();
  renderPresetSeg();
  renderModels();
  renderSummary();
  renderAgents();
  renderUpstream();
}

async function load(force = false) {
  const statePromise = kit.get(force ? "/state?force=1" : "/state");
  const catalogPromise = kit.get(force ? "/catalog?force=1" : "/catalog").catch(() => null);
  state = await statePromise;
  render();
  const nextCatalog = await catalogPromise;
  if (nextCatalog) {
    catalog = nextCatalog;
    render();
  }
}

function showDiff(preview) {
  $("diff-title").textContent = `${presetLabel(preview.preset)}底板 · ${preview.changed ? "有变更" : "无变更"}`;
  $("diff-meta").textContent = `新增 ${preview.added.length} 行，移除 ${preview.removed.length} 行；应用前会自动备份。`;
  const body = $("diff-body");
  body.replaceChildren();
  for (const line of preview.removed) body.append(kit.node("div", "del", `- ${line}`));
  for (const line of preview.added) body.append(kit.node("div", "add", `+ ${line}`));
  if (preview.removed.length === 0 && preview.added.length === 0) {
    body.append(kit.node("div", "ctx", "没有差异。"));
  }
  $("diff-dialog").showModal();
}

function openPresetDialog(agentId) {
  const agent = state.agents.find((item) => item.id === agentId);
  if (!agent) return;
  presetAgentId = agentId;
  presetDraft = agent.preset || selectedPreset || "standard";
  $("preset-title").textContent = "套用底板";
  $("preset-meta").textContent = `${agent.name} · 当前：${presetLabel(agent.preset)}`;
  const mode = document.querySelector('input[name="apply-mode"][value="overlay"]');
  if (mode) mode.checked = true;
  renderPresetChoices(agent);
  $("preset-dialog").showModal();
}

function renderPresetChoices(agent) {
  const root = $("preset-choices");
  root.replaceChildren();
  for (const preset of state.presets) {
    const current = preset.id === agent.preset;
    const selected = preset.id === presetDraft;
    const choice = kit.node("button", "cc-preset-choice");
    choice.type = "button";
    choice.dataset.current = String(current);
    choice.dataset.selected = String(selected);

    const head = kit.node("span", "cc-preset-choice-head");
    head.append(kit.node("strong", "", preset.displayName));
    head.append(kit.node("span", "cc-preset-choice-tag", current ? "当前" : selected ? "已选" : "可选"));
    const desc = kit.node("span", "cc-preset-choice-desc", preset.description);
    const meta = kit.node(
      "span",
      "cc-preset-choice-meta",
      current ? "已应用；再次套用可更新到本机最新底板" : `人格 ${preset.identityChars} 字 · 纪律 ${preset.agentsChars} 字`,
    );
    choice.append(head, desc, meta);
    choice.addEventListener("click", () => {
      presetDraft = preset.id;
      renderPresetChoices(agent);
    });
    root.append(choice);
  }
}

async function applyPreset(agentId, preset, mode) {
  const button = $("preset-apply");
  kit.setBusy(button, true);
  try {
    const result = await kit.post("/apply", { agentId, preset, mode });
    $("preset-dialog").close();
    const verb = mode === "replace" ? "已覆盖为" : "已在原提示词后补充";
    kit.notify(result.changed ? `${verb}${presetLabel(preset)}底板` : "内容没有变化", "ok", 5000);
    await load();
  } catch (error) {
    kit.notify(error?.message || String(error), "bad", 6000);
  } finally {
    kit.setBusy(button, false);
  }
}

async function run(button, work, successText = "完成") {
  kit.setBusy(button, true);
  try {
    await work();
    if (successText) kit.notify(successText, "ok");
  } catch (error) {
    kit.notify(error?.message || String(error), "bad", 6000);
  } finally {
    kit.setBusy(button, false);
  }
}

$("new-name").addEventListener("input", () => {
  nameTouched = $("new-name").value.trim().length > 0;
  renderSummary();
});
$("new-skills").addEventListener("change", renderSummary);
$("new-follow").addEventListener("change", () => {
  $("new-model").disabled = $("new-follow").checked;
  renderSummary();
});
$("new-model").addEventListener("change", renderSummary);

document.addEventListener("click", (event) => {
  const tab = event.target.closest("[data-tab]");
  if (!tab) return;
  activeTab = tab.dataset.tab;
  renderTabs();
});

async function handleAction(button) {
  const action = button.dataset.action;
  const agent = button.dataset.agent;
  const preset = button.dataset.preset;

  if (action === "preset") {
    openPresetDialog(agent);
    return;
  }

  if (action === "preview") {
    await run(button, async () => {
      const preview = await kit.post("/preview", { agentId: agent, preset });
      showDiff(preview);
    });
    return;
  }

  if (action === "revert") {
    if (!(await askConfirm("撤销这个角色上的 CC-Flash 校准段？原有内容会保留，并先做备份。", "撤销校准段", true))) return;
    await run(button, async () => {
      await kit.post("/revert", { agentId: agent });
      await load();
    });
    return;
  }

  if (action === "delete") {
    const target = state.agents.find((item) => item.id === agent);
    if (!(await askConfirm(`删除角色「${target?.name || agent}」？会先备份人格和配置，然后从 Hana 移除${target?.isCurrent ? "；Hana 会自动切换到其他角色" : ""}。`, "删除角色", true))) return;
    await run(button, async () => {
      const result = await kit.post("/delete", { agentId: agent });
      kit.notify(result.replacementAgentId
        ? `已删除；Hana 已切换到 ${result.replacementAgentId}`
        : `已删除；备份在 ${result.backupDir}`, "ok", 8000);
      await load();
    }, null);
    return;
  }

  if (action === "follow") {
    await run(button, async () => {
      await kit.post("/model", { agentId: agent, follow: true });
      kit.notify("已改为跟随当前默认模型；切换角色后生效", "ok", 6000);
      await load();
    }, null);
    return;
  }

  if (action === "upstream-check") {
    await run(button, async () => {
      const result = await kit.post("/upstream/check", {});
      kit.notify(
        result.needsManual
          ? "内容已同步；工具/机制待人工适配"
          : result.behind
            ? "上游有新版本，需要适配"
            : "已对齐",
        result.needsManual || result.behind ? "warn" : "ok",
        6000,
      );
      await load();
    }, null);
    return;
  }

  if (action === "upstream-sync") {
    if (!(await askConfirm("检查上游并用最新规则覆盖三套底板，然后自动更新所有带 CC-Flash 标记的角色？补充过的角色会保留上半部分原提示词，只替换旧底板段；覆盖过的角色直接换新。会先逐个备份。", "检查并更新"))) return;
    await run(button, async () => {
      const result = await kit.post("/upstream/sync", { replay: true });
      if (result.offlineFallback) {
        kit.notify(
          result.rebuilt
            ? "GitHub 暂时不可用，已用本地基线恢复底板；未检查最新版本"
            : "GitHub 暂时不可用；本地底板已可用，未检查最新版本",
          "warn",
          9000,
        );
        await load(true);
        return;
      }
      const notes = [];
      if (result.changedRules > 0) notes.push(`同步 ${result.changedRules} 条规则变更`);
      if (result.needsManual) notes.push("工具/机制有变化，需人工适配");
      if (result.replayed > 0) notes.push(`重放 ${result.replayed} 个角色`);
      kit.notify(notes.length > 0 ? notes.join("；") : "已是最新，无需更新", result.needsManual ? "warn" : "ok", 9000);
      if (result.replayError) kit.notify(`底板已更新，但角色重放失败：${result.replayError}`, "bad", 9000);
      await load(true);
    }, null);
    return;
  }

  if (action === "upstream-fetch") {
    await run(button, async () => {
      const result = await kit.post("/upstream/fetch", {});
      kit.notify(`已抓取 ${result.ref}${result.diff ? "，并生成差异摘要" : ""}`, "ok", 6000);
    }, null);
    return;
  }

  if (action === "upgrade") {
    if (!(await askConfirm("把所有带 CC-Flash 标记的角色重放到当前版本？会先逐个备份。", "重放到底板角色"))) return;
    await run(button, async () => {
      const result = await kit.post("/upgrade", {});
      kit.notify(`已重放 ${result.updated} 个角色`, "ok", 5000);
      await load();
    }, null);
  }
}

$("create-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = $("create-button");
  const follow = $("new-follow").checked;
  const model = follow ? null : chosenModel();
  if (!follow && !model) {
    kit.notify("取消跟随以后，需要在下面选一个模型", "warn", 5000);
    return;
  }
  const payload = {
    preset: selectedPreset,
    name: $("new-name").value.trim() || currentPreset().displayName,
    skills: $("new-skills").checked ? "all" : "none",
    modelFollow: follow,
    model,
  };
  await run(button, async () => {
    const result = await kit.post("/install", payload);
    kit.notify(`已创建 ${result.agent.name}（${result.agent.id}），并同步到 Hana`, "ok", 7000);
    nameTouched = false;
    $("new-name").value = "";
    activeTab = "manage";
    await load();
  }, null);
});

$("refresh").addEventListener("click", async () => {
  await run($("refresh"), () => load(true));
});
$("diff-close").addEventListener("click", () => $("diff-dialog").close());
$("diff-cancel").addEventListener("click", () => $("diff-dialog").close());
$("preset-close").addEventListener("click", () => $("preset-dialog").close());
$("preset-cancel").addEventListener("click", () => $("preset-dialog").close());
$("preset-apply").addEventListener("click", () => {
  if (!presetAgentId) return;
  const mode = document.querySelector('input[name="apply-mode"]:checked')?.value || "overlay";
  applyPreset(presetAgentId, presetDraft, mode);
});
$("confirm-cancel").addEventListener("click", () => settleConfirm(false));
$("confirm-accept").addEventListener("click", () => settleConfirm(true));
$("confirm-dialog").addEventListener("cancel", (event) => {
  event.preventDefault();
  settleConfirm(false);
});

let scrollTimer = null;
function markScrolling() {
  document.documentElement.classList.add("is-scrolling");
  clearTimeout(scrollTimer);
  scrollTimer = setTimeout(() => {
    document.documentElement.classList.remove("is-scrolling");
  }, 650);
}
window.addEventListener("scroll", markScrolling, { passive: true });
document.addEventListener("scroll", markScrolling, { passive: true, capture: true });

load().catch((error) => {
  kit.notify(error?.message || String(error), "bad", 8000);
});
