import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const UPSTREAM_REPO = "xling001/dsh-gemini-ccflash";

export const UPSTREAM_PRESET_DIRS = {
  standard: "gemini-ccflash",
  ptc: "gemini-ccflash-ptc",
  minimal: "gemini-ccflash-minimal",
};

const UPSTREAM_FILES = [
  "README.md",
  "cordis.patch.yml",
  ...Object.values(UPSTREAM_PRESET_DIRS).flatMap((dir) => [
    `presets/${dir}/agent.cordis.yml`,
    `presets/${dir}/preset.yml`,
  ]),
];

function sha256(text) {
  const normalized = String(text || "").replace(/\r\n/g, "\n").replace(/\r/g, "\n").trimEnd();
  return crypto.createHash("sha256").update(normalized).digest("hex");
}

async function fetchImpl(fetchImpl_, url, init = {}) {
  const response = await (fetchImpl_ ? fetchImpl_(url, init) : fetch(url, init));
  if (!response.ok) throw new Error(`上游请求失败：HTTP ${response.status} ${url}`);
  return response;
}

function dedent(text) {
  const lines = String(text || "").replace(/\r\n/g, "\n").split("\n");
  const indents = lines
    .filter((line) => line.trim())
    .map((line) => line.match(/^\s*/)[0].length);
  const min = indents.length ? Math.min(...indents) : 0;
  return lines.map((line) => line.slice(min)).join("\n");
}

function extractPersona(text, key) {
  const lines = String(text || "").split(/\r?\n/);
  const start = lines.findIndex((line) => new RegExp(`^\\s{2,}${key}:\\s*\\|-\\s*$`).test(line));
  if (start < 0) return "";
  const baseIndent = lines[start].match(/^\s*/)[0].length;
  const body = [];
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.trim() && line.match(/^\s*/)[0].length <= baseIndent) break;
    body.push(line);
  }
  return dedent(body.join("\n")).trim();
}

function toolIds(text) {
  return [...text.matchAll(/^\s*-\s*id:\s*(tool-[A-Za-z0-9_.-]+)\s*$/gm)].map((match) => match[1]);
}

export function normalizePersonaText(text) {
  return String(text || "")
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.replace(/\s+$/g, ""))
    .filter((line) => line.trim())
    .join("\n");
}

function normalizedLines(text) {
  const normalized = normalizePersonaText(text);
  return normalized ? normalized.split("\n") : [];
}

export function parseUpstreamPreset(text) {
  const source = String(text || "");
  const configText = source
    .split(/\r?\n/)
    .filter((line) => !line.trim().startsWith("#"))
    .join("\n");
  return {
    prefix: extractPersona(source, "prefix"),
    suffix: extractPersona(source, "suffix"),
    tools: toolIds(source),
    includeRuntimeContext: /includeRuntimeContext:\s*true\b/.test(configText),
    completeFalse: /^\s*complete:\s*false\b/m.test(configText),
  };
}

export function personaDelta(basePrefix, nextPrefix) {
  const base = [...new Set(normalizedLines(basePrefix))];
  const next = [...new Set(normalizedLines(nextPrefix))];
  const baseSet = new Set(base);
  const nextSet = new Set(next);
  return {
    added: next.filter((line) => !baseSet.has(line)),
    removed: base.filter((line) => !nextSet.has(line)),
  };
}

const PERSONA_REPLACEMENTS = [
  [
    /^-\s*Deliverables\s*&\s*DSH introspection:.*$/gim,
    "- 交付与 Hana 内省：完成的文件或报告通过会话文件或资源入口交付；做 Hana 扩展、应用、卡片或角色配置时，先查当前公开 SDK、扩展/应用清单和工具目录，不猜 API。",
  ],
  [/DeepSeek Harness/gi, "Hana"],
  [/`?(?<!tools\.)ask_user_question`?/gi, "向用户提问"],
  [/`?(?<!tools\.)web_search`?/gi, "联网搜索"],
  [/`?(?<!tools\.)present`?/gi, "交付入口"],
  [/`?(?<!tools\.)todo_write`?/gi, "待办"],
  [/`?(?<!tools\.)subagent_fork`?/gi, "子代理"],
  [/`?(?<!tools\.)subagents?`?/gi, "子代理"],
  [/`?(?<!tools\.)pwsh`?/gi, "shell"],
  [/`?(?<!tools\.)bash`?/gi, "shell"],
  [/`?tool-jobs`?/gi, "后台任务"],
  [/`?tool-schedule`?/gi, "定时任务"],
  [/`?tool-skill`?/gi, "技能"],
  [/`?(?<!tools\.)skill`?/gi, "技能"],
  [/\bDSH\b/g, "Hana"],
];

