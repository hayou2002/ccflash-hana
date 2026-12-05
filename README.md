# CC-Flash for Hana

把 [`xling001/dsh-gemini-ccflash`](https://github.com/xling001/dsh-gemini-ccflash) 的「校准层」思路移植到 Hana：
用三套轻量底板给角色补上稳定的工作纪律、事实优先和可逆性，而不改动 Hana 内核。

## 包含什么

- **标准底板**（`yuan=hanako`）：通用工程与 Hana 定制，适合多步开发、排查和长期协作。
- **PTC 底板**（`yuan=hanako`）：用 Hana 自带 `codemode` 承接上游的程序化工具调用，适合批量读取、并行检查和长链路开发。
- **轻量底板**（`yuan=kong`）：短人格、低噪音，适合快问答、一次成稿和轻量文件/命令操作。
- **Hana v2 App `ccflash-manager`**：E 区窄卡片（默认拆窗 `400×760`），用来创建角色、管理角色、套用底板（补充 / 覆盖）、检查上游版本并重放。
- **上游自动更新**：面板「检查并更新」会抓取上游最新 `agent.cordis.yml`，提取 `persona.prefix` / `persona.suffix`，生成完整底板并覆盖本地旧规则；随后自动重放所有带标记的角色。补充过的角色保留上半部分原提示词，删掉旧底板段后追加新段；覆盖过的角色直接换新。GitHub 网络失败时，后台自动用本地 `upstream-base.json` 兜底：覆盖层缺失或损坏才重建并显示「网络不可用 · 本地基线」，本来有效时只在本次提示，不改变面板状态。
- **CLI**：没有界面时用 `node scripts/ccflash.mjs ...` 完成同一套操作。

## 和上游作者的对应

- **三套底板 + 二次定制**：标准、PTC、轻量都是纯声明文本；面板里的「补充」就是在上游底板后追加自己的领域规则，属于二次定制。
- **工具面裁剪**：标准保留完整工具面；PTC 关闭 `workflow`；轻量关闭自动化、浏览器、办公、会话、设置和工作流等重工具。
- **`complete: false` + 双槽位**：Hana 自己注入系统提示；本项目用 `identity.md` 放顶层人格，用 `AGENTS.md` 尾部放运行纪律，不硬改 Hana 内核。
- **不做工具 shadow、保住结果落盘**：App 不碰 Hana 的工具对象；压缩、结果裁剪和平台 shell 交给 Hana 原生。
- **PTC 审批超时**：Hana `codemode` 默认 60 秒、最长 120 秒，不照搬上游 600 秒；交互式工具直接调用，长任务拆成多个脚本并先落盘中间结果。
- **32K–1M 窗口兼容**：不硬编码窗口大小或压缩参数，交给 Hana 原生压缩。

## 怎么用

1. 从 Hana 卡片中心打开 **CC-Flash 底板**，把卡片钉到 E 区或拆成窄窗。
2. 在「角色创建」里选底板、填名称、决定是否启用本机全部技能、决定模型跟随默认还是指定。
3. 点「创建并同步到 Hana」。角色会直接出现在 Hana 本体，技能和模型按面板选择落盘。
4. 在「角色管理」里查看 CC-Flash 角色和其他角色：点「套用」，先选补充或覆盖，再选标准、PTC 或轻量；补充保留原提示词并追加底板，覆盖替换原提示词。还可以预览、撤销、删除。底板随上游更新；需要额外要求时，直接在 Hana 助手界面改这个角色。所有写入先备份，只改带 `ccflash:*` 标记的段落。

## 装好后 3 步验收

1. **标准 · 计划纪律**：新建标准角色，输入“先规划，不要改文件”，确认它只读探索并给出计划。
2. **PTC · 并行批处理**：在 PTC 角色里让它用 `codemode` 同时读取两个文件并统计行数，确认一个脚本完成、只回精简结果。
3. **标准 · 创造模式内省**：让它检查 Hana 当前的扩展/应用、技能或工具能力，确认它先查公开能力，不猜 DSH 专属 API。

## 给别人安装

正式安装包在 `outputs/app/app-ccflash-manager-0.0.1.zip`，由 Hana 官方打包器生成，`manifest.json` 在压缩包根目录。

对方在 Hana 的扩展/应用管理里选择安装本地包即可。首次安装会要求确认：

- 出站网络（GitHub 版本检查、本机 Hana REST）
- 读取/管理角色
- 启动受管子进程（用于模型配置和读取本机服务信息）

角色数据留在 Hana 自己的 `~/.hanako/agents`；App 的备份和上游快照在
`~/.hanako/app-data/ccflash-manager`，卸载 App 不会删除这个数据目录。

也可以把下面这段直接发给 Hana 或本地 Agent，让它帮你检查并安装：

```text
请帮我安装 CC-Flash for Hana 的本地 App 包（outputs/app/app-ccflash-manager-0.0.1.zip）。
先确认 manifestVersion 是 2、包内 manifest.json 在根目录；再通过 Hana 的扩展/应用管理安装。
安装后打开「CC-Flash 底板」卡片，不要修改 Hana 宿主源码，也不要覆盖我已有的非 ccflash 角色内容。
最后提醒我按 README 的「装好后 3 步验收」检查标准、PTC 和创造模式内省。
```

## CLI

```powershell
node scripts/ccflash.mjs status
node scripts/ccflash.mjs catalog
node scripts/ccflash.mjs install --preset standard --name "CC-Flash · 标准"
node scripts/ccflash.mjs preview --agent <id> --preset standard
node scripts/ccflash.mjs apply --agent <id> --preset standard
node scripts/ccflash.mjs apply --agent <id> --preset standard --mode replace
node scripts/ccflash.mjs revert --agent <id>
node scripts/ccflash.mjs model --agent <id> --follow
node scripts/ccflash.mjs upgrade
node scripts/ccflash.mjs upstream check
node scripts/ccflash.mjs upstream fetch --ref v1.0.3
node scripts/ccflash.mjs upstream sync
```

自动更新只负责人格和纪律内容。工具列表、运行层、`preset.yml` 或 `cordis.patch.yml`
发生变化时，面板会标记「内容已同步 · 机制待适配」，不会擅自改 Hana 的工具配置。

## 校验

```powershell
node scripts/check-app.mjs
node --test test/engine.test.mjs
```

## 文档

- `docs/决策.md`：为什么这样移植、哪些边界是故意的。
- `docs/上游机制对照.md`：上游人格、对话引导、工具面、运行机制逐项对照。
- `docs/升级 SOP.md`：跟随上游检测、自动覆盖、机制标记、人工适配、重放和回滚。
- `docs/验收记录.md`：本机实测结果和已知限制。
