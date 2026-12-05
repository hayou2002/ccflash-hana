import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import {
  applyOverlay,
  findMarkers,
  loadPresets,
  replaceAgents,
  shortDiff,
  stripCalibration,
} from "./presets.mjs";
import {
  buildUpstreamAgents,
  checkUpstream,
  compareSummaries,
  fetchUpstreamSnapshot,
  mechanismDiff,
  personaDelta,
  UPSTREAM_REPO,
} from "./upstream.mjs";

const STATE_CACHE_SCHEMA = 2;

function emptyMechanism() {
  return {
    toolsAdded: [],
    toolsRemoved: [],
    suffixChanged: false,
    runtimeChanged: false,
    presetMetaChanged: false,
    cordisChanged: false,
    any: false,
  };
}

function stamp() {
  const now = new Date();
  const pad = (value) => String(value).padStart(2, "0");
  const ms = String(now.getMilliseconds()).padStart(3, "0");
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}-${ms}`;
}

function agentIdCandidates(base, agents) {
  const taken = new Set(agents.map((agent) => agent.id));
  const candidates = [];
  if (!taken.has(base)) candidates.push(base);
  for (let index = 2; index < 1000; index += 1) {
    const candidate = `${base}-${index}`;
    if (!taken.has(candidate)) candidates.push(candidate);
  }
  if (candidates.length === 0) throw new Error(`找不到可用的 agent id：${base}`);
  return candidates;
}

export class CcflashEngine {
  constructor({
    rest,
    dataDir,
    presetsDir,
    appVersion = "0.1.0",
    versionMapPath = null,
    hanaHome = null,
    modelMode = null,
    overlayDir = null,
  }) {
    this.rest = rest;
    this.dataDir = dataDir;
    this.presetsDir = presetsDir;
    this.overlayDir = overlayDir || path.join(dataDir, "presets");
    this.appVersion = appVersion;
    this.versionMapPath = versionMapPath;
    this.hanaHome = hanaHome;
    this.modelMode = modelMode;
    this.presets = loadPresets(presetsDir, this.overlayDir);
    this.stateCache = null;
    this.catalogCache = null;
  }

  ensureDataDir() {
    fs.mkdirSync(this.dataDir, { recursive: true });
  }

  invalidateState() {
    this.stateCache = null;
    this.catalogCache = null;
  }

  reloadPresets() {
    this.presets = loadPresets(this.presetsDir, this.overlayDir);
  }

  presetSignature() {
    return Object.values(this.presets)
      .map((preset) => [
        preset.id,
        preset.promptVersion,
        preset.upstreamRecord?.ref || "",
        crypto.createHash("sha256").update(preset.agents).digest("hex"),
      ].join(":"))
      .sort()
      .join("|");
  }

  agentSignature(agents) {
    return JSON.stringify(agents.map((agent) => [
      agent.id,
      agent.name,
      agent.yuan,
      agent.identity || "",
      agent.chatModel?.provider || "",
      agent.chatModel?.id || "",
      agent.avatarRevision || "",
      Boolean(agent.isCurrent),
      Boolean(agent.isPrimary),
    ]).sort());
  }

  stateCachePath() {
    return path.join(this.dataDir, "state-cache.json");
  }

  readStateCache() {
    try {
      return JSON.parse(fs.readFileSync(this.stateCachePath(), "utf8"));
    } catch {
      return null;
    }
  }

  writeStateCache(value) {
    try {
      this.ensureDataDir();
      const file = this.stateCachePath();
      const temp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
      fs.renameSync(temp, file);
    } catch {
      // 缓存失败不影响主流程
    }
  }

  preset(id) {
    const preset = this.presets[id];
    if (!preset) throw new Error(`未知底板：${id}`);
    return preset;
  }

  async listAgents() {
    const data = await this.rest.listAgents();
    return Array.isArray(data.agents) ? data.agents : [];
  }

  async visibleSkills(agentId) {
    const skills = await this.rest.getSkills(agentId);
    return skills
      .filter((skill) => skill?.name && skill.missing !== true)
      .map((skill) => skill.name);
  }

  async enableAllSkills(agentId) {
    const names = await this.visibleSkills(agentId);
    await this.rest.setSkills(agentId, names);
    return names;
  }

  async setToolsDisabled(agentId, desired) {
    let remaining = [...new Set(desired)];
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        await this.rest.updateConfig(agentId, { tools: { disabled: remaining } });
        return remaining;
      } catch (error) {
        const match = /Invalid tool names in tools\.disabled:\s*(.+?)\./.exec(error?.message || "");
        if (!match) throw error;
        const invalid = new Set(match[1].split(",").map((item) => item.trim()).filter(Boolean));
        const next = remaining.filter((name) => !invalid.has(name));
        if (next.length === remaining.length) throw error;
        remaining = next;
      }
    }
    throw new Error("无法写入可选工具开关：服务端连续拒绝");
  }

  async setToolCallMode(agentId, mode) {
    if (!mode) return null;
    await this.rest.updateConfig(agentId, { tool_call_mode: mode });
    return mode;
  }

  async tryToolCallMode(agentId, mode) {
    if (!mode) return { toolCallMode: null, toolCallModeError: null };
    try {
      return { toolCallMode: await this.setToolCallMode(agentId, mode), toolCallModeError: null };
    } catch (error) {
      return { toolCallMode: null, toolCallModeError: error?.message || String(error) };
    }
  }

  async install({
    preset: presetId,
    name = null,
    yuan = null,
    modelFollow = true,
    model = null,
    skills = "all",
    tools = null,
  }) {
    const preset = this.preset(presetId);
    const agents = await this.listAgents();
    const candidates = agentIdCandidates(preset.agentId, agents);
    const displayName = name?.trim() || preset.displayName;
    const yuanType = yuan || preset.yuan;
    let id = null;
    let created = false;
    try {
      for (const candidate of candidates) {
        try {
          await this.rest.createAgent({ name: displayName, id: candidate, yuan: yuanType });
          id = candidate;
          created = true;
          break;
        } catch (error) {
          const message = error?.message || String(error);
          if (/already exists|已存在|EEXIST|conflict/i.test(message)) continue;
          throw error;
        }
      }
      if (!id) throw new Error(`找不到可用的 agent id：${preset.agentId}`);
      await this.rest.setIdentity(id, preset.identity);
      await this.rest.setAgentsMd(id, applyOverlay("", preset, preset.promptVersion));
      try {
        await this.rest.setPublicAgentsMd(id, preset.publicAgents);
      } catch {
        // 旧版本没有公开人格路由时跳过，不影响主流程
      }
      let enabledSkills = [];
      if (skills === "all") enabledSkills = await this.enableAllSkills(id);
      else if (Array.isArray(skills)) {
        enabledSkills = skills;
        await this.rest.setSkills(id, enabledSkills);
      }
      else if (skills !== "none") {
        enabledSkills = String(skills).split(",").map((item) => item.trim()).filter(Boolean);
        await this.rest.setSkills(id, enabledSkills);
      } else {
        await this.rest.setSkills(id, []);
      }
      const appliedTools = await this.setToolsDisabled(id, Array.isArray(tools) ? tools : preset.toolsDisabled);
      const toolMode = await this.tryToolCallMode(id, preset.toolCallMode);
      if (modelFollow && this.modelMode) {
        await this.modelMode({ agentId: id, follow: true });
      } else if (!modelFollow && model && this.modelMode) {
        await this.modelMode({ agentId: id, follow: false, model });
      }
      this.invalidateState();
      return {
        ok: true,
        agent: { id, name: displayName, yuan: yuanType, preset: preset.id },
        enabledSkills,
        toolsDisabled: appliedTools,
        toolCallMode: toolMode.toolCallMode,
        toolCallModeError: toolMode.toolCallModeError,
        modelFollow: Boolean(modelFollow && this.modelMode),
        model: modelFollow ? null : model,
      };
    } catch (error) {
      if (created) {
        try {
          await this.rest.deleteAgent(id);
        } catch {
          // 保留原始错误
        }
      }
      throw error;
    }
  }

  async preview({ agentId, preset: presetId, mode = "overlay" }) {
    const preset = this.preset(presetId);
    const current = await this.rest.getAgentsMd(agentId);
    const before = current.content || "";
    const after = mode === "replace"
      ? replaceAgents(before, preset, preset.promptVersion)
      : applyOverlay(before, preset, preset.promptVersion);
    const diff = shortDiff(before, after);
    return {
      ok: true,
      agentId,
      preset: preset.id,
      mode,
      changed: before !== after,
      before,
      after,
      added: diff.added,
      removed: diff.removed,
    };
  }

  async backupAgent(agentId, label) {
    this.ensureDataDir();
    const dir = path.join(this.dataDir, "backups", `${stamp()}-${agentId}`);
    fs.mkdirSync(dir, { recursive: true });
    const manifest = { agentId, label, createdAt: new Date().toISOString(), appVersion: this.appVersion };
    try {
      const identity = await this.rest.getIdentity(agentId);
      fs.writeFileSync(path.join(dir, "identity.md"), identity.content || "", "utf8");
    } catch {
      // persona 文件可能尚未落盘
    }
    try {
      const agents = await this.rest.getAgentsMd(agentId);
      fs.writeFileSync(path.join(dir, "AGENTS.md"), agents.content || "", "utf8");
    } catch {
      // 同上
    }
    try {
      const config = await this.rest.getConfig(agentId);
      fs.writeFileSync(path.join(dir, "config.json"), `${JSON.stringify(config, null, 2)}\n`, "utf8");
      manifest.toolsDisabled = config?.tools?.disabled || [];
      manifest.toolCallMode = config?.tool_call_mode || null;
      manifest.models = config?.models || null;
    } catch {
      // config 读不到时仍保留 persona 备份
    }
    try {
      const skills = await this.rest.getSkills(agentId);
      const enabled = skills.filter((skill) => skill.enabled).map((skill) => skill.name);
      fs.writeFileSync(path.join(dir, "skills.json"), `${JSON.stringify({ enabled, all: skills }, null, 2)}\n`, "utf8");
      manifest.skillsEnabled = enabled;
    } catch {
      // skills 读不到时跳过
    }
    fs.writeFileSync(path.join(dir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    return { dir, manifest };
  }

  latestBackup(agentId) {
    const root = path.join(this.dataDir, "backups");
    let entries = [];
    try {
      entries = fs.readdirSync(root, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && entry.name.endsWith(`-${agentId}`))
        .map((entry) => entry.name)
        .sort();
    } catch {
      return null;
    }
    if (entries.length === 0) return null;
    const dir = path.join(root, entries[entries.length - 1]);
    try {
      return { dir, manifest: JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8")) };
    } catch {
      return { dir, manifest: null };
    }
  }

  async apply({
    agentId,
    preset: presetId,
    mode = "overlay",
    syncConfig = false,
    skills = null,
    tools = null,
    model = null,
  }) {
    const preset = this.preset(presetId);
    const preview = await this.preview({ agentId, preset: presetId, mode });
    const backup = await this.backupAgent(agentId, `apply:${preset.id}`);
    await this.rest.setAgentsMd(agentId, preview.after);
    const result = {
      ok: true,
      agentId,
      preset: preset.id,
      mode,
      changed: preview.changed,
      backupDir: backup.dir,
      skills: null,
      toolsDisabled: null,
      toolCallMode: null,
      model: null,
    };
    if (syncConfig) {
      if (skills === "all") result.skills = await this.enableAllSkills(agentId);
      else if (Array.isArray(skills)) {
        await this.rest.setSkills(agentId, skills);
        result.skills = skills;
      }
      const disabled = Array.isArray(tools) ? tools : preset.toolsDisabled;
      result.toolsDisabled = await this.setToolsDisabled(agentId, disabled);
    }
    const toolMode = await this.tryToolCallMode(agentId, preset.toolCallMode);
    result.toolCallMode = toolMode.toolCallMode;
    result.toolCallModeError = toolMode.toolCallModeError;
    if (model && this.modelMode) {
      await this.modelMode({ agentId, follow: false, model });
      result.model = model;
    } else if (model === "follow" && this.modelMode) {
      await this.modelMode({ agentId, follow: true });
      result.model = "follow";
    }
    this.invalidateState();
    return result;
  }

  async revert({ agentId, restoreConfig = false }) {
    const current = await this.rest.getAgentsMd(agentId);
    const before = current.content || "";
    const after = stripCalibration(before);
    if (after === before) {
      return { ok: true, agentId, changed: false, restoredConfig: false };
    }
    const backup = await this.backupAgent(agentId, "revert");
    await this.rest.setAgentsMd(agentId, after);
    let restoredConfig = false;
    if (restoreConfig) {
      const latest = this.latestBackup(agentId);
      const snapshot = latest?.manifest;
      if (snapshot) {
        if (Array.isArray(snapshot.toolsDisabled)) {
          await this.setToolsDisabled(agentId, snapshot.toolsDisabled);
        }
        if (Array.isArray(snapshot.skillsEnabled)) {
          await this.rest.setSkills(agentId, snapshot.skillsEnabled);
        }
        if (snapshot.toolCallMode) {
          await this.tryToolCallMode(agentId, snapshot.toolCallMode);
        }
        restoredConfig = true;
      }
    }
    this.invalidateState();
    return { ok: true, agentId, changed: true, backupDir: backup.dir, restoredConfig };
  }

  async deleteAgent({ agentId }) {
    const agents = await this.listAgents();
    const agent = agents.find((item) => item.id === agentId);
    if (!agent) throw new Error(`角色不存在：${agentId}`);
    if (agent.isPrimary) {
      throw new Error("主角色不能删除；请先在 Hana 里切换主角色。");
    }
    const backup = await this.backupAgent(agentId, "delete");
    const result = await this.rest.deleteAgent(agentId);
    this.invalidateState();
    return {
      ok: true,
      agentId,
      name: agent.name,
      backupDir: backup.dir,
      replacementAgentId: result?.replacementAgentId || null,
    };
  }

  async state({ force = false } = {}) {
    const now = Date.now();
    const cache = this.stateCache || this.readStateCache();
    let agents;
    try {
      agents = await this.listAgents();
    } catch (error) {
      if (cache?.state) return { ...cache.state, cached: true, stale: true };
      throw error;
    }
    const signature = this.agentSignature(agents);
    const presetSignature = this.presetSignature();
    if (
      !force
      && cache
      && cache.schema === STATE_CACHE_SCHEMA
      && cache.appVersion === this.appVersion
      && cache.presetSignature === presetSignature
      && cache.signature === signature
      && now - Date.parse(cache.at) < 60_000
    ) {
      return { ...cache.state, cached: true };
    }
    const rows = await Promise.all(agents.map(async (agent) => {
      let markers = [];
      try {
        const data = await this.rest.getAgentsMd(agent.id);
        const agentsMd = data.content || "";
        markers = findMarkers(agentsMd);
      } catch {
        // 读取失败时仍列出角色
      }
      return {
        id: agent.id,
        name: agent.name,
        yuan: agent.yuan,
        model: agent.chatModel || null,
        preset: markers[0]?.preset || null,
        markerCount: markers.length,
        isCurrent: Boolean(agent.isCurrent),
        isPrimary: Boolean(agent.isPrimary),
        public: agent.plugin?.visibility === "public",
      };
    }));
    const versionMap = this.readVersionMap();
    const upstreamStatus = this.readUpstreamStatus();
    const adaptation = this.readAdaptation();
    const adapted = versionMap?.adaptedUpstream || null;
    const latest = upstreamStatus?.latest || null;
    const result = {
      ok: true,
      appVersion: this.appVersion,
      hanaHome: this.hanaHome,
      presets: Object.values(this.presets).map((preset) => ({
        id: preset.id,
        displayName: preset.displayName,
        yuan: preset.yuan,
        description: preset.description,
        toolsDisabled: preset.toolsDisabled,
        toolCallMode: preset.toolCallMode,
        promptVersion: preset.promptVersion,
        identityChars: preset.identity.length,
        agentsChars: preset.agents.length,
        upstreamRef: preset.upstreamRecord?.ref || null,
        autoChangedRules: preset.upstreamRecord?.changedRules || 0,
      })),
      agents: rows,
      upstream: {
        adapted,
        latest,
        behind: this.compareRef(adapted, latest),
        synced: Boolean(adaptation?.contentRef || upstreamStatus?.contentRef),
        offlineFallback: Boolean(adaptation?.offlineFallback || upstreamStatus?.offlineFallback),
        checkedAt: upstreamStatus?.checkedAt || null,
        contentRef: adaptation?.contentRef || upstreamStatus?.contentRef || null,
        needsManual: Boolean(adaptation?.needsManual),
        changedRules: adaptation?.changedRules || 0,
        mechanism: adaptation?.mechanism || null,
      },
    };
    const record = {
      schema: STATE_CACHE_SCHEMA,
      at: new Date(now).toISOString(),
      appVersion: this.appVersion,
      presetSignature,
      signature,
      state: result,
    };
    this.stateCache = record;
    this.writeStateCache(record);
    return { ...result, cached: false };
  }

  writeJsonAtomic(file, value) {
    this.ensureDataDir();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    fs.renameSync(temp, file);
  }

  writeTextAtomic(file, value) {
    this.ensureDataDir();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temp = `${file}.${process.pid}.tmp`;
    const text = String(value || "");
    fs.writeFileSync(temp, text.endsWith("\n") ? text : `${text}\n`, "utf8");
    fs.renameSync(temp, file);
  }

  readBundledVersionMap() {
    if (!this.versionMapPath) return null;
    try {
      return JSON.parse(fs.readFileSync(this.versionMapPath, "utf8"));
    } catch {
      return null;
    }
  }

  adaptationPath() {
    return path.join(this.dataDir, "upstream-adaptation.json");
  }

  readAdaptation() {
    try {
      return JSON.parse(fs.readFileSync(this.adaptationPath(), "utf8"));
    } catch {
      return null;
    }
  }

  readVersionMap() {
    const base = this.readBundledVersionMap();
    const live = this.readAdaptation();
    if (!base && !live) return null;
    const liveAdapted = live?.adaptedUpstream || null;
    const baseAdapted = base?.adaptedUpstream || null;
    const adapted = liveAdapted
      ? {
        ...liveAdapted,
        tag: liveAdapted.tag
          || (liveAdapted.commit && baseAdapted?.commit === liveAdapted.commit ? baseAdapted.tag : null),
      }
      : baseAdapted;
    return {
      ...(base || {}),
      adaptedUpstream: adapted,
      presets: { ...(base?.presets || {}), ...(live?.presetVersions || {}) },
    };
  }

  readUpstreamStatus() {
    try {
      return JSON.parse(fs.readFileSync(path.join(this.dataDir, "upstream-status.json"), "utf8"));
    } catch {
      return null;
    }
  }

  compareRef(adapted, latest) {
    if (!adapted || !latest) return null;
    if (adapted.tag && latest.tag) return adapted.tag !== latest.tag;
    if (adapted.commit && latest.commit) return adapted.commit !== latest.commit;
    if (latest.tag) return adapted.tag !== latest.tag;
    if (latest.commit) return adapted.commit !== latest.commit;
    return null;
  }

  async upstreamCheck({ fetchImpl: request = null } = {}) {
    const adaptation = this.readAdaptation();
    const adapted = this.readVersionMap()?.adaptedUpstream || null;
    const latest = await checkUpstream({ fetchImpl: request });
    const behind = this.compareRef(adapted, latest);
    const record = {
      adapted,
      latest,
      behind,
      checkedAt: new Date().toISOString(),
      contentRef: adaptation?.contentRef || null,
      needsManual: Boolean(adaptation?.needsManual),
      changedRules: adaptation?.changedRules || 0,
      mechanism: adaptation?.mechanism || null,
    };
    this.writeJsonAtomic(path.join(this.dataDir, "upstream-status.json"), record);
    this.invalidateState();
    return { ok: true, ...record };
  }

  async upstreamFetch({ fetchImpl: request = null, ref = null } = {}) {
    const latest = await checkUpstream({ fetchImpl: request });
    const targetRef = ref || latest.tag || latest.commit || "main";
    const snapshot = await fetchUpstreamSnapshot({ fetchImpl: request, dataDir: this.dataDir, ref: targetRef });
    const adaptedPath = path.join(this.dataDir, "upstream", "adapted-summary.json");
    let previous = null;
    try {
      previous = JSON.parse(fs.readFileSync(adaptedPath, "utf8"));
    } catch {
      previous = null;
    }
    const diff = compareSummaries(previous, snapshot.summary);
    return {
      ok: true,
      ref: targetRef,
      dir: snapshot.dir,
      summary: snapshot.summary,
      diff,
      hasPrevious: Boolean(previous),
    };
  }

  rebuildFromBase({ reason = null, latest = null } = {}) {
    const presets = {};
    let baseRef = null;
    let baseCommit = null;
    let baseFetchedAt = null;
    let needsRebuild = false;

    for (const id of ["standard", "ptc", "minimal"]) {
      const preset = this.preset(id);
      const base = preset.upstreamBase;
      if (!base?.prefix || !base?.suffix) {
        throw new Error(`本地基线缺少 ${id} 的 prefix/suffix`);
      }
      const agents = buildUpstreamAgents({
        prefix: base.prefix,
        suffix: base.suffix,
        ref: base.ref,
        commit: base.commit,
        profile: id,
      });
      const agentsHash = crypto.createHash("sha256").update(agents).digest("hex");
      let existing = null;
      try {
        existing = JSON.parse(fs.readFileSync(path.join(this.overlayDir, id, "upstream.json"), "utf8"));
      } catch {
        existing = null;
      }
      if (
        !existing
        || existing.baseKey !== preset.baseKey
        || existing.agentsHash !== agentsHash
        || !fs.existsSync(path.join(this.overlayDir, id, "AGENTS.md"))
      ) {
        needsRebuild = true;
      }
      const record = {
        schema: 1,
        ref: base.ref,
        commit: base.commit,
        fetchedAt: base.fetchedAt,
        baseKey: preset.baseKey,
        baseRef: base.ref,
        agentsHash,
        changedRules: 0,
        added: [],
        removed: [],
        mechanism: emptyMechanism(),
        needsManual: false,
        summary: {
          prefixChars: base.prefix.length,
          suffixChars: base.suffix.length,
          tools: base.tools,
        },
      };
      this.writeTextAtomic(path.join(this.overlayDir, id, "AGENTS.md"), agents);
      this.writeJsonAtomic(path.join(this.overlayDir, id, "upstream.json"), record);
      presets[id] = record;
      this.reloadPresets();
      baseRef = base.ref || baseRef;
      baseCommit = base.commit || baseCommit;
      baseFetchedAt = base.fetchedAt || baseFetchedAt;
    }

    const now = new Date().toISOString();
    const adapted = {
      repo: UPSTREAM_REPO,
      tag: baseRef,
      commit: baseCommit,
      checkedAt: baseFetchedAt,
      autoUpdatedAt: now,
    };
    const contentRef = {
      repo: UPSTREAM_REPO,
      tag: baseRef,
      commit: baseCommit,
      syncedAt: now,
    };
    const offlineFallback = { at: now, reason: reason || null };
    const mechanism = {
      any: false,
      standard: presets.standard.mechanism,
      ptc: presets.ptc.mechanism,
      minimal: presets.minimal.mechanism,
    };
    const adaptation = {
      schema: 1,
      adaptedUpstream: adapted,
      contentRef,
      needsManual: false,
      changedRules: 0,
      mechanism,
      presets,
      updatedAt: now,
      ...(needsRebuild ? { offlineFallback } : {}),
    };
    this.writeJsonAtomic(this.adaptationPath(), adaptation);

    const previousStatus = this.readUpstreamStatus() || {};
    const nextLatest = latest || previousStatus.latest || null;
    const status = {
      ...previousStatus,
      adapted,
      latest: nextLatest,
      behind: this.compareRef(adapted, nextLatest),
      checkedAt: previousStatus.checkedAt || null,
      contentRef,
      needsManual: false,
      changedRules: 0,
      mechanism,
      ...(needsRebuild ? { offlineFallback } : {}),
    };
    if (!needsRebuild) delete status.offlineFallback;
    this.writeJsonAtomic(path.join(this.dataDir, "upstream-status.json"), status);
    this.invalidateState();

    return {
      ok: true,
      ref: baseRef,
      commit: baseCommit,
      latest: nextLatest,
      adapted,
      behind: status.behind,
      contentRef,
      needsManual: false,
      changedRules: 0,
      presets,
      replayed: 0,
      replay: null,
      replayError: null,
      offlineFallback: true,
      rebuilt: needsRebuild,
      networkError: reason || null,
    };
  }

  async upstreamSync({ fetchImpl: request = null, replay = true } = {}) {
    let latest = null;
    try {
      latest = await checkUpstream({ fetchImpl: request });
    } catch (error) {
      return this.rebuildFromBase({ reason: error?.message || String(error), latest: null });
    }
    const ref = latest.tag || latest.commit || "main";
    let snapshot;
    try {
      snapshot = await fetchUpstreamSnapshot({ fetchImpl: request, dataDir: this.dataDir, ref });
    } catch (error) {
      return this.rebuildFromBase({ reason: error?.message || String(error), latest });
    }
    const presets = {};
    let needsManual = false;
    let changedRules = 0;

    for (const id of ["standard", "ptc", "minimal"]) {
      const preset = this.preset(id);
      const base = preset.upstreamBase || null;
      const next = snapshot.summary.parsed?.[id];
      if (!next) throw new Error(`上游快照缺少 ${id} 人格`);
      const delta = base
        ? personaDelta(base.prefix, next.prefix)
        : { added: [], removed: [] };
      const mechanism = base
        ? mechanismDiff(base, {
          ...next,
          hashes: {
            cordis: snapshot.summary.hashes?.cordis || null,
            preset: snapshot.summary.hashes?.[id]?.preset || null,
          },
        })
        : {
          toolsAdded: [],
          toolsRemoved: [],
          suffixChanged: false,
          runtimeChanged: false,
          presetMetaChanged: false,
          cordisChanged: false,
          any: false,
          baseMissing: true,
        };
      const agents = buildUpstreamAgents({
        prefix: next.prefix,
        suffix: next.suffix,
        ref,
        commit: latest.commit,
        profile: id,
      });
      const presetNeedsManual = !base || mechanism.any;
      needsManual = needsManual || presetNeedsManual;
      const presetChangedRules = delta.added.length + delta.removed.length + (mechanism.suffixChanged ? 1 : 0);
      changedRules += presetChangedRules;

      const record = {
        schema: 1,
        ref,
        commit: latest.commit,
        fetchedAt: snapshot.summary.fetchedAt,
        baseKey: preset.baseKey,
        baseRef: base?.ref || null,
        agentsHash: crypto.createHash("sha256").update(agents).digest("hex"),
        changedRules: presetChangedRules,
        added: delta.added,
        removed: delta.removed,
        mechanism,
        needsManual: presetNeedsManual,
        summary: {
          prefixChars: next.prefix.length,
          suffixChars: next.suffix.length,
          tools: next.tools,
        },
      };
      this.writeTextAtomic(path.join(this.overlayDir, id, "AGENTS.md"), agents);
      this.writeJsonAtomic(path.join(this.overlayDir, id, "upstream.json"), record);
      presets[id] = record;
      this.reloadPresets();
    }

    const now = new Date().toISOString();
    const adapted = {
      repo: UPSTREAM_REPO,
      tag: latest.tag || null,
      commit: latest.commit || null,
      checkedAt: latest.checkedAt,
      autoUpdatedAt: now,
    };
    const contentRef = {
      repo: UPSTREAM_REPO,
      tag: latest.tag || null,
      commit: latest.commit || null,
      syncedAt: now,
    };
    const adaptation = {
      schema: 1,
      adaptedUpstream: adapted,
      contentRef,
      needsManual,
      changedRules,
      mechanism: {
        any: needsManual,
        standard: presets.standard.mechanism,
        ptc: presets.ptc.mechanism,
        minimal: presets.minimal.mechanism,
      },
      presets,
      updatedAt: now,
    };
    this.writeJsonAtomic(this.adaptationPath(), adaptation);

    const status = {
      adapted,
      latest,
      behind: this.compareRef(adapted, latest),
      checkedAt: latest.checkedAt,
      contentRef,
      needsManual,
      changedRules,
      mechanism: adaptation.mechanism,
    };
    this.writeJsonAtomic(path.join(this.dataDir, "upstream-status.json"), status);
    this.invalidateState();

    let replayResult = null;
    let replayError = null;
    if (replay) {
      try {
        replayResult = await this.upgrade();
      } catch (error) {
        replayError = error?.message || String(error);
      }
    }

    return {
      ok: true,
      ref,
      commit: latest.commit,
      latest,
      adapted,
      behind: status.behind,
      contentRef,
      needsManual,
      changedRules,
      presets,
      replayed: replayResult?.updated || 0,
      replay: replayResult,
      replayError,
    };
  }

  async upgrade() {
    const agents = await this.listAgents();
    const results = [];
    for (const agent of agents) {
      let text = "";
      try {
        text = (await this.rest.getAgentsMd(agent.id)).content || "";
      } catch {
        continue;
      }
      const markers = findMarkers(text);
      if (markers.length === 0) continue;
      const marker = markers[0];
      const preset = this.preset(marker.preset);
      const baseText = stripCalibration(text);
      const mode = marker.mode || (baseText ? "overlay" : "replace");
      const after = mode === "replace"
        ? replaceAgents(text, preset, preset.promptVersion)
        : applyOverlay(text, preset, preset.promptVersion);
      let identity = "";
      try {
        identity = (await this.rest.getIdentity(agent.id)).content || "";
      } catch {
        identity = "";
      }
      const nextIdentity = identity.includes("CC-Flash") ? preset.identity : identity;
      const identityChanged = nextIdentity !== identity;
      let currentMode = null;
      try {
        currentMode = (await this.rest.getConfig(agent.id))?.tool_call_mode || null;
      } catch {
        currentMode = null;
      }
      const modeChanged = Boolean(preset.toolCallMode) && currentMode !== preset.toolCallMode;
      if (after === text && !identityChanged && !modeChanged) {
        results.push({ agentId: agent.id, changed: false, preset: preset.id, mode });
        continue;
      }
      const backup = await this.backupAgent(agent.id, `upgrade:${preset.id}`);
      if (after !== text) await this.rest.setAgentsMd(agent.id, after);
      if (identityChanged) await this.rest.setIdentity(agent.id, nextIdentity);
      let toolMode = { toolCallMode: null, toolCallModeError: null };
      if (modeChanged) toolMode = await this.tryToolCallMode(agent.id, preset.toolCallMode);
      results.push({
        agentId: agent.id,
        changed: true,
        preset: preset.id,
        mode,
        identityChanged,
        toolCallMode: toolMode.toolCallMode,
        toolCallModeError: toolMode.toolCallModeError,
        backupDir: backup.dir,
      });
    }
    this.invalidateState();
    return { ok: true, updated: results.filter((item) => item.changed).length, results };
  }

  async models() {
    try {
      const data = await this.rest.request("/api/models");
      return data;
    } catch {
      return null;
    }
  }

  async catalog({ force = false } = {}) {
    const now = Date.now();
    if (!force && this.catalogCache && now - this.catalogCache.at < 300_000) {
      return { ...this.catalogCache.value, cached: true };
    }
    const agents = await this.listAgents();
    const anchor = agents.find((agent) => agent.isCurrent)
      || agents.find((agent) => agent.isPrimary)
      || agents[0]
      || null;
    let skills = [];
    if (anchor) {
      try {
        skills = await this.visibleSkills(anchor.id);
      } catch {
        skills = [];
      }
    }
    let models = [];
    let current = null;
    try {
      const data = await this.rest.request("/api/models");
      models = (data.models || []).map((model) => ({
        id: model.id,
        name: model.name || model.id,
        provider: model.provider,
        isCurrent: Boolean(model.isCurrent),
        contextWindow: model.contextWindow || null,
      }));
      current = data.current || data.activeModel || null;
    } catch {
      models = [];
    }
    const result = {
      ok: true,
      sourceAgent: anchor ? { id: anchor.id, name: anchor.name } : null,
      skills,
      models,
      currentModel: current,
      yuan: ["hanako", "butter", "ming", "kong"],
    };
    this.catalogCache = { at: now, value: result };
    return { ...result, cached: false };
  }
}
