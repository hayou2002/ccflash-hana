import path from "node:path";
import process from "node:process";
import fs from "node:fs";
import os from "node:os";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { defineApp } from "./sdk/app-contract/server-client.js";
import { CcflashEngine } from "./lib/engine.mjs";
import { discoverHana, HanaRest } from "./lib/hana-rest.mjs";

export const name = "ccflash-manager";

const APP_DIR = path.dirname(fileURLToPath(import.meta.url));
const PRESETS_DIR = path.join(APP_DIR, "presets");
const VERSION_MAP = path.join(APP_DIR, "version-map.json");
const APP_VERSION = JSON.parse(fs.readFileSync(path.join(APP_DIR, "manifest.json"), "utf8")).version;

function cleanEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  delete env.NODE_OPTIONS;
  return env;
}

function runNode(args, { reads = [], writes = [] } = {}) {
  return new Promise((resolve, reject) => {
    const argv = [];
    if (typeof process.permission === "object" && process.permission !== null) {
      argv.push("--permission");
      for (const dir of new Set(reads.filter(Boolean))) argv.push(`--allow-fs-read=${dir}`);
      for (const dir of new Set(writes.filter(Boolean))) argv.push(`--allow-fs-write=${dir}`);
    }
    argv.push(...args);
    const child = spawn(process.execPath, argv, {
      windowsHide: true,
      env: cleanEnv(),
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(stderr.trim() || `model-mode exited ${code}`));
    });
  });
}

async function resolveLaunchConfig(sdk) {
  const number = (value) => {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  };
  const text = (value) => (value === undefined || value === null ? "" : String(value).trim());
  let port = number(process.env.HANA_PORT || process.env.HANA_SERVER_PORT);
  let token = text(process.env.HANA_TOKEN || process.env.HANA_SERVER_TOKEN);
  let home = text(process.env.HANA_HOME);
  if ((!port || !token) && sdk?.launchArgs?.get) {
    const read = (key) => sdk.launchArgs.get(key).catch(() => null);
    const [ports, tokens, homes] = await Promise.all([
      Promise.all(["hanaPort", "port", "serverPort"].map(read)),
      Promise.all(["hanaToken", "token", "serverToken"].map(read)),
      Promise.all(["hanaHome", "home"].map(read)),
    ]);
    if (!port) {
      for (const value of ports) {
        if (number(value)) { port = number(value); break; }
      }
    }
    if (!token) {
      for (const value of tokens) {
        if (text(value)) { token = text(value); break; }
      }
    }
    if (!home) {
      for (const value of homes) {
        if (text(value)) { home = text(value); break; }
      }
    }
  }
  if (!port || !token) {
    const args = [path.join(APP_DIR, "runtime", "hana-info.mjs")];
    const dataHome = typeof sdk?.dataDir === "string" && sdk.dataDir
      ? path.resolve(sdk.dataDir, "..", "..")
      : null;
    const reads = [path.join(os.homedir(), ".hanako"), APP_DIR];
    if (dataHome) {
      args.push("--home", dataHome);
      if (!reads.includes(dataHome)) reads.push(dataHome);
    }
    for (let attempt = 0; attempt < 3 && (!port || !token); attempt += 1) {
      try {
        const { stdout } = await runNode(args, { reads });
        const parsed = JSON.parse(stdout.trim());
        if (!port && number(parsed.port)) port = number(parsed.port);
        if (!token && text(parsed.token)) token = text(parsed.token);
        if (!home && text(parsed.home)) home = text(parsed.home);
      } catch {
        // retry below; startup can race the app-host permission handshake
      }
      if (!port || !token) {
        await new Promise((resolve) => setTimeout(resolve, 120));
      }
    }
  }
  return port && token ? { port, token, home: home || null } : null;
}