const PERSONA_DROP = /(cordis|dsh-doc|run_code|\.dsh|compaction-basic|tool-result-pruner)/i;

const PTC_CODEMODE_SECTION = [
  "## 程序化工具调用（PTC / codemode）",
  "",
  "- 优先把一个逻辑步骤里的独立读取、检索、检查和批量处理合并进一个 `codemode` 脚本；用 `Promise.allSettled` 并发，依赖顺序的编辑按顺序执行。",
  "- `codemode` 是 QuickJS 沙箱，没有 Node、文件系统、网络和定时器；只能通过 `tools.<name>(args)` 调用会话工具，用 `searchTools()` / `describeTool()` 发现未列出的工具。",
  "- 只把精简结果带回上下文：在脚本里过滤、计数、切片；需要更大输出预算时用首行 `// @options: {\"max_output_tokens\": 10000, \"timeout_ms\": 120000}`。",
  "- 单个脚本控制在 120 秒内；长任务拆成多个脚本，每个脚本先落盘中间结果，下一次从结果继续。",
  "- 已完成的工具副作用不会因为后续异常自动回滚；重试前先检查当前状态。",
  "- 交互式工具（向用户提问、计划确认）不要放进 `codemode`，直接调用；Hana codemode 默认 60 秒、最长 120 秒，不是上游的 600 秒。",
  "- 简单单步读取、单次编辑仍可直接调用工具；`codemode` 用于批量、长链路和需要脚本过滤的场景。",
].join("\n");

