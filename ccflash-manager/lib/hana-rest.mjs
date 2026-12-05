import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function unique(values) {
  return [...new Set(values.filter(Boolean))];
}

export function hanaHomeCandidates({ dataDir, env = process.env, extra = [] } = {}) {
  const homes = [];
  homes.push(env.HANA_HOME, env.HANA_DIR, env.HANAKO_HOME);
  homes.push(...extra);
  if (dataDir) homes.push(path.resolve(dataDir, "..", ".."));
  homes.push(path.join(os.homedir(), ".hanako"));
  return unique(
    homes
      .map((value) => (value === undefined || value === null ? "" : String(value).trim()))
      .filter((value) => value && value !== "undefined" && value !== "null"),
  );
}

export function findServerInfo(homes) {
  for (const home of homes) {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(home, "server-info.json"), "utf8"));
      if (raw?.port && raw?.token) {
        return {
          base: `http://127.0.0.1:${raw.port}`,
          token: raw.token,
          home,
          version: raw.version || null,
        };
      }
    } catch {
      // try the next candidate
    }
  }
  return null;
}

export function probeHanaHomes(homes) {
  return homes.map((home) => {
    const file = path.join(home, "server-info.json");
    try {
      const raw = JSON.parse(fs.readFileSync(file, "utf8"));
      return `${file} => port=${Boolean(raw?.port)} token=${Boolean(raw?.token)}`;
    } catch (error) {
      return `${file} => ${error?.code || error?.message || "unreadable"}`;
    }
  });
}

export function discoverHana({ dataDir, launchCfg = null, env = process.env, extra = [] } = {}) {
  if (launchCfg?.port && launchCfg?.token) {
    return {
      base: `http://127.0.0.1:${launchCfg.port}`,
      token: launchCfg.token,
      home: launchCfg.home || null,
      version: null,
      via: "launch",
    };
  }
  const found = findServerInfo(hanaHomeCandidates({ dataDir, env, extra }));
  if (!found) {
    const probes = probeHanaHomes(hanaHomeCandidates({ dataDir, env, extra }));
    if (probes.some((line) => /ERR_ACCESS_DENIED|EACCES|EPERM/.test(line))) {
      throw new Error(
        "读取 Hana 本机服务信息被系统拒绝。请重启 Hana 桌面端后再打开面板；若仍失败，重新安装本应用。",
      );
    }
    throw new Error(
      `找不到 Hana 的本机服务信息（server-info.json）。请先启动 Hana 桌面端。已尝试：${probes.join("；")}`,
    );
  }
  return { ...found, via: "probe" };
}

export class HanaRest {
  constructor({ base, token, fetchImpl = null, timeoutMs = 30000 }) {
    this.base = base.replace(/\/+$/, "");
    this.token = token;
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
  }

  static from(options = {}) {
    return new HanaRest(discoverHana(options));
  }

  async request(apiPath, { method = "GET", body, timeoutMs } = {}) {
    const init = {
      method,
      headers: { Authorization: `Bearer ${this.token}` },
      signal: AbortSignal.timeout(timeoutMs || this.timeoutMs),
    };
    if (body !== undefined) {
      init.headers["Content-Type"] = "application/json; charset=utf-8";
      init.body = JSON.stringify(body);
    }
    const url = `${this.base}${apiPath}`;
    let response;
    try {
      response = this.fetchImpl
        ? await this.fetchImpl(url, init)
        : await fetch(url, init);
    } catch (error) {
      throw new Error(`连接本机 Hana 失败：${error?.message || error}`);
    }
    const text = await response.text();
    let data = {};
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = { raw: text };
      }
    }
    if (!response.ok || data?.ok === false || data?.error) {
      const detail = data?.error || data?.message || data?.raw || `HTTP ${response.status}`;
      throw new Error(`${detail}（${method} ${apiPath}）`);
    }
    return data;
  }

  listAgents() {
    return this.request("/api/agents");
  }

  createAgent({ name, id, yuan }) {
    return this.request("/api/agents", { method: "POST", body: { name, id, yuan } });
  }

  deleteAgent(id) {
    return this.request(`/api/agents/${encodeURIComponent(id)}`, { method: "DELETE" });
  }

  getConfig(id) {
    return this.request(`/api/agents/${encodeURIComponent(id)}/config`);
  }

  updateConfig(id, partial) {
    return this.request(`/api/agents/${encodeURIComponent(id)}/config`, {
      method: "PUT",
      body: partial,
    });
  }

  getIdentity(id) {
    return this.request(`/api/agents/${encodeURIComponent(id)}/identity`);
  }

  setIdentity(id, content) {
    return this.request(`/api/agents/${encodeURIComponent(id)}/identity`, {
      method: "PUT",
      body: { content },
    });
  }

  getAgentsMd(id) {
    return this.request(`/api/agents/${encodeURIComponent(id)}/agents-md`);
  }

  setAgentsMd(id, content) {
    return this.request(`/api/agents/${encodeURIComponent(id)}/agents-md`, {
      method: "PUT",
      body: { content },
    });
  }

  setPublicAgentsMd(id, content) {
    return this.request(`/api/agents/${encodeURIComponent(id)}/public-agents-md`, {
      method: "PUT",
      body: { content },
    });
  }

  async getSkills(id) {
    const data = await this.request(`/api/skills?agentId=${encodeURIComponent(id)}`);
    return Array.isArray(data.skills) ? data.skills : [];
  }

  setSkills(id, enabled) {
    return this.request(`/api/agents/${encodeURIComponent(id)}/skills`, {
      method: "PUT",
      body: { enabled },
    });
  }
}
