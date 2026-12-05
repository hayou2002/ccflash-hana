#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  checkUpstream,
  fetchUpstreamSnapshot,
  parseUpstreamPreset,
  UPSTREAM_PRESET_DIRS,
  UPSTREAM_REPO,
} from "../ccflash-manager/lib/upstream.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PRESETS = path.join(ROOT, "ccflash-manager", "presets");
const VERSION_MAP = path.join(ROOT, "ccflash-manager", "version-map.json");

function parseArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith("--")) continue;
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

function sha256(text) {
  const normalized = String(text || "").replace(/\r\n/g, "\n").replace(/\r/g, "\n").trimEnd();
  return crypto.createHash("sha256").update(normalized).digest("hex");
}

function curlFetch(url, init = {}) {
  const binary = process.platform === "win32" ? "curl.exe" : "curl";
  const args = ["-fsSL", "--max-time", "30", "-A", "ccflash-hana"];
  for (const [key, value] of Object.entries(init.headers || {})) {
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

function localSnapshot(dir, ref) {
  const read = (relative) => fs.readFileSync(path.join(dir, relative), "utf8");
  const files = { "cordis.patch.yml": read("cordis.patch.yml") };
  for (const presetDir of Object.values(UPSTREAM_PRESET_DIRS)) {
    files[`presets/${presetDir}/agent.cordis.yml`] = read(`presets/${presetDir}/agent.cordis.yml`);
    files[`presets/${presetDir}/preset.yml`] = read(`presets/${presetDir}/preset.yml`);
  }
  const hashes = Object.fromEntries(
    Object.entries(files).map(([relative, text]) => [relative, { bytes: Buffer.byteLength(text), sha256: sha256(text) }]),
  );
  const sources = Object.fromEntries(
    Object.entries(UPSTREAM_PRESET_DIRS).map(([id, presetDir]) => [
      id,
      {
        agent: files[`presets/${presetDir}/agent.cordis.yml`],
        preset: files[`presets/${presetDir}/preset.yml`],
      },
    ]),
  );
  return {
    summary: {
      ref,
      fetchedAt: new Date().toISOString(),
      files: hashes,
      parsed: Object.fromEntries(
        Object.entries(sources).map(([id, source]) => [id, parseUpstreamPreset(source.agent)]),
      ),
      hashes: {
        cordis: hashes["cordis.patch.yml"].sha256,
        ...Object.fromEntries(
          Object.entries(UPSTREAM_PRESET_DIRS).map(([id, presetDir]) => [
            id,
            {
              agent: hashes[`presets/${presetDir}/agent.cordis.yml`].sha256,
              preset: hashes[`presets/${presetDir}/preset.yml`].sha256,
            },
          ]),
        ),
      },
    },
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const latest = args.ref || args.from ? null : await checkUpstream({ fetchImpl: curlFetch });
  const ref = args.ref || latest?.tag || latest?.commit || "main";
  const commit = args.commit || latest?.commit || null;
  const snapshot = args.from
    ? localSnapshot(path.resolve(args.from), ref)
    : await fetchUpstreamSnapshot({
      fetchImpl: curlFetch,
      dataDir: fs.mkdtempSync(path.join(os.tmpdir(), "ccflash-baseline-")),
      ref,
    });

  for (const id of ["standard", "ptc", "minimal"]) {
    const parsed = snapshot.summary.parsed?.[id];
    if (!parsed) throw new Error(`快照缺少 ${id} 人格`);
    const record = {
      schema: 1,
      repo: UPSTREAM_REPO,
      ref,
      commit,
      fetchedAt: snapshot.summary.fetchedAt,
      prefix: parsed.prefix,
      suffix: parsed.suffix,
      tools: parsed.tools,
      includeRuntimeContext: parsed.includeRuntimeContext,
      completeFalse: parsed.completeFalse,
      hashes: {
        agent: snapshot.summary.hashes?.[id]?.agent || null,
        preset: snapshot.summary.hashes?.[id]?.preset || null,
        cordis: snapshot.summary.hashes?.cordis || null,
      },
    };
    fs.writeFileSync(
      path.join(PRESETS, id, "upstream-base.json"),
      `${JSON.stringify(record, null, 2)}\n`,
      "utf8",
    );
    console.log(`${id}: ${ref} ${parsed.prefix.length} 字人格，${parsed.tools.length} 个 tool-*`);
  }

  const versionMap = JSON.parse(fs.readFileSync(VERSION_MAP, "utf8"));
  versionMap.adaptedUpstream = {
    repo: UPSTREAM_REPO,
    tag: ref.startsWith("v") ? ref : (latest?.tag || null),
    commit,
    checkedAt: new Date().toISOString(),
  };
  versionMap.presets = Object.fromEntries(
    ["standard", "ptc", "minimal"].map((id) => [
      id,
      JSON.parse(fs.readFileSync(path.join(PRESETS, id, "meta.json"), "utf8")).promptVersion,
    ]),
  );
  fs.writeFileSync(VERSION_MAP, `${JSON.stringify(versionMap, null, 2)}\n`, "utf8");
  console.log(`已更新 version-map.json：${ref}`);
}

main().catch((error) => {
  console.error(error?.message || error);
  process.exitCode = 1;
});
