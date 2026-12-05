/**
 * hana-card.js — Hana 管理卡片共用的前端工具
 *
 * 从 voice-input / voice-reader 0.0.2 的 ui/card.js 抽出的公共部分。
 * 只处理「取元素、写状态、调 App 路由」这类与业务无关的事，
 * 不认识任何协议、方案、模型。
 *
 * 用法：
 *   import { createCardKit } from "./hana-card.js";
 *   const kit = createCardKit({ route: "/api/apps/my-app/routes", hana });
 *   const data = await kit.api("/state");
 *
 * 不传 `hana` 时自动回退到同源 fetch，方便在普通浏览器里预览卡片。
 */

/**
 * @param {object} options
 * @param {string} options.route App 路由前缀，例如 `/api/apps/voice-reader/routes`
 * @param {object} [options.hana] Hana SDK 实例（sdk.js 导出的 hana）
 * @param {string} [options.errorText] 连不上服务时的提示
 */
export function createCardKit({ route, hana = null, errorText = "无法连接到 App 服务" }) {
  const $ = (id) => document.getElementById(id);

  async function rawFetch(path, init = {}) {
    const options = {
      ...init,
      headers: {
        ...(init.body ? { "Content-Type": "application/json" } : {}),
        ...(init.headers || {}),
      },
    };
    if (typeof hana?.api?.fetch === "function") return hana.api.fetch(path, options);
    return fetch(`${route}${path}`, { credentials: "same-origin", ...options });
  }

  /**
   * 调 App 路由并解析 JSON。
   * 统一把「HTTP 非 2xx」和「业务 ok:false」都抛成 Error，
   * 调用方只需要 try/catch 一次。
   */
  async function api(path, init = {}) {
    let response;
    try {
      response = await rawFetch(path, init);
    } catch (error) {
      throw new Error(error?.message || errorText);
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok || data?.ok === false) {
      throw new Error(data?.error || data?.message || `请求失败（HTTP ${response.status}）`);
    }
    return data;
  }

  const get = (path) => api(path);
  const post = (path, body = {}) => api(path, { method: "POST", body: JSON.stringify(body) });
  const put = (path, body = {}) => api(path, { method: "PUT", body: JSON.stringify(body) });
  const del = (path, body = {}) => api(path, { method: "DELETE", body: JSON.stringify(body) });

  function node(tag, className, text) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text !== undefined && text !== null) element.textContent = text;
    return element;
  }

  function setText(id, text) {
    const element = $(id);
    if (element) element.textContent = text;
  }

  /** 徽标：写文字并切换 ok / bad / warn 三种语气类。 */
  function setBadge(element, text, tone = "") {
    if (!element) return;
    element.textContent = text;
    element.classList.remove("ok", "bad", "warn");
    if (tone) element.classList.add(tone);
  }

  /** 提示行：空文字时自动隐藏。 */
  function setHint(id, text, tone = "") {
    const element = $(id);
    if (!element) return;
    element.hidden = !text;
    element.textContent = text || "";
    element.classList.remove("ok", "bad", "warn");
    if (text && tone) element.classList.add(tone);
  }

  /**
   * 按钮忙碌态：进入时记下原文案，退出时原样还原。
   * label 省略时沿用默认「处理中…」。
   */
  function setBusy(button, busy, label = "处理中…") {
    if (!button) return;
    if (busy) {
      if (!button.dataset.idleLabel) button.dataset.idleLabel = button.textContent;
      button.textContent = label;
      button.disabled = true;
      button.setAttribute("aria-busy", "true");
      return;
    }
    if (button.dataset.idleLabel) button.textContent = button.dataset.idleLabel;
    delete button.dataset.idleLabel;
    button.disabled = false;
    button.removeAttribute("aria-busy");
  }

  /**
   * 顶栏横幅提示，可选自动消失。
   * 容器需是 `<p id="banner" class="banner" role="status" hidden>`。
   */
  function setBanner(text, tone = "") {
    const element = $("banner");
    if (!element) return;
    element.hidden = !text;
    element.textContent = text || "";
    element.classList.remove("ok", "bad", "warn");
    if (tone) element.classList.add(tone);
  }

  /** setBanner + 4.2 秒后自动收起；连续调用只保留最后一次计时。 */
  function notify(text, tone = "", timeout = 4200) {
    setBanner(text, tone);
    window.clearTimeout(notify.timer);
    if (!text) return;
    notify.timer = window.setTimeout(() => setBanner(""), timeout);
  }

  /** 字节数 → 人类可读，1024 进制，最多一位小数。 */
  function formatBytes(bytes) {
    const value = Number(bytes) || 0;
    if (value < 1024) return `${value} B`;
    if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
    if (value < 1024 ** 3) return `${(value / 1024 ** 2).toFixed(1)} MB`;
    return `${(value / 1024 ** 3).toFixed(2)} GB`;
  }

  /** 时间戳 → `MM-DD HH:mm`，非法值给「—」。 */
  function displayDate(value) {
    if (!value) return "—";
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return "—";
    return date.toLocaleString("zh-CN", {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
  }

  /** 取单选组当前值。 */
  const pick = (name) =>
    document.querySelector(`input[name="${name}"]:checked`)?.value || "";

  /** 按值勾选单选组。 */
  function check(name, value) {
    const input = document.querySelector(`input[name="${name}"][value="${value}"]`);
    if (input) input.checked = true;
  }

  /** 包装事件回调：补丁/业务代码抛错时只记日志，不打断宿主页面。 */
  function guard(fn, label = "card") {
    return (...args) => {
      try {
        const result = fn(...args);
        if (result && typeof result.catch === "function") {
          result.catch((error) => console.error(`[${label}]`, error));
        }
        return result;
      } catch (error) {
        console.error(`[${label}]`, error);
        return undefined;
      }
    };
  }

  return {
    $,
    api,
    get,
    post,
    put,
    del,
    node,
    setText,
    setBadge,
    setHint,
    setBusy,
    setBanner,
    notify,
    formatBytes,
    displayDate,
    pick,
    check,
    guard,
  };
}