function stripMarkdownSection(text, headingPrefix) {
  const lines = String(text || "").split("\n");
  const start = lines.findIndex((line) => line.trim().startsWith(headingPrefix));
  if (start < 0) return String(text || "");
  let end = start + 1;
  while (end < lines.length && !/^#{1,2}\s+/.test(lines[end])) end += 1;
  return [...lines.slice(0, start), ...lines.slice(end)].join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

export function sanitizePersonaLine(line, profile = "standard") {
  let text = String(line || "");
  for (const [pattern, replacement] of PERSONA_REPLACEMENTS) {
    text = text.replace(pattern, replacement);
  }
  if (profile === "ptc") {
    text = text
      .replace(/`?run_code`?/gi, "codemode")
      .replace(/Hana PTC/gi, "Hana codemode")
      .replace(/600000/g, "120000");
    if (/workflow-ptc|tool-workflow|tools\.terminal_|await import\(/i.test(text)) return "";
  }
  if (PERSONA_DROP.test(text)) return "";
  const trimmed = text.trimEnd();
  return trimmed === "-" ? "" : trimmed;
}

export function sanitizePersonaText(text, profile = "standard") {
  return String(text || "")
    .split(/\r?\n/)
    .map((line) => sanitizePersonaLine(line, profile))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function buildUpstreamAgents({ prefix, suffix, ref, commit, profile = "standard" }) {
  let sourceSuffix = String(suffix || "");
  if (profile === "ptc") {
    sourceSuffix = stripMarkdownSection(sourceSuffix, "## Programmatic tool calling");
    sourceSuffix = `${PTC_CODEMODE_SECTION}\n\n${sourceSuffix}`;
  }
  const shortCommit = String(commit || "").slice(0, 8);
  const parts = [
    "# CC-Flash 底板",
    `<!-- 自动同步自 ${UPSTREAM_REPO} ${ref} ${shortCommit} -->`,
    "",
    sanitizePersonaText(prefix, profile),
  ];
  const cleanSuffix = sanitizePersonaText(sourceSuffix, profile);
  if (cleanSuffix) {
    parts.push("", "## 运行纪律", "", cleanSuffix);
  }
  return `${parts.join("\n").trim()}\n`;
}

export function buildAddendum({ added, ref, commit }) {
  const lines = (added || []).map(sanitizePersonaLine).filter(Boolean);
  if (lines.length === 0) return "";
  const shortCommit = String(commit || "").slice(0, 8);
  return [
    "## 上游新增规则（自动同步）",
    `<!-- ccflash:upstream:begin ref="${ref}" commit="${shortCommit}" -->`,
    "> 以下内容由 CC-Flash 自动提取自上游人格；与上方中文底板冲突时，以本段为准。",
    "",
    ...lines,
    "<!-- ccflash:upstream:end -->",
  ].join("\n");
}

export function mechanismDiff(base, next) {
  if (!base || !next) {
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
  const baseTools = base.tools || [];
  const nextTools = next.tools || [];
  const toolsAdded = nextTools.filter((id) => !baseTools.includes(id));
  const toolsRemoved = baseTools.filter((id) => !nextTools.includes(id));
  const suffixChanged = normalizePersonaText(base.suffix) !== normalizePersonaText(next.suffix);
  const runtimeChanged = Boolean(base.includeRuntimeContext) !== Boolean(next.includeRuntimeContext)
    || Boolean(base.completeFalse) !== Boolean(next.completeFalse);
  const presetMetaChanged = Boolean(base.hashes?.preset && next.hashes?.preset)
    && base.hashes.preset !== next.hashes.preset;
  const cordisChanged = Boolean(base.hashes?.cordis && next.hashes?.cordis)
    && base.hashes.cordis !== next.hashes.cordis;
  return {
    toolsAdded,
    toolsRemoved,
    suffixChanged,
    runtimeChanged,
    presetMetaChanged,
    cordisChanged,
    any: toolsAdded.length > 0
      || toolsRemoved.length > 0
      || suffixChanged
      || runtimeChanged
      || presetMetaChanged
      || cordisChanged,
  };
}

export async function checkUpstream({ fetchImpl: request, timeoutMs = 20000 } = {}) {
  const headers = { "User-Agent": "ccflash-hana", Accept: "application/vnd.github+json" };
  const get = (url, accept = headers.Accept) => fetchImpl(request, url, {
    headers: { "User-Agent": "ccflash-hana", Accept: accept },
    signal: AbortSignal.timeout(timeoutMs),
  });

  let tag = null;
  let releaseName = null;
  let publishedAt = null;
  try {
    const release = await (await get(`https://api.github.com/repos/${UPSTREAM_REPO}/releases/latest`)).json();
    tag = release.tag_name || null;
    releaseName = release.name || null;
    publishedAt = release.published_at || null;
  } catch {
    // API 限流时退回 Release 页的重定向地址，不需要 token。
    try {
      const raw = request || fetch;
      const page = await raw(`https://github.com/${UPSTREAM_REPO}/releases/latest`, {
        headers: { "User-Agent": "ccflash-hana", Accept: "text/html" },
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
      const location = page.headers?.get?.("location") || page.headers?.location || page.url || "";
      const match = /\/releases\/tag\/([^/?#]+)/.exec(location);
      if (match) tag = decodeURIComponent(match[1]);
    } catch {
      // 保留空值，由调用方提示“尚未检查”
    }
  }
  if (!tag) {
    try {
      const atom = await (await get(`https://github.com/${UPSTREAM_REPO}/releases.atom`, "application/atom+xml")).text();
      const entry = /<entry>[\s\S]*?<title>([^<]+)<\/title>[\s\S]*?<updated>([^<]+)<\/updated>/.exec(atom);
      if (entry) {
        const title = entry[1].trim();
        tag = /(v?\d+\.\d+\.\d+)/.exec(title)?.[1] || title;
        publishedAt = entry[2].trim();
      }
    } catch {
      // 保留空值，继续用 commit 判断
    }
  }

  let commit = null;
  let commitDate = null;
  try {
    const head = await (await get(`https://api.github.com/repos/${UPSTREAM_REPO}/commits/main`)).json();
    commit = head.sha || null;
    commitDate = head.commit?.committer?.date || null;
  } catch {
    try {
      const atom = await (await get(`https://github.com/${UPSTREAM_REPO}/commits/main.atom`, "application/atom+xml")).text();
      commit = /Commit\/([0-9a-f]{40})/.exec(atom)?.[1] || null;
      commitDate = /<updated>([^<]+)<\/updated>/.exec(atom)?.[1] || null;
    } catch {
      commit = null;
    }
  }

  return {
    repo: UPSTREAM_REPO,
    tag,
    releaseName,
    publishedAt,
    commit,
    commitDate,
    checkedAt: new Date().toISOString(),
  };
}

export async function fetchUpstreamSnapshot({ fetchImpl: request, dataDir, ref = "main" } = {}) {
  const target = path.join(dataDir, "upstream", ref.replace(/[^A-Za-z0-9._-]/g, "_"));
  fs.mkdirSync(target, { recursive: true });
  const files = {};
  for (const relative of UPSTREAM_FILES) {
    const url = `https://raw.githubusercontent.com/${UPSTREAM_REPO}/${ref}/${relative}`;
    const response = await fetchImpl(request, url, {
      headers: { "User-Agent": "ccflash-hana" },
      signal: AbortSignal.timeout(30000),
    });
    if (!response.ok) {
      throw new Error(`上游文件读取失败：${relative}（HTTP ${response.status}）`);
    }
    const text = await response.text();
    const destination = path.join(target, relative);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.writeFileSync(destination, text, "utf8");
    files[relative] = { bytes: Buffer.byteLength(text), sha256: sha256(text) };
  }
  const sources = Object.fromEntries(
    Object.entries(UPSTREAM_PRESET_DIRS).map(([id, dir]) => [
      id,
      {
        agent: fs.readFileSync(path.join(target, `presets/${dir}/agent.cordis.yml`), "utf8"),
        preset: fs.readFileSync(path.join(target, `presets/${dir}/preset.yml`), "utf8"),
      },
    ]),
  );
  const parsed = Object.fromEntries(
    Object.entries(sources).map(([id, source]) => [id, parseUpstreamPreset(source.agent)]),
  );
  const summary = {
    ref,
    fetchedAt: new Date().toISOString(),
    files,
    parsed,
    hashes: {
      cordis: files["cordis.patch.yml"].sha256,
      ...Object.fromEntries(
        Object.entries(UPSTREAM_PRESET_DIRS).map(([id, dir]) => [
          id,
          {
            agent: files[`presets/${dir}/agent.cordis.yml`].sha256,
            preset: files[`presets/${dir}/preset.yml`].sha256,
          },
        ]),
      ),
    },
    personas: Object.fromEntries(
      Object.entries(sources).map(([id, source]) => [
        id,
        {
          prefixChars: extractPersona(source.agent, "prefix").length,
          suffixChars: extractPersona(source.agent, "suffix").length,
        },
      ]),
    ),
    tools: Object.fromEntries(
      Object.entries(sources).map(([id, source]) => [id, toolIds(source.agent)]),
    ),
    presetMeta: Object.fromEntries(
      Object.entries(sources).map(([id, source]) => [id, source.preset]),
    ),
  };
  fs.writeFileSync(path.join(target, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`, "utf8");
  return { dir: target, summary };
}

export function compareSummaries(previous, next) {
  if (!previous || !next) return null;
  const added = (key) => next.tools?.[key]?.filter((id) => !previous.tools?.[key]?.includes(id)) || [];
  const removed = (key) => previous.tools?.[key]?.filter((id) => !next.tools?.[key]?.includes(id)) || [];
  const delta = (key, field) => (next.personas?.[key]?.[field] || 0) - (previous.personas?.[key]?.[field] || 0);
  return {
    standard: {
      toolsAdded: added("standard"),
      toolsRemoved: removed("standard"),
      prefixDelta: delta("standard", "prefixChars"),
      suffixDelta: delta("standard", "suffixChars"),
    },
    ptc: {
      toolsAdded: added("ptc"),
      toolsRemoved: removed("ptc"),
      prefixDelta: delta("ptc", "prefixChars"),
      suffixDelta: delta("ptc", "suffixChars"),
    },
    minimal: {
      toolsAdded: added("minimal"),
      toolsRemoved: removed("minimal"),
      prefixDelta: delta("minimal", "prefixChars"),
      suffixDelta: delta("minimal", "suffixChars"),
    },
  };
}