export default defineApp(async (sdk) => {
  const appData = sdk.dataDir;
  let engine = null;
  let enginePromise = null;
  let hanaHome = null;

  async function buildEngine() {
    const launchCfg = await resolveLaunchConfig(sdk);
    const discovered = discoverHana({ dataDir: appData, launchCfg });
    const rest = new HanaRest({
      ...discovered,
      fetchImpl: typeof sdk?.network?.fetch === "function" ? sdk.network.fetch.bind(sdk.network) : null,
    });
    hanaHome = rest.home || launchCfg?.home || path.resolve(appData, "..", "..");
    return new CcflashEngine({
      rest,
      dataDir: appData,
      presetsDir: PRESETS_DIR,
      appVersion: APP_VERSION,
      versionMapPath: VERSION_MAP,
      hanaHome,
      modelMode: async ({ agentId, follow, model }) => {
        const agentDir = path.join(hanaHome, "agents", agentId);
        const configPath = path.join(agentDir, "config.yaml");
        const args = [path.join(APP_DIR, "runtime", "model-mode.mjs"), "--config", configPath];
        if (follow) args.push("--follow");
        else args.push("--pin", "--id", model.id, "--provider", model.provider);
        await runNode(args, { reads: [APP_DIR, agentDir], writes: [agentDir] });
        return { ok: true };
      },
    });
  }

  function needEngine() {
    if (engine) return Promise.resolve(engine);
    if (!enginePromise) {
      enginePromise = buildEngine().then((value) => {
        engine = value;
        return value;
      }).catch((error) => {
        enginePromise = null;
        throw error;
      });
    }
    return enginePromise;
  }

  async function routeResult(c, work) {
    try {
      const data = await work();
      return c.json({ ok: true, ...data });
    } catch (error) {
      return c.json({ ok: false, error: error?.message || String(error) });
    }
  }

  await sdk.logger.info("ccflash-manager loaded");

  await sdk.routes.register((app) => {
    app.get("/state", async (c) => routeResult(c, async () => {
      const force = new URL(c.req.url).searchParams.get("force") === "1";
      return (await needEngine()).state({ force });
    }));
    app.get("/catalog", async (c) => routeResult(c, async () => {
      const force = new URL(c.req.url).searchParams.get("force") === "1";
      return (await needEngine()).catalog({ force });
    }));

    app.post("/install", async (c) => {
      const body = await c.req.json().catch(() => ({}));
      return routeResult(c, async () => (await needEngine()).install({
        preset: body.preset,
        name: body.name || null,
        yuan: body.yuan || null,
        skills: body.skills || "all",
        tools: Array.isArray(body.tools) ? body.tools : null,
        modelFollow: body.modelFollow !== false,
        model: body.model || null,
      }));
    });

    app.post("/preview", async (c) => {
      const body = await c.req.json().catch(() => ({}));
      return routeResult(c, async () => (await needEngine()).preview({
        agentId: body.agentId,
        preset: body.preset,
        mode: body.mode || "overlay",
      }));
    });

    app.post("/apply", async (c) => {
      const body = await c.req.json().catch(() => ({}));
      return routeResult(c, async () => (await needEngine()).apply({
        agentId: body.agentId,
        preset: body.preset,
        mode: body.mode || "overlay",
        syncConfig: Boolean(body.syncConfig),
        skills: body.skills || null,
        tools: Array.isArray(body.tools) ? body.tools : null,
        model: body.model || null,
      }));
    });

    app.post("/revert", async (c) => {
      const body = await c.req.json().catch(() => ({}));
      return routeResult(c, async () => (await needEngine()).revert({
        agentId: body.agentId,
        restoreConfig: Boolean(body.restoreConfig),
      }));
    });

    app.post("/delete", async (c) => {
      const body = await c.req.json().catch(() => ({}));
      return routeResult(c, async () => (await needEngine()).deleteAgent({ agentId: body.agentId }));
    });

    app.post("/model", async (c) => {
      const body = await c.req.json().catch(() => ({}));
      return routeResult(c, async () => {
        const target = await needEngine();
        if (!target.modelMode) throw new Error("当前版本不支持模型切换");
        if (body.follow) {
          await target.modelMode({ agentId: body.agentId, follow: true });
          return { agentId: body.agentId, follow: true };
        }
        if (!body.model?.id || !body.model?.provider) throw new Error("锁定模型需要 id 和 provider");
        await target.modelMode({ agentId: body.agentId, follow: false, model: body.model });
        return { agentId: body.agentId, follow: false, model: body.model };
      });
    });

    app.post("/upgrade", async (c) => routeResult(c, async () => (await needEngine()).upgrade()));

    app.post("/upstream/check", async (c) => routeResult(c, async () => (await needEngine()).upstreamCheck({
      fetchImpl: typeof sdk?.network?.fetch === "function" ? sdk.network.fetch.bind(sdk.network) : null,
    })));

    app.post("/upstream/fetch", async (c) => {
      const body = await c.req.json().catch(() => ({}));
      return routeResult(c, async () => (await needEngine()).upstreamFetch({
        ref: body.ref || null,
        fetchImpl: typeof sdk?.network?.fetch === "function" ? sdk.network.fetch.bind(sdk.network) : null,
      }));
    });

    app.post("/upstream/sync", async (c) => {
      const body = await c.req.json().catch(() => ({}));
      const queryReplay = new URL(c.req.url).searchParams.get("replay");
      return routeResult(c, async () => (await needEngine()).upstreamSync({
        replay: queryReplay === "0" ? false : body.replay !== false,
        fetchImpl: typeof sdk?.network?.fetch === "function" ? sdk.network.fetch.bind(sdk.network) : null,
      }));
    });
  });
});
