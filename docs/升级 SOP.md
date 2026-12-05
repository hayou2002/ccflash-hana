# 跟随上游升级 SOP

目标：上游发布新版本时，App 自动抓取并直接覆盖本地旧规则；机制变化保留人工适配口，
每次写入都可回滚。

## 1. 自动更新做了什么

面板：E 区「CC-Flash 底板」→「角色管理」→「上游」→「检查并更新」。

一次操作按顺序完成：

1. 比 Release tag / commit，确认上游是否有新版本。
2. 抓取三套 `agent.cordis.yml`、`preset.yml`、`cordis.patch.yml`。
3. 提取 `persona.prefix` / `persona.suffix`，清洗 DSH 专属工具名；PTC 的
   `## Programmatic tool calling` 段替换成 Hana `codemode` 段，`tools.*` 英文名保留。
4. 生成完整的 `AGENTS.md`，写到
   `~/.hanako/app-data/ccflash-manager/presets/<id>/AGENTS.md`。
   这份覆盖层直接替换安装目录里的本地旧规则。
5. 自动重放所有带 `ccflash:*` 标记的角色：
   - 原来的「补充」角色：保留上半部分原提示词，删掉旧 `ccflash` 段，再追加新段。
   - 原来的「覆盖」角色：直接用新底板替换。
6. 每个角色写入前备份人格、AGENTS.md、配置和技能。
7. 按底板写入 `tool_call_mode`：标准 `standard`、PTC `full`、轻量 `minimal`。

### 网络失败时自动兜底

「检查并更新」在 GitHub 不可达、限流或连接被重置时，不再只报错：

- 自动用安装包里的 `presets/*/upstream-base.json` 重建三套覆盖层；
- 不自动重放角色，避免把“没检查到新版本”误当成“已更新”；
- 覆盖层缺失或损坏时，状态显示「网络不可用 · 本地基线」；覆盖层本来有效时，
  只在本次请求里提示，面板继续显示原来的「已对齐」；
- 如果检查阶段已经拿到新 tag / commit，会保留在「上游最新」，方便网络恢复后重试。

这是后台机制，不新增按钮。

## 2. 内容更新与机制更新

自动更新只负责人格和纪律内容：

- `persona.prefix` 变化 → 自动覆盖。
- `persona.suffix` 变化 → 自动覆盖，并清洗 `pwsh`、`bash`、`subagent_fork` 等 DSH 词。
- PTC 的 `run_code` / `timeoutMs: 600000` 不直接落地：替换成 `codemode` 和 120 秒上限；
  交互式工具不放进脚本。
- 工具列表、运行层、`preset.yml`、`cordis.patch.yml` 变化 → 只标记
  `needsManual: true`。面板显示「内容已同步 · 机制待适配」，不会自动改 Hana 工具配置。

机制变化需要人工判断时，按第 3 节处理；纯内容更新不需要人工改代码。

## 3. 人工适配机制

只改 `ccflash-manager/` 里与 Hana 映射有关的部分：

- 工具开关：`presets/*/meta.json` 的 `toolsDisabled`。
- 模型/技能/Yuan：`lib/engine.mjs`、`runtime/model-mode.mjs`。
- Hana 专属行为：必要时在生成逻辑里加清洗规则，不把 DSH 工具名带进 Hana。

改完后重置基线：

```powershell
cd D:\AI\OH-Workspace\projects\ccflash-hana
node scripts/update-upstream-baseline.mjs --ref <tag> --commit <完整 40 位 SHA>
```

这会把当前上游版本写进 `presets/*/upstream-base.json` 和 `version-map.json`。
下一次「检查并更新」会从新基线开始，不再把已人工处理的旧差异算成待适配。

## 4. CLI

```powershell
node scripts/ccflash.mjs upstream check
node scripts/ccflash.mjs upstream sync
node scripts/ccflash.mjs upstream sync --no-replay
node scripts/ccflash.mjs upgrade
```

- `check` 只查版本，不改文件。
- `sync` 抓取、覆盖底板并自动重放角色。
- `--no-replay` 只更新底板，不动角色。
- `upgrade` 只把当前底板重放到已有角色。

## 5. 验收

```powershell
node scripts/check-app.mjs
node --test test/engine.test.mjs
```

至少确认：

- `/state` 返回 `appVersion 0.0.1`，上游状态不报错。
- `/upstream/sync` 返回 `ok: true`；纯内容更新时 `needsManual: false`。
- 角色 `AGENTS.md` 上方原有提示词保留，旧 `ccflash` 段只剩一份，新段已追加。
- 覆盖过的角色只有一份新底板段。
- 面板按钮「检查并更新」「仅重放角色」有响应。

需要分发时重新打包：

```powershell
node "C:\Users\Administrator\.hanako\artifacts\server\<版本>\scripts\extension-pack.mjs" `
  --kind app --dir .\ccflash-manager --publisher hayou2002 --out .\outputs\app
```

## 6. 回滚

- 单个角色：面板「撤销」，或 `node scripts/ccflash.mjs revert --agent <id>`。
- 自动覆盖层：删除 `~/.hanako/app-data/ccflash-manager/presets/<id>/`，
  下次加载会回到安装目录里的本地中文基线。
- 全部回滚：恢复 `presets/`、`version-map.json` 和 App 数据目录备份，再重放。
- 每次写入前都有逐角色备份，位置在
  `~/.hanako/app-data/ccflash-manager/backups/`。

## 不做什么

- 不自动改 Hana 内核、工具白名单或压缩参数。
- 不自动改用户角色的非 `ccflash` 标记段。
- 不把 DSH 专属工具名直接写进 Hana 底板；生成时先清洗。
