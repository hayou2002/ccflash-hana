# CC-Flash 底板（Hana v2 App）

一个 E 区窄卡片：创建角色、管理角色、套用底板（补充 / 覆盖）、撤销校准段，并自动跟随上游版本。

## 卡片形态

- 普通卡片，不声明 `realization: "page"`，不会占用 B1 整页。
- `detachedDefaultSize: 400×760`：从卡片中心拖出或拆窗时按 E 区窄面板打开。
- 卡片内分「角色创建 / 角色管理」两块，管理列表按 CC-Flash 角色和其他角色分组。

## 后端行为

- 角色创建/读取/写入走本机 Hana REST；`index.js` 启动时通过
  `runtime/hana-info.mjs` 子进程读取 `server-info.json`。子进程用 Hana 自带的
  Node 启动，并显式带 `--permission` 与允许读取的目录，避免 AppHost 的权限模型误伤。
- 模型跟随/锁定走 `runtime/model-mode.mjs`，直接改角色的 `config.yaml`。
- 技能按本机可见列表全量写入。
- 校准段只替换 `<!-- ccflash:*:begin -->` 到 `end` 之间。
- 「检查并更新」从上游 `agent.cordis.yml` 提取 `persona.prefix` / `persona.suffix`，生成完整 `AGENTS.md` 覆盖本地旧规则；结果写到 `~/.hanako/app-data/ccflash-manager/presets/<id>/AGENTS.md`，不改安装目录。
- 更新后自动重放：补充角色保留原提示词，删掉旧 `ccflash` 段后追加新段；覆盖角色直接换成新底板。
- 工具列表、运行层、`preset.yml` 或 `cordis.patch.yml` 有变化时只标记机制变化，不自动改 Hana 工具配置。
- 底板只留一个「套用」入口：弹窗里先选补充或覆盖，再选标准、PTC 或轻量。
  补充保留原提示词并追加底板；覆盖替换原提示词。需要额外要求时，直接在 Hana 助手界面改这个角色。
- PTC 底板用 Hana 自带 `codemode` 承接程序化工具调用；套用时同时写入
  `tool_call_mode: full`，让脚本能发现完整工具面。
- 删除角色前先备份人格、AGENTS.md 和配置；当前角色可删（Hana 会自动切换），主角色不可删。
- 备份、上游快照、自动生成的底板写在 `sdk.dataDir`，即 `~/.hanako/app-data/ccflash-manager`。

## 本地校验

```powershell
node ..\scripts\check-app.mjs
node --test ..\test\engine.test.mjs
```

## 打包

用 Hana 官方打包器：

```powershell
node "<HANA_SERVER>\scripts\extension-pack.mjs" --kind app `
  --dir . --publisher hayou2002 --out ..\outputs\app
```

生成的 zip 根目录包含 `manifest.json`，可直接交给 App Manager 安装。
