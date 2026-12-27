"use strict";
/* 我的花园世界 · 托管控制台 2.0
 * 信息架构：总览（双账号一屏）/ 设置 / 日志 / 活动 / 兑换码 / 账号。
 * 数据走 /api/v2/*（统一信封），总览经 SSE 实时推送，断线自动轮询兜底。
 * ?demo=1 使用内置演示数据（不发请求，用于截图与体验）。 */
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const DEMO = new URLSearchParams(location.search).get("demo") === "1";
const esc = (v) => String(v ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const fmt = (n) => (n == null || n === "" ? "—" : Number.isFinite(Number(n)) ? Number(n).toLocaleString("zh-CN") : String(n));
const fmtTime = (t) => {
  if (!t) return "—";
  const d = new Date(typeof t === "number" && t < 1e12 ? t * 1000 : t);
  return Number.isNaN(d.getTime()) ? String(t)
    : d.toLocaleString("zh-CN", { hour12: false, month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
};
const clone = (o) => JSON.parse(JSON.stringify(o ?? {}));
/* 本地素材小图标（可选）：有图行内辅助识别，无图/加载失败纯文字，不留占位 */
const STAT_ICON = { gld: 11, exp: 2, dmd: 1, speed_up_card: 1001 };
function iconHtml(itemId, cls = "ico", blank = false) {
  const m = state.icons;
  if (!m?.available || itemId == null) return "";
  const url = m.items?.[itemId] || m.flowers?.[itemId] || m.seeds?.[itemId];
  if (url) return `<img class="${cls}" src="${esc(url)}" alt="" loading="lazy" decoding="async" onerror="this.remove()">`;
  return blank ? `<span class="${cls}"></span>` : ""; // 仓库列表对齐用，不显示破图
}
const getPath = (o, p) => p.split(".").reduce((x, k) => (x == null ? undefined : x[k]), o);
function setPath(o, p, v) {
  const ks = p.split(".");
  let x = o;
  for (const k of ks.slice(0, -1)) { if (typeof x[k] !== "object" || x[k] == null) x[k] = {}; x = x[k]; }
  x[ks[ks.length - 1]] = v;
}

const state = {
  user: null, overview: null, accountId: null, view: "overview",
  scheduler: true, presets: [],
  schema: null, config: null, configSaved: null, configAccountId: null,
  group: localStorage.getItem("garden2-group") || "all",
  search: "", openCards: new Set(), onlyEnabled: false, onlyFavorites: false,
  favorites: new Set(JSON.parse(localStorage.getItem("garden2-favorites") || "[]")),
  runs: [], runId: null, logFilter: "all", logSearch: "", logAccount: "all",
  redeemAccountId: null, redeemFilter: "all",
  icons: null, warehouseOpen: new Set(),
  dailyCache: {}, sse: null, pollTimer: null, logTimer: null,
  catalogs: null,
};

/* ------------------------------------------------------------ 主题 */
$("#theme-btn").addEventListener("click", () => {
  const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
  document.documentElement.dataset.theme = next;
  localStorage.setItem("garden2-theme", next);
});

/* ------------------------------------------------------------ API */
async function api(path, opts = {}) {
  if (DEMO) return demoApi(path, opts);
  const r = await fetch(path, {
    headers: { "Content-Type": "application/json" },
    method: opts.method || "GET",
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok || data.ok === false)
    throw Object.assign(new Error(data.error?.message || `请求失败 (${r.status})`), { status: r.status });
  return data.data;
}
let toastTimer = null;
function toast(msg) {
  const t = $("#toast");
  t.textContent = msg;
  t.classList.remove("hide");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add("hide"), 3400);
}
const skeletonHtml = (n = 2) => Array.from({ length: n }, () =>
  '<div class="card skeleton" aria-hidden="true"><div class="sk-line w40"></div><div class="sk-line w80"></div><div class="sk-line w60"></div></div>').join("");

/* ------------------------------------------------------------ 导航 */
const NAV = [
  ["overview", "总览", '<path d="M3 11.5 12 4l9 7.5"/><path d="M5.5 10v9.5h13V10"/>'],
  ["settings", "设置", '<circle cx="12" cy="12" r="3.2"/><path d="M12 2.8v3M12 18.2v3M2.8 12h3M18.2 12h3M5.5 5.5l2.1 2.1M16.4 16.4l2.1 2.1M18.5 5.5l-2.1 2.1M7.6 16.4l-2.1 2.1"/>'],
  ["logs", "日志", '<path d="M6 3h9l4 4v14H6z"/><path d="M9 9h6M9 13h6M9 17h4"/>'],
  ["activities", "活动", '<path d="M12 3v3M12 6c-3 0-5 2-5 4.5C7 13 9 14 12 14s5-1 5-3.5C17 8 15 6 12 6z"/><path d="M12 14v7M8 21h8"/>'],
  ["redeem", "兑换码", '<path d="M4 8a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v2a2.5 2.5 0 0 0 0 5v1a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-1a2.5 2.5 0 0 0 0-5z"/><path d="M13 6v2M13 11v2M13 16v2"/>'],
  ["account", "账号", '<circle cx="12" cy="8" r="3.6"/><path d="M4.5 20c1.4-3.4 4.2-5 7.5-5s6.1 1.6 7.5 5"/>'],
];
function renderNav() {
  $("#sidenav").innerHTML = NAV.map(([key, label, paths]) => `
    <button class="nav-item ${state.view === key ? "active" : ""}" data-view="${key}">
      <svg viewBox="0 0 24 24" width="21" height="21" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${paths}</svg>
      <span>${label}</span>
    </button>`).join("");
  $$("#sidenav .nav-item").forEach((b) => b.addEventListener("click", () => switchView(b.dataset.view)));
}
function switchView(view) {
  state.view = view;
  localStorage.setItem("garden2-view", view);
  renderNav();
  for (const [key] of NAV) $(`#view-${key}`).classList.toggle("hide", key !== view);
  clearInterval(state.logTimer);
  ({ overview: loadOverview, settings: loadSettings, logs: loadLogs,
     activities: loadActivities, redeem: loadRedeem, account: loadAccount })[view]?.();
  window.scrollTo({ top: 0 });
}
const accounts = () => state.overview?.accounts || [];
const accountById = (id) => accounts().find((a) => a.id === id) || null;
function accountSelectHtml(id, selected) {
  return `<select class="account-select" id="${id}" aria-label="选择账号">
    ${accounts().map((a) => `<option value="${a.id}" ${a.id === selected ? "selected" : ""}>${esc(a.nick || a.gameUser)}</option>`).join("")}
  </select>`;
}

/* ------------------------------------------------------------ 总览 */
const LAND_SEGMENTS = [
  ["ripe", "已成熟", "#e2728c"], ["growing", "生长中", "#7fb069"],
  ["needWater", "待浇水", "#7db8d9"], ["empty", "空地", "#ddd0ae"],
];
function landHtml(a) {
  if (!a.land || !a.land.total)
    return `<div class="land-strip"><div class="muted small">${a.run && !state.scheduler ? "验证模式不持有游戏会话，土地数据在正式端口显示" : a.run ? "游戏会话连接中，土地数据稍后出现…" : "未运行，暂无土地数据"}</div></div>`;
  const total = a.land.total;
  return `<div class="land-strip">
    <div class="land-bar">${LAND_SEGMENTS.map(([k, , color]) => {
      const n = Number(a.land[k]) || 0;
      return n ? `<i style="width:${(n / total) * 100}%;background:${color}"></i>` : "";
    }).join("")}</div>
    <div class="land-legend"><span>共 ${fmt(total)} 块</span>${LAND_SEGMENTS.map(([k, label, color]) =>
      `<span><span class="dot" style="background:${color}"></span>${label} ${fmt(a.land[k] || 0)}</span>`).join("")}</div>
  </div>`;
}
function sparkHtml(accountId) {
  const daily = state.dailyCache[accountId];
  if (!daily || daily.length < 2) return "";
  const vals = daily.map((d) => Number(d.gld) || 0);
  const max = Math.max(...vals, 1);
  const pts = vals.map((v, i) => `${(i / (vals.length - 1)) * 100},${40 - (v / max) * 34}`).join(" ");
  return `<div class="spark" title="近 ${vals.length} 天金币收益">
    <svg viewBox="0 0 100 44" preserveAspectRatio="none">
      <polyline points="${pts}" fill="none" stroke="var(--green)" stroke-width="2" vector-effect="non-scaling-stroke" stroke-linejoin="round"/>
    </svg>
    <div class="muted small">近 ${vals.length} 天金币收益走势</div></div>`;
}
const fmtRemain = (ms) => {
  const n = Math.max(0, Math.ceil(Number(ms || 0) / 1000));
  if (!n) return "—";
  const h = Math.floor(n / 3600), m = Math.floor((n % 3600) / 60), s = n % 60;
  return `${h ? h + "小时" : ""}${h || m ? m + "分" : ""}${s}秒`;
};
function resourceHtml(a) {
  const r = a.resource;
  if (!r) return "";
  const items = [
    [1, "元宝", r.diamond], [11, "金币", r.gold],
    [7, "水滴", r.water_max ? `${fmt(r.water)}/${fmt(r.water_max)}` : r.water],
    [1001, "加速卡", r.speedup_card],
  ].filter(([, , v]) => v != null);
  if (!items.length) return "";
  return `<div class="res-strip">${items.map(([id, label, v]) =>
    `<span class="res">${iconHtml(id)}<span class="res-k">${label}</span><b>${typeof v === "string" ? v : fmt(v)}</b></span>`).join("")}</div>`;
}
function warehouseHtml(a) {
  const w = a.warehouse;
  if (!w?.items?.length) return "";
  return `<details class="warehouse" data-wh="${a.id}" ${state.warehouseOpen.has(a.id) ? "open" : ""}>
    <summary>仓库物品 · ${fmt(w.totalKinds)} 种（数量前 ${w.items.length}）</summary>
    <div class="wh-grid">${w.items.map((it) =>
      `<div class="wh-item">${iconHtml(it.item_id, "ico ico-lg", true)}<span class="wh-name">${esc(it.name)}</span><span class="wh-count">×${fmt(it.count)}</span></div>`).join("")}</div>
  </details>`;
}
function accountCardHtml(a) {
  const running = !!a.run;
  const today = (a.today || []).slice(0, 6);
  const dbl = a.videoDouble;
  const doubleText = dbl && dbl.active
    ? `⚡ 双倍金币剩余 ${fmtRemain(dbl.remainMs)}`
    : "双倍金币未生效";
  const customerOrdersToday = Number(a.todayOrders?.customer ?? 0);
  return `<article class="card acct-card" data-acct="${a.id}">
    <div class="acct-head">
      <div class="acct-avatar">${running ? "🌸" : "🌱"}</div>
      <div class="grow">
        <div class="acct-name">${esc(a.nick || a.gameUser)}</div>
        <div class="acct-meta">${esc(a.gameUser)}${a.server ? ` · ${esc(a.server)} 区` : ""} · 模块 ${a.modules.enabled}/${a.modules.total}</div>
        <div class="acct-badges">
          ${running
            ? `<span class="badge badge-ok"><span class="pulse"></span> 托管运行中</span>`
            : '<span class="badge">未运行</span>'}
          ${running && a.sessionReady ? '<span class="badge badge-ok">会话已连接</span>'
            : running && !state.scheduler ? '<span class="badge">验证模式</span>'
            : running ? '<span class="badge badge-warn">连接/重连中</span>' : ""}
          ${a.autoStart ? '<span class="badge badge-blue">开机自启</span>' : ""}
        </div>
      </div>
    </div>
    ${a.lastError ? `<div style="padding:12px 18px 0"><div class="alert alert-danger" style="margin:0"><span>⚠️ ${esc(a.lastError)}</span></div></div>` : ""}
    ${landHtml(a)}
    ${resourceHtml(a)}
    <div class="acct-extra">
      <span class="badge ${dbl && dbl.active ? "badge-blue" : ""}" data-double-status>${esc(doubleText)}</span>
      <span class="badge" data-customer-orders-today>今日完成顾客订单 ${fmt(customerOrdersToday)} 单</span>
    </div>
    <div class="acct-today">
      <div class="t-title">今日收益</div>
      ${today.length ? `<div class="gain-grid">${today.map((t) => `
        <div class="gain"><div class="k">${iconHtml(STAT_ICON[t.key], "ico ico-sm")}${esc(t.label)}</div>
        <div class="v ${t.day > 0 ? "pos" : ""}">${t.day > 0 ? "+" : ""}${fmt(t.day)}</div></div>`).join("")}</div>`
        : '<div class="muted small">今天还没有统计到收益，跑完一轮后更新。</div>'}
    </div>
    ${sparkHtml(a.id)}
    ${warehouseHtml(a)}
    <div class="acct-actions">
      ${running
        ? `<button class="btn btn-danger btn-sm" data-act="stop" data-id="${a.id}">停止托管</button>`
        : `<button class="btn btn-primary btn-sm" data-act="start" data-id="${a.id}">启动托管</button>`}
      <button class="btn btn-ghost btn-sm" data-act="settings" data-id="${a.id}">设置</button>
      <button class="btn btn-ghost btn-sm" data-act="logs" data-id="${a.id}">日志</button>
      <span class="grow"></span>
      <label class="row-flex" style="margin:0;font-size:13px"><span>自启</span>
        <span class="switch"><input type="checkbox" data-act="autostart" data-id="${a.id}" ${a.autoStart ? "checked" : ""}><span class="track"></span></span>
      </label>
    </div>
  </article>`;
}
function renderOverview() {
  const el = $("#view-overview");
  const d = state.overview;
  if (!d) { el.innerHTML = `<div class="view-head"><h1>总览</h1></div>${skeletonHtml(2)}`; return; }
  const totals = d.todayTotals || [];
  const heroNums = totals.slice(0, 4);
  el.innerHTML = `
    <div class="view-head"><h1>总览</h1>
      <span class="badge ${d.running ? "badge-ok" : "badge-warn"}">${d.running}/${d.accounts.length} 个账号托管中</span>
      <div class="spacer"></div>
      <button class="btn btn-ghost btn-sm" id="ov-refresh">↻ 刷新</button>
    </div>
    ${d.accounts.length ? `
    <div class="hero">
      <div class="hero-title">今日全账号收益</div>
      <div class="hero-nums">${heroNums.length ? heroNums.map((t) => `
        <div class="num"><div class="v">${t.day > 0 ? "+" : ""}${fmt(t.day)}</div><div class="k">${iconHtml(STAT_ICON[t.key], "ico ico-sm")}${esc(t.label)}</div></div>`).join("")
        : '<div class="num"><div class="v">—</div><div class="k">暂无统计</div></div>'}</div>
      <div class="hero-sub">更新于 ${fmtTime(d.at)} · 总览为纯读取，不会额外登录游戏、不会顶掉托管会话</div>
    </div>
    <div class="account-grid">${d.accounts.map(accountCardHtml).join("")}</div>
    <div class="card">
      <h2>一键预设</h2>
      <p class="muted small" style="margin-top:-6px">应用到上方选中的账号（点账号卡的「设置」切换）。任何预设都不开付费/消耗项，元宝上限清零。</p>
      <div class="row-flex" style="margin:0 0 12px">${accountSelectHtml("preset-account", state.accountId)}</div>
      <div class="preset-row">${state.presets.map((p) => `
        <button class="preset-btn" data-preset="${p.key}">${esc(p.label)}
          <span class="preset-sub">开 ${p.modules} 个模块</span></button>`).join("")}</div>
    </div>`
    : '<div class="card empty">还没有绑定游戏账号，去「账号」页添加。</div>'}`;
  $$("details.warehouse", el).forEach((d) => d.addEventListener("toggle", () => {
    const id = Number(d.dataset.wh);
    if (d.open) state.warehouseOpen.add(id); else state.warehouseOpen.delete(id);
  }));
  $("#ov-refresh")?.addEventListener("click", () => refreshOverview(true));
  const sel = $("#preset-account");
  if (sel) sel.addEventListener("change", () => { state.accountId = Number(sel.value); });
  $$("[data-preset]", el).forEach((b) => b.addEventListener("click", () => applyPreset(b.dataset.preset, b)));
  $$("[data-act]", el).forEach((node) => {
    const id = Number(node.dataset.id);
    if (node.dataset.act === "autostart") {
      node.addEventListener("change", async () => {
        try {
          await api(`/api/v2/accounts/${id}/auto-start`, { method: "POST", body: { autoStart: node.checked } });
          toast("开机自启已" + (node.checked ? "开启" : "关闭"));
          refreshOverview();
        } catch (e) { toast(e.message); node.checked = !node.checked; }
      });
      return;
    }
    node.addEventListener("click", async () => {
      if (node.dataset.act === "settings") { state.accountId = id; state.config = null; return switchView("settings"); }
      if (node.dataset.act === "logs") { state.logAccount = String(id); return switchView("logs"); }
      if (node.dataset.act === "stop" && !confirm("确定停止托管？停止后同时关闭开机自启。")) return;
      node.disabled = true;
      try {
        await api(`/api/v2/accounts/${id}/${node.dataset.act}`, { method: "POST", body: {} });
        toast(node.dataset.act === "start" ? "已启动托管" : "已停止托管");
        refreshOverview(true);
      } catch (e) { toast(e.message); node.disabled = false; }
    });
  });
}
async function refreshOverview(manual = false) {
  try {
    state.overview = await api("/api/v2/overview");
    if (!accounts().some((a) => a.id === state.accountId)) state.accountId = accounts()[0]?.id ?? null;
    if (state.view === "overview") renderOverview();
    loadDailySparks();
  } catch (e) {
    if (manual) toast(e.message);
  }
}
async function loadDailySparks() {
  for (const a of accounts()) {
    if (state.dailyCache[a.id]) continue;
    try {
      const d = await api(`/api/v2/accounts/${a.id}/dashboard?days=14`);
      state.dailyCache[a.id] = d.daily || [];
      if (state.view === "overview") renderOverview();
    } catch { /* 走势图失败不阻断 */ }
  }
}
function loadOverview() {
  renderOverview();
  refreshOverview();
}
/* SSE 实时推送 + 轮询兜底 */
function startLive() {
  const dot = $("#live-dot");
  dot.classList.remove("hide");
  if (DEMO) { dot.className = "live-dot on"; return; }
  try {
    const es = new EventSource("/api/v2/events");
    state.sse = es;
    es.addEventListener("overview", (ev) => {
      dot.className = "live-dot on";
      try {
        state.overview = JSON.parse(ev.data);
        if (!accounts().some((a) => a.id === state.accountId)) state.accountId = accounts()[0]?.id ?? null;
        if (state.view === "overview") renderOverview();
      } catch { /* 忽略坏帧 */ }
    });
    es.onerror = () => {
      dot.className = "live-dot off";
      if (!state.pollTimer)
        state.pollTimer = setInterval(() => { if (state.view === "overview") refreshOverview(); }, 15000);
    };
    es.onopen = () => {
      dot.className = "live-dot on";
      if (state.pollTimer) { clearInterval(state.pollTimer); state.pollTimer = null; }
    };
  } catch {
    dot.className = "live-dot off";
    state.pollTimer = setInterval(() => { if (state.view === "overview") refreshOverview(); }, 15000);
  }
}
async function applyPreset(key, btn) {
  const preset = state.presets.find((p) => p.key === key);
  if (!preset || !state.accountId) return;
  btn.disabled = true;
  try {
    const preview = await api(`/api/v2/accounts/${state.accountId}/preset`, {
      method: "POST", body: { preset: key, dryRun: true },
    });
    const n = preview.changes?.length || 0;
    if (!confirm(`应用「${preset.label}」预设到 ${accountById(state.accountId)?.nick || ""}？\n\n${preset.desc}\n\n将改动 ${n} 项开关，保存后下一轮挂机生效。`)) return;
    const r = await api(`/api/v2/accounts/${state.accountId}/preset`, {
      method: "POST", body: { preset: key },
    });
    state.config = null;
    toast(r.verified ? `「${preset.label}」已应用并回读确认` : "已保存，但回读与预设不一致，请到设置页检查");
    refreshOverview(true);
  } catch (e) { toast("应用预设失败：" + e.message); }
  btn.disabled = false;
}

/* ------------------------------------------------------------ 设置 */
const GROUPS = [
  ["all", "全部"], ["daily", "日常"], ["planting", "种植"], ["orders", "订单"],
  ["social", "社交·公会"], ["pet", "宠物"], ["activity", "活动"],
];
const CARD_GROUP = {
  "mod-zoo": "pet", "mod-friend-steal": "social", "mod-friend-accept": "social",
  "mod-flower-elves": "social", "mod-pearl": "daily",
};
const NEVER_ON_KEYS = ["vip_shop", "guild_shop", "peddler", "shop_cultivate", "material_refining", "bag_use"];
function cardGroup(card) {
  if (CARD_GROUP[card.id]) return CARD_GROUP[card.id];
  if (card.category === "basic") return "daily";
  if (card.category === "guild") return "social";
  return card.category;
}
const PAID_RE = /元宝|购买|买|加速卡|VIP|付费|礼包|商店.*购|刷新.*(元宝|付费)/;
// 支付宝渠道礼包是免费渠道赠礼；金币材料消耗游戏内金币且默认开启 → 不算付费/消耗项
const isPaidField = (f) => !/^(alipay_gift\.|shop_buy\.material_shop$)/.test(String(f.path || "")) && PAID_RE.test(f.label + " " + (f.tooltip || ""));
function cardSwitch(card) {
  if (card.switchPath) return { path: card.switchPath, on: !!getPath(state.config, card.switchPath) };
  if (card.moduleKey) return { path: `script_modules.${card.moduleKey}`, on: !!state.config.script_modules?.[card.moduleKey] };
  return null;
}
function normalizeEngine(cfg) {
  cfg = clone(cfg);
  cfg._engine = cfg._engine || {};
  const e = cfg._engine;
  if (e.loopIntervalMinutes == null && e.intervalMs != null)
    e.loopIntervalMinutes = Math.max(1, Math.round(e.intervalMs / 60000));
  if (e.loopIntervalMinutes == null) e.loopIntervalMinutes = 3;
  if (e.delayMs == null) e.delayMs = 1500;
  e.intervalMs = Math.max(60000, Math.round(Number(e.loopIntervalMinutes) * 60000));
  return cfg;
}
async function ensureSchema() {
  if (!state.schema) state.schema = DEMO ? demoSchema() : await (await fetch("/config-schema.json")).json();
}
async function loadSettings() {
  const el = $("#view-settings");
  if (!accounts().length) {
    el.innerHTML = `<div class="view-head"><h1>设置</h1></div><div class="card empty">还没有绑定游戏账号。</div>${systemSettingsCardHtml()}`;
    bindSystemSettings();
    return;
  }
  await ensureSchema();
  if (!state.config || state.configAccountId !== state.accountId) {
    el.innerHTML = `<div class="view-head"><h1>设置</h1></div>${skeletonHtml(2)}`;
    try {
      const d = await api(`/api/v2/accounts/${state.accountId}/config`);
      state.config = normalizeEngine(d.config);
      state.configSaved = clone(state.config);
      state.configAccountId = state.accountId;
    } catch (e) {
      el.innerHTML = `<div class="card error">${esc(e.message)}</div>`;
      return;
    }
  }
  await ensureCatalogs();
  renderSettings();
}
function strategySummary() {
  const c = state.config;
  const mods = c.script_modules || {};
  const on = Object.values(mods).filter(Boolean).length;
  const total = Object.keys(mods).length;
  const mode = { quality: "指定品质", specific: "指定花朵", count: "库存最少优先", restock: "补库存", top_restock: "置顶补库存", demand: "按消耗补种" }[c.land_plant?.plant_mode] || c.land_plant?.plant_mode || "—";
  return `<div class="summary-strip">
    <span>已启用 <b>${on}/${total}</b> 个模块</span>
    <span>轮询间隔 <b>${fmt(c._engine?.loopIntervalMinutes)} 分钟</b></span>
    <span>种植策略 <b>${esc(mode)}</b></span>
    <span>好友偷花 <b>${mods.friend_steal ? "开" : "关"}</b></span>
    <span>兑换码 <b>${mods.redeem_code ? "开" : "关"}</b></span>
  </div>`;
}
/* ------------------------------------------------- 配置页：目录数据 / 花朵选择 / 对象规则 */
const FLOWER_FIELD_RE = /(^|\.)(specific_flower_ids|plant_blacklist|target_flower_ids|exclude_flower_ids|yuanbao_target_flower_ids|shop_target_flower_ids|shop_exclude_flower_ids|take_flower_ids|share_flower_ids|share_take_flower_ids|race_refresh_give_up_upgrade_flower_ids|race_upgrade_give_up_flower_ids|race_delete_flower_ids|race_land_harvest_include_ids|race_land_harvest_exclude_ids)$/;
const CUSTOM_FLOWER_FIELD_RE = /(^|\.)custom_plant_flowers$/;
// 其他需要输入代码/ID 的字段 → 统一走可搜索、懒加载分页选择器
const ID_PICKER_FIELD_TYPE = {
  "flower_art.specified_arts": "flower_arts",
  "flower_elves.selected_elves_id": "elves",
  "friend_steal.steal_elf_ids": "elves",
};
const RACE_PRIORITY_LABELS = {
  vip_shop: "VIP商店购买", cultivate: "鲜花培育", flower_art: "花艺上架", pearl_hire: "珍珠雇佣",
  court_order: "宫廷订单", flower_rack: "花架上架", friend_steal: "好友偷花",
  land_harvest: "公会土地收获", pet_interact: "喵屋互动", material_shop: "材料商店",
  customer_order: "顾客订单", flower_upgrade: "鲜花升级", resident_order: "居民订单",
};
async function ensureCatalogs() {
  if (state.catalogs) return;
  if (DEMO) {
    state.catalogs = {
      flowers: [
        { id: 23001, name: "白百合", quality: 1 }, { id: 23002, name: "康乃馨", quality: 1 },
        { id: 23003, name: "铃兰", quality: 1 }, { id: 23004, name: "黄百合", quality: 1 },
      ],
      items: { 954: "随机药剂", 955: "随机肥料", 1401: "初级花之精粹" },
    };
  } else {
    try { state.catalogs = await api("/api/v2/catalogs"); }
    catch { state.catalogs = { flowers: [], items: {} }; }
  }
  state._flowerById = new Map((state.catalogs.flowers || []).map((f) => [Number(f.id), f]));
  state._flowerList = (state.catalogs.flowers || []).slice().sort((a, b) => a.id - b.id);
  state._flowerSearch = state._flowerList;
}
function flowerName(id) {
  if (!state._flowerById) {
    state._flowerById = new Map(((state.catalogs && state.catalogs.flowers) || []).map((f) => [Number(f.id), f]));
    state._flowerList = ((state.catalogs && state.catalogs.flowers) || []).slice().sort((a, b) => a.id - b.id);
  }
  const n = Number(id);
  const f = state._flowerById.get(n);
  return f ? f.name : `花#${id}`;
}
function searchFlowerList(kw) {
  const list = state._flowerList || [];
  const q = String(kw || "").trim().toLowerCase();
  if (!q) return list.slice(0, 120);
  return list.filter((f) => String(f.name || "").toLowerCase().includes(q) || String(f.id).includes(q));
}
function itemLabel(id) {
  const names = state.catalogs?.items || {};
  const n = names[String(id)];
  return n ? `${n}（${id}）` : String(id);
}
function flowerDropHtml() {
  return '<div class="flw-drop hide"></div>';
}
function flowerChipsHtml(ids) {
  const arr = (ids || []).map(Number).filter((n) => Number.isFinite(n) && n > 0);
  if (!arr.length) return '<span class="flw-empty">未选择（搜索花名或编号添加）</span>';
  return arr.map((id) => `<span class="flw-chip" data-flw-id="${id}">${esc(flowerName(id))}<button type="button" class="flw-x" data-flw-remove="${id}" aria-label="移除">×</button></span>`).join("");
}
function flowerEditorHtml(path, cur) {
  const arr = (Array.isArray(cur) ? cur : []).map(Number).filter((n) => Number.isFinite(n) && n > 0);
  return `<div class="field-ctrl"><div class="flw-sel" data-flowersel data-flwpath="${esc(path)}">
    <div class="flw-chips">${flowerChipsHtml(arr)}</div>
    <input class="flw-search" type="text" placeholder="搜索花名 / 编号添加…" autocomplete="off" />
    ${flowerDropHtml()}
    <input type="hidden" data-flw-value value="${esc(arr.join(","))}" />
  </div></div>`;
}
function customFlowersHtml(path, cur) {
  const arr = (Array.isArray(cur) ? cur : []).map((it) => {
    if (it && typeof it === "object") return { flower_id: Number(it.flower_id ?? it.id ?? 0), target_count: Number(it.target_count ?? it.target ?? 1) || 1 };
    return { flower_id: Number(it) || 0, target_count: 1 };
  }).filter((x) => x.flower_id > 0);
  const chips = arr.length ? arr.map((it, idx) => `<span class="flw-chip" data-cp-idx="${idx}" data-cp-id="${it.flower_id}">
      ${esc(flowerName(it.flower_id))} ×<input type="number" min="1" class="flw-target" data-cp-target="${idx}" value="${it.target_count}" title="目标库存数量" />
      <button type="button" class="flw-x" data-cp-remove="${idx}" aria-label="移除">×</button>
    </span>`).join("") : '<span class="flw-empty">未选择特需花朵（搜索花名或编号添加）</span>';
  return `<div class="field-ctrl"><div class="flw-sel flw-custom" data-customflowers data-cppath="${esc(path)}">
    <div class="flw-chips">${chips}</div>
    <input class="flw-search" type="text" placeholder="搜索花名 / 编号添加特需花朵…" autocomplete="off" />
    ${flowerDropHtml()}
    <input type="hidden" data-cp-value value="${esc(JSON.stringify(arr))}" />
  </div></div>`;
}
function pickerTypeLabel(type, id) {
  const n = Number(id);
  if (type === "flowers") return flowerName(n);
  if (type === "flower_arts") {
    const map = state.catalogs?.flowerArts || {};
    return map[String(n)] || map[n] || `花艺#${n}`;
  }
  return itemLabel(n);
}
function pickerChipsHtml(type, ids) {
  const arr = (Array.isArray(ids) ? ids : []).map(Number).filter((n) => Number.isFinite(n) && n > 0);
  if (!arr.length) return '<span class="flw-empty">未选择（搜索名称或编号添加）</span>';
  return arr.map((id) => `<span class="flw-chip" data-pick-id="${id}">${esc(pickerTypeLabel(type, id))}
    <button type="button" class="flw-x" data-pick-remove="${id}" aria-label="移除">×</button></span>`).join("");
}
function pickerEditorHtml(path, cur, type, placeholder) {
  const arr = (Array.isArray(cur) ? cur : []).map(Number).filter((n) => Number.isFinite(n) && n > 0);
  const ph = placeholder || (type === "flower_arts" ? "搜索花艺名称 / 编号添加…" : type === "elves" ? "搜索花灵名称 / 编号添加…" : "搜索物品名称 / 编号添加…");
  return `<div class="field-ctrl"><div class="flw-sel" data-picker data-pickpath="${esc(path)}" data-picktype="${esc(type)}">
    <div class="flw-chips">${pickerChipsHtml(type, arr)}</div>
    <input class="flw-search" type="text" placeholder="${esc(ph)}" autocomplete="off" />
    ${flowerDropHtml()}
  </div></div>`;
}
function renderPickerDrop(drop, { list, total, q, hasMore, selected }) {
  const sel = new Set((selected || []).map(Number));
  const head = q ? `搜索「${esc(q)}」匹配 ${total} 个` : `共 ${total} 个`;
  const more = hasMore ? ` · 已加载 ${list.length} 个，滚动加载更多` : "";
  const hint = `<div class="flw-hint">${head}${more}</div>`;
  if (!list.length) { drop.innerHTML = `${hint}<div class="flw-empty">无匹配项</div>`; drop.classList.remove("hide"); return; }
  drop.innerHTML = hint + list.map((o) => {
    const on = sel.has(Number(o.id));
    return `<button type="button" class="flw-opt ${on ? "on" : ""}" data-pick-opt="${o.id}">
      <span>${esc(o.label)}${on ? " ✓" : ""}</span><span class="q">${esc(o.sub || `#${o.id}`)}</span></button>`;
  }).join("");
  drop.classList.remove("hide");
}
/** 搜索 + 懒加载分页选择器（>200 项走服务端分页，输入关键字即时过滤） */
function bindPicker(ed, { type, onPick, selected = () => [], pickerMode = "" } = {}) {
  const input = $(".flw-search", ed);
  const drop = $(".flw-drop", ed);
  if (!input || !drop) return;
  let reqSeq = 0, loading = false, offset = 0, total = 0, hasMore = false, list = [], timer = null, lastQ = "";
  const load = async (reset) => {
    const q = String(input.value || "").trim();
    if (reset) { offset = 0; list = []; }
    else if (loading || !hasMore) return;
    const seq = ++reqSeq;
    loading = true;
    try {
      const qs = new URLSearchParams({ type, q, offset: String(offset), limit: "60" });
      const d = await api(`/api/v2/catalogs/options?${qs}`);
      if (seq !== reqSeq) return;
      const got = d.items || [];
      list = reset ? got : list.concat(got);
      total = Number(d.total) || 0;
      hasMore = !!d.hasMore;
      offset = list.length;
      lastQ = q;
      if (reset) drop.scrollTop = 0;
      renderPickerDrop(drop, { list, total, q, hasMore, selected: selected() });
    } catch (e) {
      if (seq === reqSeq) {
        drop.innerHTML = `<div class="flw-hint">选项加载失败：${esc(String(e.message || e).slice(0, 80))}</div>`;
        drop.classList.remove("hide");
      }
    } finally { if (seq === reqSeq) loading = false; }
  };
  input.addEventListener("focus", () => load(true));
  input.addEventListener("input", () => { clearTimeout(timer); timer = setTimeout(() => load(true), 200); });
  input.addEventListener("blur", () => setTimeout(() => drop.classList.add("hide"), 180));
  drop.addEventListener("mousedown", (ev) => ev.preventDefault());
  drop.addEventListener("scroll", () => {
    if (loading || !hasMore) return;
    if (drop.scrollTop + drop.clientHeight >= drop.scrollHeight - 40) load(false);
  });
  drop.addEventListener("click", (ev) => {
    const opt = ev.target.closest("[data-pick-opt]");
    if (!opt) return;
    ev.preventDefault();
    const id = Number(opt.dataset.pickOpt);
    if (!Number.isFinite(id) || id <= 0) return;
    if (pickerMode === "multi") {
      // 多选：保持下拉打开便于连续选择；已选中的点击取消
      onPick(id);
    } else {
      onPick(id);
      drop.classList.add("hide");
    }
  });
  ed._refreshPicker = () => {
    if (!drop.classList.contains("hide"))
      renderPickerDrop(drop, { list, total, q: lastQ, hasMore, selected: selected() });
  };
}
function subLabel(key) {
  return { enabled: "开启", keep_stock: "保留库存", priority: "优先级", count: "数量", target_count: "目标数量" }[key] || key;
}
function objectFieldHtml(path, obj) {
  const isItemRules = /\.item_rules$/.test(path) && !/shop_item_rules$/.test(path);
  if (isItemRules) {
    const keys = Object.keys(obj || {}).sort((a, b) => {
      const ra = obj[a] || {}, rb = obj[b] || {};
      return Number(ra.priority ?? 0) - Number(rb.priority ?? 0) || Number(a) - Number(b);
    });
    const rows = keys.map((k) => {
      const r = obj[k] || {};
      return `<label class="rule-row" data-rulekey="${esc(k)}">
        <input type="checkbox" data-rulefield="enabled" ${r.enabled ? "checked" : ""} />
        <span class="rule-name">${esc(itemLabel(k))}</span>
        <span class="rule-mini">保留 <input type="number" min="0" data-rulefield="keep_stock" value="${Number(r.keep_stock ?? 0)}" /></span>
        <span class="rule-mini">顺序 <input type="number" data-rulefield="priority" value="${Number(r.priority ?? 0)}" /></span>
      </label>`;
    }).join("");
    return `<div class="field-ctrl"><div class="rule-editor" data-ruleeditor data-rulepath="${esc(path)}">
      ${rows || '<div class="muted small">暂无可配置物品规则</div>'}
      <div class="flw-sel flw-pick-add" data-picker data-pickmode="itemrules" data-picktype="items" data-ruleaddpath="${esc(path)}">
        <input class="flw-search" type="text" placeholder="搜索物品名称 / 编号添加规则…" autocomplete="off" />
        ${flowerDropHtml()}
      </div>
    </div></div>`;
  }
  // 公会商店商品规则：物品 ID 通过搜索选择（不要求手敲编号）
  if (/\.shop_item_rules$/.test(path)) {
    const keys = Object.keys(obj || {}).sort((a, b) => {
      const ra = obj[a] && typeof obj[a] === "object" ? obj[a] : {};
      const rb = obj[b] && typeof obj[b] === "object" ? obj[b] : {};
      return Number(ra.priority ?? 0) - Number(rb.priority ?? 0) || Number(a) - Number(b);
    });
    const rows = keys.map((k) => {
      const raw = obj[k];
      const rec = raw && typeof raw === "object" ? raw : {};
      const enabled = raw && typeof raw === "object" ? !!rec.enabled : !!raw;
      return `<div class="rule-row" data-objitemkey="${esc(k)}">
        <input type="checkbox" data-objitemfield="enabled" ${enabled ? "checked" : ""} />
        <span class="rule-name">${esc(itemLabel(k))}</span>
        <span class="rule-mini">顺序 <input type="number" data-objitemfield="priority" value="${Number(rec.priority ?? 0)}" /></span>
        <button type="button" class="flw-x" data-objitem-remove="${esc(k)}" aria-label="移除">×</button>
      </div>`;
    }).join("");
    return `<div class="field-ctrl"><div class="rule-editor" data-objrules data-objrulepath="${esc(path)}">
      ${rows || '<div class="muted small">当前为空（在下方搜索物品添加）</div>'}
      <div class="flw-sel flw-pick-add" data-picker data-pickmode="objrules" data-picktype="items">
        <input class="flw-search" type="text" placeholder="搜索物品名称 / 编号添加商品…" autocomplete="off" />
        ${flowerDropHtml()}
      </div>
    </div></div>`;
  }
  const keys = Object.keys(obj || {});
  const rows = keys.map((k) => {
    const val = obj[k];
    let label = String(k);
    if (/race_priority$/.test(path)) label = `${RACE_PRIORITY_LABELS[k] || k}（${k}）`;
    if (val && typeof val === "object" && !Array.isArray(val)) {
      const subs = Object.entries(val).map(([sk, sv]) => {
        const kind = typeof sv === "boolean" ? "bool" : typeof sv === "number" ? "number" : "text";
        const input = kind === "bool"
          ? `<input type="checkbox" data-objkind="bool" data-objkey="${esc(k)}" data-objsub="${esc(sk)}" ${sv ? "checked" : ""} />`
          : kind === "number"
            ? `<input type="number" step="any" data-objkind="number" data-objkey="${esc(k)}" data-objsub="${esc(sk)}" value="${esc(sv)}" />`
            : `<input type="text" data-objkind="text" data-objkey="${esc(k)}" data-objsub="${esc(sk)}" value="${esc(sv == null ? "" : sv)}" />`;
        return `<span class="rule-mini">${esc(subLabel(sk))} ${input}</span>`;
      }).join(" ");
      return `<div class="rule-row" data-objkeyrow="${esc(k)}"><span class="rule-name">${esc(label)}</span>${subs}</div>`;
    }
    const kind = typeof val === "boolean" ? "bool" : typeof val === "number" ? "number" : Array.isArray(val) ? "array" : "text";
    const input = kind === "bool"
      ? `<input type="checkbox" data-objkind="bool" data-objkey="${esc(k)}" ${val ? "checked" : ""} />`
      : kind === "number"
        ? `<input type="number" step="any" data-objkind="number" data-objkey="${esc(k)}" value="${esc(val)}" />`
        : kind === "array"
          ? `<input type="text" data-objkind="array" data-objkey="${esc(k)}" value="${esc((val || []).join(","))}" placeholder="逗号分隔" />`
          : `<input type="text" data-objkind="text" data-objkey="${esc(k)}" value="${esc(val == null ? "" : val)}" />`;
    return `<div class="rule-row" data-objkeyrow="${esc(k)}"><span class="rule-name">${esc(label)}</span>${input}</div>`;
  }).join("");
  const addHint = /task_priority$/.test(path)
    ? "键填任务执行器名称，值开启/关闭该执行器"
    : /shop_item_rules$/.test(path) ? "键填商品物品 ID 或名称，值填优先级/保留数量" : "键值对";
  return `<div class="field-ctrl"><div class="rule-editor" data-objeditor data-objpath="${esc(path)}">
    ${rows || '<div class="muted small">当前为空（尚未配置）</div>'}
    <div class="obj-add">
      <input type="text" class="obj-add-key" placeholder="${esc(addHint)}" />
      <select class="obj-add-type"><option value="number">数字</option><option value="bool">开关</option><option value="text">文本</option></select>
      <button type="button" class="btn btn-ghost btn-sm" data-obj-add>添加</button>
    </div>
  </div></div>`;
}

function fieldControl(card, f) {
  const v = getPath(state.config, f.path);
  const paid = isPaidField(f) ? '<span class="badge badge-warn">付费/消耗 · 默认关</span>' : "";
  let ctrl;
  if (typeof v === "boolean" || (v === undefined && /^(enable|auto|is_|use_|open)/.test(f.path.split(".").pop()))) {
    ctrl = `<div class="field-ctrl narrow"><label class="switch"><input type="checkbox" data-path="${esc(f.path)}" data-type="bool" ${isPaidField(f) ? 'data-paid="1"' : ""} ${v ? "checked" : ""}><span class="track"></span></label></div>`;
  } else if (Array.isArray(v) && FLOWER_FIELD_RE.test(f.path)) {
    ctrl = flowerEditorHtml(f.path, v);
  } else if (CUSTOM_FLOWER_FIELD_RE.test(f.path)) {
    ctrl = customFlowersHtml(f.path, v);
  } else if (ID_PICKER_FIELD_TYPE[f.path]) {
    ctrl = pickerEditorHtml(f.path, Array.isArray(v) ? v : [], ID_PICKER_FIELD_TYPE[f.path]);
  } else if (v && typeof v === "object" && !Array.isArray(v)) {
    ctrl = objectFieldHtml(f.path, v);
  } else if (Array.isArray(v) && f.options?.length) {
    ctrl = `<div class="field-ctrl"><div class="option-chips">${f.options.map((o) => `
      <button type="button" class="chip ${v.map(String).includes(String(o.value)) ? "active" : ""}"
        data-path="${esc(f.path)}" data-type="multi" data-value="${esc(o.value)}">${esc(o.label)}</button>`).join("")}</div></div>`;
  } else if (f.options?.length && !Array.isArray(v)) {
    ctrl = `<div class="field-ctrl"><select data-path="${esc(f.path)}" data-type="${typeof v === "number" ? "number" : "text"}">
      ${f.options.map((o) => `<option value="${esc(o.value)}" ${String(v) === String(o.value) ? "selected" : ""}>${esc(o.label)}</option>`).join("")}
    </select></div>`;
  } else if (Array.isArray(v)) {
    ctrl = `<div class="field-ctrl"><input data-path="${esc(f.path)}" data-type="array" value="${esc(v.join(","))}" placeholder="逗号分隔" /></div>`;
  } else if (typeof v === "number" || v === undefined) {
    ctrl = `<div class="field-ctrl"><input type="number" step="any" min="0" data-path="${esc(f.path)}" data-type="number" value="${v ?? ""}" placeholder="未填写" /></div>`;
  } else {
    ctrl = `<div class="field-ctrl"><input data-path="${esc(f.path)}" data-type="text" value="${esc(v)}" /></div>`;
  }
  return `<div class="field-row">
    <div class="field-info"><div class="field-label">${esc(f.label)}${paid}</div>
    ${f.tooltip ? `<div class="field-tip">${esc(f.tooltip)}</div>` : ""}</div>${ctrl}</div>`;
}
function customFlowerChipsHtml(arr) {
  if (!arr.length) return '<span class="flw-empty">未选择特需花朵（搜索花名或编号添加）</span>';
  return arr.map((it, idx) => `<span class="flw-chip" data-cp-idx="${idx}" data-cp-id="${it.flower_id}">
    ${esc(flowerName(it.flower_id))} ×<input type="number" min="1" class="flw-target" data-cp-target="${idx}" value="${Math.max(1, Number(it.target_count) || 1)}" title="目标库存数量" />
    <button type="button" class="flw-x" data-cp-remove="${idx}" aria-label="移除">×</button>
  </span>`).join("");
}
function renderFlowerDrop(drop, input, excludeSet) {
  const all = state._flowerList || [];
  const q = String(input.value || "").trim();
  const matched = searchFlowerList(q).filter((f) => !excludeSet || !excludeSet.has(Number(f.id)));
  const hint = q
    ? `搜索「${esc(q)}」匹配 ${matched.length} 种 / 共 ${all.length} 种`
    : `共 ${all.length} 种鲜花（按编号排序，显示前 ${matched.length} 种；输入花名或编号可搜索全部）`;
  if (!matched.length) { drop.innerHTML = `<div class="flw-hint">${hint}</div><div class="flw-empty">无匹配鲜花</div>`; }
  else {
    drop.innerHTML = `<div class="flw-hint">${hint}</div>` + matched.map((f) =>
      `<button type="button" class="flw-opt" data-flw-opt="${f.id}"><span>${esc(f.name)}</span><span class="q">#${f.id}</span></button>`).join("");
  }
  drop.classList.remove("hide");
  drop.scrollTop = 0;
}
function bindConfigEditors(root) {
  // 1) 鲜花多选（搜索下拉 + chips），写回数组 field
  $$("[data-flowersel]", root).forEach((ed) => {
    const path = ed.dataset.flwpath;
    const input = $(".flw-search", ed);
    const drop = $(".flw-drop", ed);
    const hidden = $("[data-flw-value]", ed);
    const currentIds = () => String(hidden.value || "").split(",").map(Number).filter((n) => Number.isFinite(n) && n > 0);
    const commit = (ids) => {
      const uniq = [...new Set(ids.map(Number).filter((n) => Number.isFinite(n) && n > 0))];
      hidden.value = uniq.join(",");
      $(".flw-chips", ed).innerHTML = flowerChipsHtml(uniq);
      setPath(state.config, path, uniq);
      markDirty();
    };
    input.addEventListener("focus", () => renderFlowerDrop(drop, input, new Set(currentIds())));
    input.addEventListener("input", () => renderFlowerDrop(drop, input, new Set(currentIds())));
    input.addEventListener("blur", () => setTimeout(() => drop.classList.add("hide"), 180));
    drop.addEventListener("mousedown", (ev) => ev.preventDefault());
    ed.addEventListener("click", (ev) => {
      const rm = ev.target.closest("[data-flw-remove]");
      if (rm) { ev.preventDefault(); commit(currentIds().filter((x) => x !== Number(rm.dataset.flwRemove))); return; }
      const opt = ev.target.closest("[data-flw-opt]");
      if (opt) {
        ev.preventDefault();
        const id = Number(opt.dataset.flwOpt);
        const ids = currentIds();
        if (!ids.includes(id)) ids.push(id);
        commit(ids);
        input.value = "";
        drop.classList.add("hide");
      }
    });
  });
  // 2) 特需花朵 [{flower_id,target_count}]
  $$("[data-customflowers]", root).forEach((ed) => {
    const path = ed.dataset.cppath;
    const input = $(".flw-search", ed);
    const drop = $(".flw-drop", ed);
    const hidden = $("[data-cp-value]", ed);
    const readArr = () => { try { const a = JSON.parse(hidden.value || "[]"); return Array.isArray(a) ? a : []; } catch { return []; } };
    const commit = (arr) => {
      hidden.value = JSON.stringify(arr);
      $(".flw-chips", ed).innerHTML = customFlowerChipsHtml(arr);
      setPath(state.config, path, arr);
      markDirty();
    };
    input.addEventListener("focus", () => renderFlowerDrop(drop, input, new Set(readArr().map((x) => Number(x.flower_id)))));
    input.addEventListener("input", () => renderFlowerDrop(drop, input, new Set(readArr().map((x) => Number(x.flower_id)))));
    input.addEventListener("blur", () => setTimeout(() => drop.classList.add("hide"), 180));
    drop.addEventListener("mousedown", (ev) => ev.preventDefault());
    ed.addEventListener("change", (ev) => {
      const t = ev.target.closest("[data-cp-target]");
      if (!t) return;
      const idx = Number(t.dataset.cpTarget);
      const arr = readArr();
      if (arr[idx]) { arr[idx].target_count = Math.max(1, Number(t.value) || 1); commit(arr); }
    });
    ed.addEventListener("click", (ev) => {
      const rm = ev.target.closest("[data-cp-remove]");
      if (rm) { ev.preventDefault(); commit(readArr().filter((_, i) => i !== Number(rm.dataset.cpRemove))); return; }
      const opt = ev.target.closest("[data-flw-opt]");
      if (opt) {
        ev.preventDefault();
        const id = Number(opt.dataset.flwOpt);
        const arr = readArr();
        if (!arr.some((x) => Number(x.flower_id) === id)) arr.push({ flower_id: id, target_count: 1 });
        commit(arr);
        input.value = "";
        drop.classList.add("hide");
      }
    });
  });
  // 3) item_rules（材料精炼 / 背包使用）：{id:{enabled,keep_stock,priority}}
  $$("[data-ruleeditor]", root).forEach((ed) => {
    const path = ed.dataset.rulepath;
    ed.addEventListener("change", (ev) => {
      const ctrl = ev.target.closest("[data-rulefield]");
      const row = ctrl && ctrl.closest("[data-rulekey]");
      if (!ctrl || !row) return;
      const key = row.dataset.rulekey;
      const field = ctrl.dataset.rulefield;
      const obj = clone(getPath(state.config, path) || {});
      const rule = obj[key] && typeof obj[key] === "object" ? obj[key] : { enabled: false, keep_stock: 0, priority: 0 };
      if (field === "enabled") rule.enabled = !!ctrl.checked;
      else rule[field] = Number(ctrl.value) || 0;
      obj[key] = rule;
      setPath(state.config, path, obj);
      markDirty();
    });
  });
  // 4) 通用对象（task_priority / race_priority / shop_item_rules 等）
  $$("[data-objeditor]", root).forEach((ed) => {
    const path = ed.dataset.objpath;
    ed.addEventListener("change", (ev) => {
      const ctrl = ev.target.closest("[data-objkey]");
      if (!ctrl) return;
      const key = ctrl.dataset.objkey;
      const sub = ctrl.dataset.objsub;
      const kind = ctrl.dataset.objkind;
      let val;
      if (kind === "bool") val = !!ctrl.checked;
      else if (kind === "number") val = Number(ctrl.value) || 0;
      else if (kind === "array") val = String(ctrl.value || "").split(/[,，\s]+/).filter(Boolean).map((x) => (Number.isFinite(Number(x)) ? Number(x) : x));
      else val = ctrl.value;
      const obj = clone(getPath(state.config, path) || {});
      if (sub) {
        const cur = obj[key] && typeof obj[key] === "object" ? obj[key] : {};
        cur[sub] = val;
        obj[key] = cur;
      } else obj[key] = val;
      setPath(state.config, path, obj);
      markDirty();
    });
    ed.addEventListener("click", (ev) => {
      const btn = ev.target.closest("[data-obj-add]");
      if (!btn) return;
      const keyEl = $(".obj-add-key", ed);
      const typeEl = $(".obj-add-type", ed);
      const k = String(keyEl?.value || "").trim();
      if (!k) return;
      const type = typeEl?.value || "number";
      let val = type === "number" ? 0 : type === "bool" ? true : "";
      const obj = clone(getPath(state.config, path) || {});
      if (/\.item_rules$/.test(path)) val = { enabled: true, keep_stock: 0, priority: 0 };
      obj[k] = val;
      setPath(state.config, path, obj);
      markDirty();
      renderSettings();
    });
  });
  // 5) 可搜索下拉选择器：花艺配方/花灵/物品（服务端分页懒加载 + 关键字搜索）
  $$("[data-picker]", root).forEach((ed) => {
    const mode = ed.dataset.pickmode || "";
    const type = ed.dataset.picktype || "items";
    if (mode === "itemrules" || mode === "objrules") {
      // 向对象型规则表添加一项：{enabled, keep_stock?, priority}
      const owner = ed.closest("[data-objrulepath]") || ed.closest("[data-rulepath]") || ed;
      const path = mode === "itemrules" ? (ed.dataset.ruleaddpath || owner.dataset.rulepath || "") : (owner.dataset.objrulepath || "");
      if (!path) return;
      const readObj = () => clone(getPath(state.config, path) || {});
      bindPicker(ed, {
        type,
        pickerMode: "single",
        selected: () => Object.keys(readObj()).map(Number),
        onPick: (id) => {
          const obj = readObj();
          if (obj[String(id)]) return;
          obj[String(id)] = mode === "itemrules"
            ? { enabled: true, keep_stock: 100, priority: 0 }
            : { enabled: true, priority: 0 };
          setPath(state.config, path, obj);
          markDirty();
          renderSettings();
        },
      });
      return;
    }
    if (mode === "multi" || ed.dataset.pickpath) {
      const path = ed.dataset.pickpath;
      if (!path) return;
      const current = () => {
        const v = getPath(state.config, path);
        return (Array.isArray(v) ? v : []).map(Number).filter((n) => Number.isFinite(n) && n > 0);
      };
      const commit = (ids) => {
        const uniq = [...new Set(ids.map(Number).filter((n) => Number.isFinite(n) && n > 0))];
        setPath(state.config, path, uniq);
        const chips = $(".flw-chips", ed);
        if (chips) chips.innerHTML = pickerChipsHtml(type, uniq);
        markDirty();
      };
      bindPicker(ed, {
        type,
        pickerMode: "multi",
        selected: current,
        onPick: (id) => {
          const ids = current();
          const idx = ids.indexOf(id);
          if (idx >= 0) ids.splice(idx, 1);
          else ids.push(id);
          commit(ids);
          if (ed._refreshPicker) ed._refreshPicker();
        },
      });
      ed.addEventListener("click", (ev) => {
        const rm = ev.target.closest("[data-pick-remove]");
        if (!rm) return;
        ev.preventDefault();
        commit(current().filter((x) => x !== Number(rm.dataset.pickRemove)));
        if (ed._refreshPicker) ed._refreshPicker();
      });
    }
  });
  // 6) 公会商店商品规则（shop_item_rules）：{物品ID: {enabled, priority}}
  $$("[data-objrules]", root).forEach((ed) => {
    const path = ed.dataset.objrulepath;
    if (!path) return;
    ed.addEventListener("change", (ev) => {
      const ctrl = ev.target.closest("[data-objitemfield]");
      const row = ctrl && ctrl.closest("[data-objitemkey]");
      if (!ctrl || !row) return;
      const key = row.dataset.objitemkey;
      const field = ctrl.dataset.objitemfield;
      const obj = clone(getPath(state.config, path) || {});
      const raw = obj[key];
      const rec = raw && typeof raw === "object" ? raw : { enabled: !!raw, priority: 0 };
      if (field === "enabled") rec.enabled = !!ctrl.checked;
      else rec[field] = Number(ctrl.value) || 0;
      obj[key] = rec;
      setPath(state.config, path, obj);
      markDirty();
    });
    ed.addEventListener("click", (ev) => {
      const btn = ev.target.closest("[data-objitem-remove]");
      if (!btn) return;
      ev.preventDefault();
      const key = btn.dataset.objitemRemove;
      const obj = clone(getPath(state.config, path) || {});
      delete obj[key];
      setPath(state.config, path, obj);
      markDirty();
      renderSettings();
    });
  });
}
function systemSettingsCardHtml() {
  return `<div class="card system-card" id="system-settings">
    <div class="module-head" style="cursor:default">
      <div class="titles">
        <div class="module-title">系统设置</div>
        <div class="module-desc">更新游戏数据：花表（品质/竞赛分）来自参考站，物品名来自游戏静态配置；写入后即时生效。</div>
      </div>
    </div>
    <div class="row-flex">
      <button class="btn btn-ghost btn-sm" id="update-game-data">更新游戏数据</button>
      <span class="muted small" id="game-data-status">读取上次更新信息…</span>
    </div>
  </div>`;
}
function gameDataStatusText(st) {
  const m = st && st.meta;
  if (!m) return "尚未更新过游戏数据";
  const fl = m.flowers || {}, it = m.items || {};
  const itemsTxt = it.updated ? `物品 ${fmt(it.count)} 条` : `物品未更新（${it.reason || "无静态配置"}）`;
  return `上次更新 ${fmtTime(m.updatedAt)} · 花 ${fmt(fl.count)} 条（竞赛分 ${fmt(fl.scoreKnown)}/${fmt(fl.count)}）· ${itemsTxt}`;
}
async function loadGameDataStatus() {
  const el = $("#game-data-status");
  if (!el) return;
  if (DEMO) { el.textContent = "演示模式不读取"; return; }
  try {
    const st = await api("/api/v2/system/game-data");
    const cur = $("#game-data-status");
    if (cur) cur.textContent = gameDataStatusText(st);
  } catch (e) {
    const cur = $("#game-data-status");
    if (cur) cur.textContent = "状态读取失败：" + e.message;
  }
}
function bindSystemSettings() {
  const btn = $("#update-game-data");
  if (!btn) return;
  btn.addEventListener("click", async () => {
    if (DEMO) return toast("演示模式不更新游戏数据");
    if (!confirm("从参考站与游戏静态配置更新游戏数据（flowers.json / items.json）？更新后对新一轮任务生效。")) return;
    const old = btn.textContent;
    btn.disabled = true;
    btn.textContent = "更新中…";
    try {
      const r = await api("/api/v2/system/update-game-data", { method: "POST" });
      const fl = r.flowers || {}, it = r.items || {};
      const itemTxt = it.updated ? `物品 ${it.count} 条` : "物品沿用现有文件";
      toast(`游戏数据已更新：花 ${fl.count} 条（有竞赛分 ${fl.scoreKnown}），${itemTxt}`);
      const cur = $("#game-data-status");
      if (cur) cur.textContent = gameDataStatusText({ meta: r });
    } catch (e) {
      toast("更新失败：" + e.message);
    } finally {
      btn.disabled = false;
      btn.textContent = old;
    }
  });
  loadGameDataStatus();
}
function renderSettings() {
  const el = $("#view-settings");
  const kw = state.search.trim().toLowerCase();
  const cards = state.schema.cards.filter((c) => {
    if (state.group !== "all" && cardGroup(c) !== state.group) return false;
    if (state.onlyEnabled) { const sw = cardSwitch(c); if (sw && !sw.on) return false; }
    if (state.onlyFavorites && !state.favorites.has(c.id)) return false;
    return !kw || (c.title + c.desc + c.fields.map((f) => f.label).join("")).toLowerCase().includes(kw);
  });
  const byGroup = {};
  for (const c of cards) (byGroup[cardGroup(c)] ||= []).push(c);
  for (const list of Object.values(byGroup))
    list.sort((x, y) =>
      Number(state.favorites.has(y.id)) - Number(state.favorites.has(x.id)) ||
      Number(cardSwitch(y)?.on || false) - Number(cardSwitch(x)?.on || false));
  el.innerHTML = `
    <div class="view-head"><h1>设置</h1><div class="spacer"></div>${accountSelectHtml("settings-account", state.accountId)}</div>
    <div class="card settings-tools">
      ${strategySummary()}
      <div class="search-box">
        <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>
        <input id="settings-search" placeholder="搜索模块或参数，如：偷花、元宝、加速" value="${esc(state.search)}" />
      </div>
      <div class="chips">
        <button class="chip ${state.onlyEnabled ? "active" : ""}" id="only-enabled">只看已启用</button>
        <button class="chip ${state.onlyFavorites ? "active" : ""}" id="only-favorites">★ 收藏（${state.favorites.size}）</button>
      </div>
      <div class="chips">${GROUPS.map(([k, label]) => `<button class="chip ${state.group === k ? "active" : ""}" data-group="${k}">${label}</button>`).join("")}</div>
      <div class="row-flex">
        <button class="btn btn-ghost btn-sm" id="cfg-export">导出配置</button>
        <label class="btn btn-ghost btn-sm" style="margin:0">导入配置<input type="file" id="cfg-import" accept=".json" class="hide" /></label>
        <button class="btn btn-ghost btn-sm" id="cfg-reset">恢复默认</button>
        <span class="muted small">保存后下一轮生效；「付费/消耗」项默认关闭，开启前请确认预算。</span>
      </div>
    </div>
    ${systemSettingsCardHtml()}
    ${cards.length ? GROUPS.filter(([k]) => k !== "all" && byGroup[k]).map(([k, label]) => `
      <div class="group-title"><span>${label}</span>
        <span class="group-batch">
          <button class="btn btn-ghost btn-sm" data-group-on="${k}">整组全开</button>
          <button class="btn btn-ghost btn-sm" data-group-off="${k}">整组全关</button>
        </span></div>
      ${byGroup[k].map((card) => {
        const sw = cardSwitch(card);
        const open = state.openCards.has(card.id) || !!kw;
        return `<div class="module-card ${sw && !sw.on ? "off" : ""} ${open ? "open" : ""}" data-card="${card.id}">
          <div class="module-head">
            <div class="titles">
              <div class="module-title">${esc(card.title)}
                ${card.fields.some(isPaidField) ? '<span class="badge badge-warn">含付费项</span>' : ""}
              </div>
              ${card.desc ? `<div class="module-desc">${esc(card.desc)}</div>` : ""}
            </div>
            <button class="star-btn ${state.favorites.has(card.id) ? "active" : ""}" data-fav="${card.id}" data-stop title="收藏置顶" aria-label="收藏">${state.favorites.has(card.id) ? "★" : "☆"}</button>
            ${sw ? `<label class="switch" data-stop><input type="checkbox" data-path="${esc(sw.path)}" data-type="bool" data-module-switch ${NEVER_ON_KEYS.includes(card.moduleKey) ? 'data-paid="1"' : ""} ${sw.on ? "checked" : ""}><span class="track"></span></label>` : ""}
            <svg class="chev" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="m6 9 6 6 6-6"/></svg>
          </div>
          <div class="module-body">
            ${card.fields.length ? card.fields.map((f) => fieldControl(card, f)).join("") : '<p class="muted small">此模块无可调参数，开关即全部设置。</p>'}
          </div>
        </div>`;
      }).join("")}`).join("")
    : '<div class="card empty">没有匹配的模块，换个关键词试试。</div>'}`;
  $("#settings-account").addEventListener("change", (ev) => {
    state.accountId = Number(ev.target.value);
    state.config = null;
    loadSettings();
  });
  const applySettingsSearch = (value) => {
    const next = String(value || "");
    if (state.search === next) return;
    state.search = next;
    renderSettings();
  };
  const settingsSearch = $("#settings-search");
  settingsSearch.addEventListener("change", (ev) => applySettingsSearch(ev.target.value));
  settingsSearch.addEventListener("keydown", (ev) => {
    if (ev.key !== "Enter") return;
    ev.preventDefault();
    applySettingsSearch(ev.target.value);
    ev.target.blur();
  });
  $$("[data-group]", el).forEach((b) => b.addEventListener("click", () => {
    state.group = b.dataset.group;
    localStorage.setItem("garden2-group", state.group);
    renderSettings();
  }));
  $("#only-enabled").addEventListener("click", () => { state.onlyEnabled = !state.onlyEnabled; renderSettings(); });
  $("#only-favorites").addEventListener("click", () => { state.onlyFavorites = !state.onlyFavorites; renderSettings(); });
  $$("[data-fav]", el).forEach((b) => b.addEventListener("click", () => {
    const id = b.dataset.fav;
    state.favorites.has(id) ? state.favorites.delete(id) : state.favorites.add(id);
    localStorage.setItem("garden2-favorites", JSON.stringify([...state.favorites]));
    renderSettings();
  }));
  const batchToggle = (group, on) => {
    const targets = state.schema.cards.filter((c) => cardGroup(c) === group && cardSwitch(c) &&
      !(on && NEVER_ON_KEYS.includes(c.moduleKey)));
    if (!targets.length) return toast("该组没有可开关的模块");
    if (on && !confirm(`整组全开 ${targets.length} 个模块？商店/消耗类模块与付费参数不会被打开，保存后下一轮生效。`)) return;
    for (const c of targets) setPath(state.config, cardSwitch(c).path, on);
    markDirty(); renderSettings();
    toast(`已${on ? "全开" : "全关"} ${targets.length} 个模块，记得保存`);
  };
  $$("[data-group-on]", el).forEach((b) => b.addEventListener("click", () => batchToggle(b.dataset.groupOn, true)));
  $$("[data-group-off]", el).forEach((b) => b.addEventListener("click", () => batchToggle(b.dataset.groupOff, false)));
  $$(".module-head", el).forEach((h) => h.addEventListener("click", (ev) => {
    if (ev.target.closest("[data-stop]")) return;
    const card = h.closest(".module-card");
    card.classList.toggle("open");
    card.classList.contains("open") ? state.openCards.add(card.dataset.card) : state.openCards.delete(card.dataset.card);
  }));
  $$("[data-path]", el).forEach((input) => {
    const evt = input.dataset.type === "multi" ? "click" : "change";
    input.addEventListener(evt, () => {
      const path = input.dataset.path;
      if (input.dataset.type === "bool" && input.checked && input.dataset.paid &&
          !confirm("这是付费/消耗项，开启后可能消耗元宝/道具，确认开启？保存后下一轮生效。")) {
        input.checked = false; return;
      }
      if (input.dataset.type === "bool") setPath(state.config, path, input.checked);
      else if (input.dataset.type === "number") setPath(state.config, path, input.value === "" ? 0 : Number(input.value));
      else if (input.dataset.type === "array") setPath(state.config, path, input.value.split(/[,，\s]+/).filter(Boolean).map((x) => (Number.isFinite(Number(x)) ? Number(x) : x)));
      else if (input.dataset.type === "multi") {
        const cur = (getPath(state.config, path) || []).map(String);
        const val = input.dataset.value;
        const next = cur.includes(val) ? cur.filter((x) => x !== val) : [...cur, val];
        setPath(state.config, path, next.map((x) => (Number.isFinite(Number(x)) && x.trim() !== "" ? Number(x) : x)));
        input.classList.toggle("active");
      } else setPath(state.config, path, input.value);
      if (path === "_engine.loopIntervalMinutes") state.config = normalizeEngine(state.config);
      markDirty();
      if (input.hasAttribute("data-module-switch")) renderSettings();
    });
  });
  $("#cfg-export").addEventListener("click", () => {
    if (DEMO) return toast("演示模式不导出");
    location.href = `/api/v2/accounts/${state.accountId}/config/export`;
  });
  $("#cfg-import").addEventListener("change", async (ev) => {
    const file = ev.target.files[0];
    if (!file) return;
    try {
      const cfg = JSON.parse(await file.text());
      await api(`/api/v2/accounts/${state.accountId}/config/import`, { method: "POST", body: { config: cfg } });
      state.config = null; toast("配置已导入"); loadSettings();
    } catch (e) { toast("导入失败：" + e.message); }
  });
  $("#cfg-reset").addEventListener("click", async () => {
    if (!confirm("恢复默认配置？当前账号的自定义设置将被清空（引擎间隔保留）。")) return;
    try {
      await api(`/api/v2/accounts/${state.accountId}/config`, { method: "DELETE" });
      state.config = null; toast("已恢复默认"); loadSettings();
    } catch (e) { toast(e.message); }
  });
  bindConfigEditors(el);
  markDirty();
  bindSystemSettings();
}
function diffPaths(a, b, prefix = "", out = []) {
  const keys = new Set([...Object.keys(a || {}), ...Object.keys(b || {})]);
  for (const k of keys) {
    const path = prefix ? prefix + "." + k : k;
    const va = a?.[k], vb = b?.[k];
    if (va && vb && typeof va === "object" && typeof vb === "object" && !Array.isArray(va) && !Array.isArray(vb)) diffPaths(va, vb, path, out);
    else if (JSON.stringify(va) !== JSON.stringify(vb)) out.push({ path, from: vb, to: va });
  }
  return out;
}
const fmtVal = (v) => v === true ? "开" : v === false ? "关" : Array.isArray(v) ? v.join(",") || "（空）" : v == null ? "（未填）" : String(v);
function fieldLabelByPath(path) {
  for (const c of state.schema?.cards || []) {
    if (c.moduleKey && path === "script_modules." + c.moduleKey) return c.title + "（开关）";
    const f = c.fields.find((x) => x.path === path);
    if (f) return c.title + " · " + f.label;
  }
  return path;
}
function markDirty() {
  const diffs = state.config && state.configSaved ? diffPaths(state.config, state.configSaved) : [];
  $("#save-bar").classList.toggle("hide", !diffs.length || state.view !== "settings");
  $("#save-bar-text").textContent = diffs.length ? `已改 ${diffs.length} 项 · 查看` : "设置有未保存的修改";
  const panel = $("#change-panel");
  if (!diffs.length) panel.classList.add("hide");
  panel.innerHTML = diffs.map((d) =>
    `<div class="change-row"><span>${esc(fieldLabelByPath(d.path))}</span><span class="muted">${esc(fmtVal(d.from))} → <b>${esc(fmtVal(d.to))}</b></span></div>`).join("");
}
$("#save-bar-text").addEventListener("click", () => $("#change-panel").classList.toggle("hide"));
$("#save-discard").addEventListener("click", () => {
  state.config = clone(state.configSaved);
  markDirty(); renderSettings(); toast("已放弃未保存的修改");
});
$("#save-apply").addEventListener("click", async () => {
  const btn = $("#save-apply");
  btn.disabled = true; btn.textContent = "保存中…";
  try {
    const payload = normalizeEngine(state.config);
    const back = await api(`/api/v2/accounts/${state.accountId}/config`, {
      method: "PUT", body: { config: payload },
    });
    const backCfg = normalizeEngine(back.config);
    const loopOk = Number(backCfg._engine.loopIntervalMinutes) === Number(payload._engine.loopIntervalMinutes);
    state.config = backCfg;
    state.configSaved = clone(backCfg);
    $("#change-panel").classList.add("hide");
    markDirty(); renderSettings(); refreshOverview();
    toast(loopOk ? "设置已保存并回读确认，下一轮生效" : "已保存，但轮询间隔回读不一致，请检查");
  } catch (e) { toast("保存失败：" + e.message); }
  btn.disabled = false; btn.textContent = "保存设置";
});

/* ------------------------------------------------------------ 日志 */
const RUN_STATUS = {
  running: ["运行中", "badge-ok"], queued: ["排队中", "badge-blue"],
  finished: ["已完成", ""], stopped: ["已停止", "badge-warn"], failed: ["失败", "badge-danger"],
};
async function loadLogs() {
  const el = $("#view-logs");
  el.innerHTML = `<div class="view-head"><h1>日志</h1><div class="spacer"></div>
    <button class="btn btn-ghost btn-sm" id="logs-refresh">↻ 刷新</button></div>${skeletonHtml(2)}`;
  $("#logs-refresh").addEventListener("click", loadLogs);
  try {
    const q = new URLSearchParams({ limit: "30" });
    if (state.logAccount !== "all") q.set("accountId", state.logAccount);
    const d = await api(`/api/v2/runs?${q}`);
    state.runs = d.runs || [];
  } catch (e) {
    el.innerHTML += `<div class="card error">${esc(e.message)}</div>`;
    return;
  }
  renderLogs();
  // 有运行中的任务时自动刷新日志尾巴
  if (state.runs.some((r) => r.status === "running"))
    state.logTimer = setInterval(() => { if (state.view === "logs") loadLogs(); }, 20000);
}
function renderLogs() {
  const el = $("#view-logs");
  const kw = state.logSearch.trim().toLowerCase();
  const runs = state.runs.filter((r) => {
    if (state.logFilter === "error" && !(r.error || r.status === "failed")) return false;
    if (state.logFilter === "running" && r.status !== "running") return false;
    return !kw || JSON.stringify(r).toLowerCase().includes(kw);
  });
  el.innerHTML = `
    <div class="view-head"><h1>日志</h1><div class="spacer"></div>
      <button class="btn btn-ghost btn-sm" id="logs-refresh">↻ 刷新</button></div>
    <div class="card settings-tools">
      <div class="chips" style="margin-top:0">
        <button class="chip ${state.logAccount === "all" ? "active" : ""}" data-log-acct="all">全部账号</button>
        ${accounts().map((a) => `<button class="chip ${state.logAccount === String(a.id) ? "active" : ""}" data-log-acct="${a.id}">${esc(a.nick || a.gameUser)}</button>`).join("")}
      </div>
      <div class="chips">
        ${[["all", "全部"], ["running", "运行中"], ["error", "只看异常"]].map(([k, label]) =>
          `<button class="chip ${state.logFilter === k ? "active" : ""}" data-log-filter="${k}">${label}</button>`).join("")}
      </div>
      <div class="search-box">
        <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>
        <input id="log-search" placeholder="搜索日志关键词" value="${esc(state.logSearch)}" />
      </div>
      <p class="muted small">运行记录保留最近 3 天；点开一条看完整日志。</p>
    </div>
    ${runs.length ? runs.map((r) => {
      const [label, cls] = RUN_STATUS[r.status] || [r.status, ""];
      const acct = accountById(r.accountId);
      return `<button class="run-item ${state.runId === r.id ? "active" : ""}" data-run="${r.id}">
        <div class="run-main">
          <div class="run-title">#${r.id} · ${esc(acct?.nick || acct?.gameUser || ("账号 " + r.accountId))}
            <span class="badge ${cls}">${label}</span>
            <span class="muted small">${fmtTime(r.startedAt || r.createdAt)}${r.finishedAt ? " → " + fmtTime(r.finishedAt) : ""}</span>
          </div>
          ${r.error ? `<div class="run-tail error">${esc(r.error)}</div>` : ""}
          ${(r.tail || []).map((line) => `<div class="run-tail">${esc(line)}</div>`).join("")}
        </div>
        <svg class="chev" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="m9 6 6 6-6 6"/></svg>
      </button>
      ${state.runId === r.id ? '<div id="run-detail"></div>' : ""}`;
    }).join("") : '<div class="card empty">没有匹配的运行记录。</div>'}`;
  $("#logs-refresh").addEventListener("click", loadLogs);
  $$("[data-log-acct]", el).forEach((b) => b.addEventListener("click", () => { state.logAccount = b.dataset.logAcct; loadLogs(); }));
  $$("[data-log-filter]", el).forEach((b) => b.addEventListener("click", () => { state.logFilter = b.dataset.logFilter; renderLogs(); }));
  const applyLogSearch = (value) => {
    const next = String(value || "");
    if (state.logSearch === next) return;
    state.logSearch = next;
    renderLogs();
  };
  const logSearch = $("#log-search");
  logSearch.addEventListener("change", (ev) => applyLogSearch(ev.target.value));
  logSearch.addEventListener("keydown", (ev) => {
    if (ev.key !== "Enter") return;
    ev.preventDefault();
    applyLogSearch(ev.target.value);
    ev.target.blur();
  });
  $$("[data-run]", el).forEach((b) => b.addEventListener("click", async () => {
    const id = Number(b.dataset.run);
    state.runId = state.runId === id ? null : id;
    renderLogs();
    if (!state.runId) return;
    const detail = $("#run-detail");
    detail.innerHTML = skeletonHtml(1);
    try {
      const d = await api(`/api/v2/runs/${id}`);
      const lines = (d.run.log || "").split("\n").map((line) => {
        const cls = /失败|错误|error|异常|9777/i.test(line) ? "lg-err"
          : /成功|完成|收获|领取/.test(line) ? "lg-ok"
          : /跳过|等待|退避|频控/.test(line) ? "lg-warn" : "";
        return `<span class="${cls}">${esc(line)}</span>`;
      }).join("\n");
      detail.innerHTML = `<div class="card">
        <h2>运行 #${id} 日志 ${d.run.truncated ? '<span class="badge badge-warn">仅显示尾部</span>' : ""}</h2>
        <div class="log-box">${lines || "（暂无日志）"}</div></div>`;
      const box = $(".log-box", detail);
      box.scrollTop = box.scrollHeight;
    } catch (e) {
      detail.innerHTML = `<div class="card error">${esc(e.message)}</div>`;
    }
  }));
}

/* ------------------------------------------------------------ 活动 */
async function loadActivities() {
  const el = $("#view-activities");
  el.innerHTML = `<div class="view-head"><h1>活动</h1></div>${skeletonHtml(2)}`;
  let d;
  try { d = await api("/api/v2/activities"); }
  catch (e) { el.innerHTML = `<div class="card error">${esc(e.message)}</div>`; return; }
  const COVERAGE = {
    dedicated: ["专属模块", "badge-ok"],
    generic: ["通用领取", "badge-blue"],
    review: ["待评估", "badge-warn"],
  };
  el.innerHTML = `
    <div class="view-head"><h1>活动</h1>
      <span class="badge">${d.total} 个进行中</span><div class="spacer"></div>
      <button class="btn btn-ghost btn-sm" id="act-refresh">↻ 刷新</button></div>
    <div class="stat-row">
      <div class="stat-card"><div class="v">${d.dedicated}</div><div class="k">专属模块覆盖</div></div>
      <div class="stat-card"><div class="v">${d.generic}</div><div class="k">通用领取覆盖</div></div>
      <div class="stat-card"><div class="v">${d.review}</div><div class="k">带商店/订单待评估</div></div>
    </div>
    <div class="card">
      <p class="muted small" style="margin-top:0">活动清单由挂机每轮自动探测记录${d.updatedAt ? `（更新于 ${fmtTime(d.updatedAt)}）` : ""}。
      新活动出现会自动标记评估；抽奖商店/礼包等付费玩法不自动购买。</p>
      ${d.activities.length ? d.activities.map((a) => {
        const [label, cls] = COVERAGE[a.coverage] || [a.coverage, ""];
        const parts = [];
        if (a.taskCount) parts.push(`任务 ${a.taskCount}`);
        if (a.boxCount) parts.push(`宝箱 ${a.boxCount}`);
        if (a.shopCount) parts.push(`商店 ${a.shopCount}`);
        if (a.orderCount) parts.push(`订单 ${a.orderCount}`);
        const ends = a.endsAt && new Date(a.endsAt).getFullYear() < 2040 ? ` · 结束 ${fmtTime(a.endsAt)}` : "";
        return `<div class="act-row">
          <div class="grow"><div class="act-name">${esc(a.name)}</div>
          <div class="act-meta">${parts.join(" · ") || "无任务/宝箱"}${ends}</div></div>
          <span class="badge ${cls}">${label}</span>
        </div>`;
      }).join("") : '<div class="empty muted" style="text-align:center;padding:20px">还没有探测到活动，挂机跑一轮后出现。</div>'}
    </div>`;
  $("#act-refresh").addEventListener("click", loadActivities);
}

/* ------------------------------------------------------------ 兑换码 */
const KIND_LABEL = { long: "长期码", weekly: "周码", hourly: "小时码", unknown: "未知" };
async function loadRedeem() {
  const el = $("#view-redeem");
  if (!accounts().length) {
    el.innerHTML = '<div class="view-head"><h1>兑换码</h1></div><div class="card empty">还没有绑定游戏账号。</div>';
    return;
  }
  if (!state.redeemAccountId) state.redeemAccountId = state.accountId;
  el.innerHTML = `<div class="view-head"><h1>兑换码</h1></div>${skeletonHtml(2)}`;
  let d, sync = null;
  try {
    d = await api(`/api/v2/accounts/${state.redeemAccountId}/redeem`);
    sync = await api("/api/v2/redeem/sync-state").catch(() => null);
  } catch (e) {
    el.innerHTML = `<div class="card error">${esc(e.message)}</div>`;
    return;
  }
  const s = d.summary || {};
  const FILTERS = [["all", "全部"], ["valid", "未过期"], ["success", "已兑换"], ["expired", "已过期"]];
  const codes = (d.codes || []).filter((c) => {
    if (state.redeemFilter === "valid") return !c.expired;
    if (state.redeemFilter === "success") return c.attempt_status === "success" || c.attempt_status === "already_used";
    if (state.redeemFilter === "expired") return c.expired;
    return true;
  }).slice().reverse();
  el.innerHTML = `
    <div class="view-head"><h1>兑换码</h1><div class="spacer"></div>
      ${accountSelectHtml("redeem-account", state.redeemAccountId)}</div>
    <div class="stat-row">
      <div class="stat-card"><div class="v">${fmt(s.total)}</div><div class="k">码表总数（双账号共享）</div></div>
      <div class="stat-card"><div class="v">${fmt(s.success)}</div><div class="k">本账号已兑换</div></div>
      <div class="stat-card"><div class="v">${fmt(s.will_retry)}</div><div class="k">待尝试</div></div>
      <div class="stat-card"><div class="v">${fmt(s.expired)}</div><div class="k">已过期（不试）</div></div>
    </div>
    <div class="card">
      <p class="muted small" style="margin-top:0">码表全局共享：任一账号/渠道抓到的码，所有账号自动兑换。
      长期码永不过期；周码（TapTap）约一周；直播小时码次日中午过期。过期自动跳过，不反复试。
      ${sync?.lastSyncAt ? `上次同步 ${fmtTime(sync.lastSyncAt)}。` : ""}</p>
      <div class="chips">${FILTERS.map(([k, label]) =>
        `<button class="chip ${state.redeemFilter === k ? "active" : ""}" data-redeem-filter="${k}">${label}</button>`).join("")}</div>
      ${codes.length ? codes.slice(0, 120).map((c) => {
        const status = c.expired ? '<span class="badge">已过期</span>'
          : c.attempt_status === "success" ? '<span class="badge badge-ok">兑换成功</span>'
          : c.attempt_status === "already_used" ? '<span class="badge badge-blue">已使用</span>'
          : c.attempt_status === "failed" ? `<span class="badge badge-danger">失败${c.will_retry ? " · 将重试" : ""}</span>`
          : '<span class="badge badge-warn">待尝试</span>';
        return `<div class="code-row">
          <div class="grow"><div class="code-text">${esc(c.code)}</div>
          <div class="code-meta">${KIND_LABEL[c.kind] || c.kind}${c.source ? " · " + esc(c.source) : ""}
            ${c.expires_at ? " · 过期 " + fmtTime(c.expires_at) : ""}
            ${c.attempt_message ? " · " + esc(c.attempt_message) : ""}</div></div>
          ${status}
          ${c.attempt_status && !c.expired ? `<button class="btn btn-ghost btn-sm" data-reset-code="${esc(c.code)}">重试</button>` : ""}
        </div>`;
      }).join("") : '<div class="muted" style="text-align:center;padding:20px">这个筛选下没有码。</div>'}
      ${codes.length > 120 ? `<p class="muted small">仅显示最近 120 个（共 ${codes.length} 个）。</p>` : ""}
    </div>
    <div class="card">
      <h2>手动导入</h2>
      <p class="muted small">每行一个码，或粘贴 JSON 数组。长期码用 <code>[{"code":"...","kind":"long"}]</code>。</p>
      <textarea class="code-import" id="code-import" placeholder="每行一个兑换码"></textarea>
      <div class="row-flex"><button class="btn btn-primary btn-sm" id="code-import-btn">导入码表</button></div>
    </div>`;
  $("#redeem-account").addEventListener("change", (ev) => {
    state.redeemAccountId = Number(ev.target.value);
    loadRedeem();
  });
  $$("[data-redeem-filter]", el).forEach((b) => b.addEventListener("click", () => {
    state.redeemFilter = b.dataset.redeemFilter;
    loadRedeem();
  }));
  $$("[data-reset-code]", el).forEach((b) => b.addEventListener("click", async () => {
    try {
      await api(`/api/v2/accounts/${state.redeemAccountId}/redeem/reset`, {
        method: "POST", body: { code: b.dataset.resetCode },
      });
      toast("已重置，下一轮挂机会重新尝试");
      loadRedeem();
    } catch (e) { toast(e.message); }
  }));
  $("#code-import-btn").addEventListener("click", async () => {
    const raw = $("#code-import").value.trim();
    if (!raw) return toast("先粘贴兑换码");
    let codes;
    try {
      codes = raw.startsWith("[") ? JSON.parse(raw)
        : raw.split(/\s+/).filter(Boolean).map((code) => ({ code }));
    } catch { return toast("JSON 解析失败"); }
    try {
      const r = await api("/api/v2/redeem/import", { method: "POST", body: { codes } });
      toast(`导入完成：新增 ${r.summary?.added ?? "?"} 个`);
      loadRedeem();
    } catch (e) { toast("导入失败：" + e.message); }
  });
}

/* ------------------------------------------------------------ 账号 */
function loadAccount() {
  const el = $("#view-account");
  el.innerHTML = `
    <div class="view-head"><h1>账号</h1></div>
    ${accounts().length ? `<div class="account-grid">${accounts().map((a) => {
      const isAlipay = a.channel === "alipay";
      const credState = a.alipay && a.alipay.configured ? (a.alipay.complete ? "已配置" : "不完整") : "未配置";
      return `
      <div class="card">
        <h2>${esc(a.nick || a.gameUser)} <span class="badge ${isAlipay ? "badge-warn" : "badge-ok"}">${esc(a.channelLabel || (isAlipay ? "支付宝渠道服" : "官服"))}</span></h2>
        <div class="kv-grid">
          <div class="kv"><div class="k">${isAlipay ? "OPEN_ID" : "游戏账号"}</div><div class="v">${esc(a.gameUser)}</div></div>
          <div class="kv"><div class="k">区服</div><div class="v">${esc(a.server ?? "—")}</div></div>
          <div class="kv"><div class="k">状态</div><div class="v">${a.run ? "托管中" : esc(a.status || "未运行")}</div></div>
          <div class="kv"><div class="k">开机自启</div><div class="v">${a.autoStart ? "开" : "关"}</div></div>
          <div class="kv"><div class="k">启用模块</div><div class="v">${a.modules.enabled}/${a.modules.total}</div></div>
          <div class="kv"><div class="k">${isAlipay ? "支付宝凭据" : "登录票据"}</div><div class="v">${isAlipay ? credState : (a.hasBundle ? "已缓存" : "无")}</div></div>
        </div>
        <div class="row-flex">
          <button class="btn btn-ghost btn-sm" data-acct-settings="${a.id}">模块设置</button>
          <button class="btn btn-danger btn-sm" data-acct-delete="${a.id}">删除账号</button>
        </div>
        ${isAlipay ? `<details class="alipay-update" style="margin-top:10px">
          <summary class="muted small" style="cursor:pointer">更新支付宝凭据（重新上传 HAR）</summary>
          <div style="display:grid;gap:8px;margin-top:8px">
            <input type="file" accept=".har,.json,application/json" data-alipay-file="${a.id}" />
            <textarea rows="2" data-alipay-text="${a.id}" placeholder="或粘贴 HAR / Cookie / 请求头文本"></textarea>
            <button class="btn btn-ghost btn-sm" type="button" data-alipay-update="${a.id}">解析并保存</button>
          </div>
        </details>` : ""}
      </div>`;
    }).join("")}</div>` : '<div class="card empty">还没有绑定游戏账号。</div>'}
    <div class="card">
      <h2>添加游戏账号</h2>
      <form id="add-account-form">
        <label>渠道
          <select name="channel" id="add-channel">
            <option value="official">官服（游戏账号 + 密码）</option>
            <option value="alipay">支付宝渠道服（上传 HAR 登录态）</option>
          </select>
        </label>
        <div id="add-official-fields">
          <label>备注名（可选）<input name="label" placeholder="如：大号" /></label>
          <label>游戏账号<input name="gameUser" autocomplete="off" /></label>
          <label>游戏密码<input name="gamePass" type="password" autocomplete="new-password" /></label>
          <label>区服编号（可选）<input name="serverIndex" type="number" min="0" placeholder="如 1234" /></label>
        </div>
        <div id="add-alipay-fields" hidden>
          <label>备注名（可选）<input name="alipayLabel" placeholder="如：支付宝大号" /></label>
          <label>上传 HAR 文件（浏览器 F12 → Network → 右键 Save all as HAR）
            <input type="file" id="alipay-har-file" accept=".har,.json,application/json" />
          </label>
          <label>或粘贴 HAR / 凭据文本
            <textarea id="alipay-har-text" rows="3" placeholder="整份 HAR JSON，或 Cookie / 请求头 / KEY=VALUE 文本"></textarea>
          </label>
          <button type="button" class="btn btn-ghost btn-sm" id="alipay-har-parse">解析 HAR 并填充</button>
          <div class="grid2">
            <label>CTOKEN<input name="alipay_CTOKEN" id="alipay-CTOKEN" autocomplete="off" /></label>
            <label>PC_USER_ID<input name="alipay_PC_USER_ID" id="alipay-PC_USER_ID" autocomplete="off" /></label>
            <label>PC_TOKEN<input name="alipay_PC_TOKEN" id="alipay-PC_TOKEN" autocomplete="off" /></label>
            <label>BABI_TOKEN<input name="alipay_BABI_TOKEN" id="alipay-BABI_TOKEN" autocomplete="off" /></label>
            <label>OPEN_ID<input name="alipay_OPEN_ID" id="alipay-OPEN_ID" autocomplete="off" /></label>
          </div>
          <label>区服编号（可选）<input name="alipayServerIndex" type="number" min="0" placeholder="默认用账号 lastGsIdx / 730" /></label>
          <p class="muted small">支付宝渠道没有账号密码：HAR 解析在服务端完成（POST /api/v2/alipay/har），5 项凭据只保存在本机数据库；过期后重新上传 HAR 即可。</p>
        </div>
        <button class="btn btn-primary" type="submit">添加账号</button>
        <p class="muted small">官服账号密码只保存在本机数据库，不进仓库。添加后到总览启动托管、选一键预设即可。</p>
      </form>
    </div>
    <div class="card">
      <h2>修改控制台密码</h2>
      <form id="password-form">
        <label>原密码<input name="oldPassword" type="password" required autocomplete="current-password" /></label>
        <label>新密码（至少 6 位）<input name="newPassword" type="password" required autocomplete="new-password" /></label>
        <button class="btn btn-primary" type="submit">修改密码</button>
      </form>
    </div>
    <div class="card">
      <h2>关于 2.0</h2>
      <p class="muted small">协议层复用已验证的 1.x 核心；后端 API 重组（统一信封 + SSE 实时推送），
      并提供 MCP 工具入口（POST /mcp，令牌在本机 data/mcp-token），AI 客户端可直接查总览、看日志、应用预设。
      1.x 控制台保留在 <a href="/legacy/">/legacy/</a> 可回滚对照。</p>
    </div>`;
  $$("[data-acct-settings]", el).forEach((b) => b.addEventListener("click", () => {
    state.accountId = Number(b.dataset.acctSettings);
    state.config = null;
    switchView("settings");
  }));
  $$("[data-acct-delete]", el).forEach((b) => b.addEventListener("click", async () => {
    if (!confirm("确定删除这个游戏账号？托管配置与统计将一并删除。")) return;
    try {
      await api(`/api/v2/accounts/${b.dataset.acctDelete}`, { method: "DELETE" });
      toast("已删除");
      await refreshOverview();
      loadAccount();
    } catch (e) { toast(e.message); }
  }));
  /* 渠道切换：官服显示账号密码，支付宝显示 HAR 上传 + 5 项凭据 */
  const channelSel = $("#add-channel", el);
  const officialFields = $("#add-official-fields", el);
  const alipayFields = $("#add-alipay-fields", el);
  const ALIPAY_FIELDS = ["CTOKEN", "PC_USER_ID", "PC_TOKEN", "BABI_TOKEN", "OPEN_ID"];
  const syncChannelFields = () => {
    const isAlipay = channelSel && channelSel.value === "alipay";
    if (officialFields) officialFields.hidden = isAlipay;
    if (alipayFields) alipayFields.hidden = !isAlipay;
  };
  if (channelSel) { channelSel.addEventListener("change", syncChannelFields); syncChannelFields(); }
  const fillAlipayCreds = (r) => {
    let n = 0;
    for (const k of ALIPAY_FIELDS) {
      const input = $(`#alipay-${k}`, el);
      if (input && r.credentials && r.credentials[k]) { input.value = r.credentials[k]; n++; }
    }
    toast(r.complete ? `HAR 解析成功：已填入 ${n}/5 个凭据字段` : `已填入 ${n}/5，缺少：${(r.missing || []).join("、")}`);
  };
  const parseHarText = async (text) => {
    const r = await api("/api/v2/alipay/har", { method: "POST", body: { har: text } });
    fillAlipayCreds(r);
  };
  const harFileInput = $("#alipay-har-file", el);
  if (harFileInput) harFileInput.addEventListener("change", async (ev) => {
    const f = ev.target.files && ev.target.files[0];
    if (!f) return;
    try { await parseHarText(await f.text()); } catch (e) { toast("HAR 解析失败：" + e.message); }
  });
  const harParseBtn = $("#alipay-har-parse", el);
  if (harParseBtn) harParseBtn.addEventListener("click", async () => {
    const text = ($("#alipay-har-text", el)?.value || "").trim();
    if (!text) return toast("先粘贴 HAR 或凭据文本");
    try { await parseHarText(text); } catch (e) { toast("HAR 解析失败：" + e.message); }
  });
  /* 已有支付宝账号：重新上传 HAR 更新凭据 */
  $$("[data-alipay-update]", el).forEach((btn) => btn.addEventListener("click", async () => {
    const id = btn.dataset.alipayUpdate;
    const text = ($(`[data-alipay-text="${id}"]`, el)?.value || "").trim();
    const file = $(`[data-alipay-file="${id}"]`, el)?.files?.[0];
    btn.disabled = true;
    try {
      let har = text;
      if (!har && file) har = await file.text();
      if (!har) { toast("先选择 HAR 文件或粘贴文本"); btn.disabled = false; return; }
      await api(`/api/v2/accounts/${id}/alipay-creds`, { method: "PUT", body: { har } });
      toast("支付宝凭据已更新（重启托管后生效）");
      await refreshOverview();
      loadAccount();
    } catch (e) { toast(e.message); }
    btn.disabled = false;
  }));
  $("#add-account-form").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const fd = new FormData(ev.target);
    const channel = String(fd.get("channel") || "official");
    const btn = ev.target.querySelector("button[type=submit]");
    btn.disabled = true; btn.textContent = channel === "alipay" ? "保存凭据中…" : "探测登录中…";
    try {
      let r;
      if (channel === "alipay") {
        const creds = {};
        for (const k of ALIPAY_FIELDS) {
          const v = String(fd.get("alipay_" + k) || "").trim();
          if (v) creds[k] = v;
        }
        r = await api("/api/v2/accounts", { method: "POST", body: {
          channel: "alipay", label: fd.get("alipayLabel"), alipay: creds,
          serverIndex: fd.get("alipayServerIndex") || null,
        } });
      } else {
        r = await api("/api/v2/accounts", { method: "POST", body: {
          label: fd.get("label"), gameUser: fd.get("gameUser"),
          gamePass: fd.get("gamePass"), serverIndex: fd.get("serverIndex"),
        } });
      }
      toast("已添加。" + (r.probe || ""));
      await refreshOverview();
      loadAccount();
    } catch (e) { toast(e.message); }
    btn.disabled = false; btn.textContent = "添加账号";
  });
  $("#password-form").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const fd = new FormData(ev.target);
    try {
      await api("/api/v2/me/password", { method: "POST", body: {
        oldPassword: fd.get("oldPassword"), newPassword: fd.get("newPassword"),
      } });
      toast("密码已修改");
      ev.target.reset();
    } catch (e) { toast(e.message); }
  });
}

/* ------------------------------------------------------------ 演示数据 */
function demoSchema() {
  const card = (id, title, desc, category, moduleKey, fields = []) =>
    ({ id, title, desc, category, moduleKey, switchPath: null, fields });
  const f = (path, label, tooltip = "") => ({ path, label, tooltip, options: [] });
  return {
    categories: [],
    cards: [
      card("mod-land", "种花配置", "收获、补种、浇水", "planting", "land", [
        f("land_plant.restock_count", "补库存数量"), f("land_plant.use_speed_card", "使用加速卡")]),
      card("mod-daily-sign", "自动签到", "每日签到领取", "basic", "daily_sign"),
      card("mod-friend-steal", "好友偷花", "自动偷好友成熟的花", "social", "friend_steal", [
        f("friend_steal.max_steal_per_cycle", "每轮最多偷花数")]),
      card("mod-zoo", "喂猫撸猫", "喵屋日常", "pet", "zoo", [f("zoo.auto_buy_food", "自动买猫粮")]),
      card("mod-redeem", "兑换码", "自动兑换新码", "basic", "redeem_code"),
    ],
  };
}
function demoApi(path, opts = {}) {
  const acct = (id, nick, gameUser, server, gold) => ({
    id, nick, gameUser, server, status: "running", lastError: null,
    autoStart: true, hasBundle: true, run: { id: 100 + id, status: "running", startedAt: Date.now() - 36e5 },
    sessionReady: true, modules: { enabled: 62, total: 70 },
    land: { total: 64, ripe: 8, growing: 44, needWater: 4, empty: 8 },
    videoDouble: { active: id === 1, endAt: Date.now() + (id === 1 ? 5400000 : 0), remainMs: id === 1 ? 5400000 : 0 },
    todayOrders: { customer: id === 1 ? 12 : 3 },
    today: [
      { key: "gld", label: "金币", day: gold }, { key: "exp", label: "经验", day: 86400 },
      { key: "flower_harvest_num", label: "收花数", day: 512 }, { key: "dmd", label: "钻石", day: 36 },
    ],
  });
  const accountsDemo = [acct(1, "s1234.示例花园", "demo1", 1234, 486200), acct(2, "s5678.示例小院", "demo2", 5678, 312750)];
  if (path === "/api/v2/auth/me") return { user: { id: 1, username: "演示用户", role: "admin" }, version: "2.1.0", scheduler: true };
  if (path === "/api/v2/catalogs") return {
    flowers: [
      { id: 23001, name: "白百合", quality: 1 }, { id: 23002, name: "康乃馨", quality: 1 },
      { id: 23003, name: "铃兰", quality: 1 }, { id: 23004, name: "黄百合", quality: 1 },
    ],
    items: { 954: "随机药剂", 955: "随机肥料", 1401: "初级花之精粹" },
  };
  if (path === "/api/v2/presets") return { presets: [
    { key: "full", label: "🌕 全自动", desc: "常用模块全开，付费项不开。", modules: 62 },
    { key: "planting", label: "🌱 只种花", desc: "只种花培育。", modules: 10 },
    { key: "rest", label: "🌙 休息", desc: "仅签到/邮件/兑换码。", modules: 3 },
  ] };
  if (path === "/api/v2/icons") return { available: false, items: {}, flowers: {}, seeds: {}, resources: {} };
  if (path === "/api/v2/overview") return {
    at: Date.now(), version: "2.1.0", scheduler: true, running: 2, accounts: accountsDemo,
    todayTotals: [
      { key: "gld", label: "金币", day: 798950 }, { key: "exp", label: "经验", day: 172800 },
      { key: "flower_harvest_num", label: "收花数", day: 1024 }, { key: "dmd", label: "钻石", day: 72 },
    ],
  };
  if (path.includes("/dashboard")) return {
    daily: Array.from({ length: 14 }, (_, i) => ({ stat_date: `2026-12-${i + 7}`, gld: 200000 + i * 26000 + (i % 3) * 40000 })),
  };
  if (path.includes("/config") && (!opts.method || opts.method === "GET")) return {
    accountId: 1, custom: true, revision: "demo", moduleNames: {},
    config: {
      script_modules: { land: true, daily_sign: true, friend_steal: true, zoo: true, redeem_code: true },
      land_plant: { plant_mode: "restock", restock_count: 1500, use_speed_card: false },
      friend_steal: { max_steal_per_cycle: 50 }, zoo: { auto_buy_food: false },
      _engine: { loopIntervalMinutes: 3, intervalMs: 180000, delayMs: 1500 },
    },
  };
  if (path.startsWith("/api/v2/runs?")) return { runs: [
    { id: 102, accountId: 1, status: "running", startedAt: Date.now() - 36e5, finishedAt: null, error: null,
      tail: ["[12:01:03] 收获 24/24 并续种完成", "[12:01:20] 居民订单交付 6 单"] },
    { id: 101, accountId: 2, status: "finished", startedAt: Date.now() - 72e5, finishedAt: Date.now() - 36e5, error: null,
      tail: ["[11:02:44] 每日任务宝箱已领取"] },
  ], nextBefore: null };
  if (path === "/api/v2/activities") return {
    updatedAt: new Date().toISOString(), total: 4, dedicated: 2, generic: 1, review: 1,
    activities: [
      { name: "花之密令第18期", coverage: "dedicated", taskCount: 12, boxCount: 5, shopCount: 0, orderCount: 0, endsAt: null },
      { name: "为紫打call改造", coverage: "dedicated", taskCount: 0, boxCount: 4, shopCount: 1, orderCount: 0, endsAt: null },
      { name: "拾露生花", coverage: "generic", taskCount: 8, boxCount: 5, shopCount: 0, orderCount: 0, endsAt: null },
      { name: "精灵花抽奖商店17期", coverage: "review", taskCount: 0, boxCount: 0, shopCount: 1, orderCount: 0, endsAt: null },
    ],
  };
  if (path.includes("/redeem") && !path.includes("sync")) return {
    summary: { total: 127, success: 31, will_retry: 2, expired: 114 },
    codes: [
      { code: "冬庭拾趣花影从容", kind: "hourly", source: "worldchat", expired: false, attempt_status: "success", attempt_message: null, expires_at: new Date(Date.now() + 36e5).toISOString(), will_retry: false },
      { code: "示例长期码", kind: "long", source: "manual", expired: false, attempt_status: "success", attempt_message: null, expires_at: null, will_retry: false },
      { code: "上周礼包码示例", kind: "weekly", source: "taptap", expired: true, attempt_status: "failed", attempt_message: "已过期", expires_at: new Date(Date.now() - 864e5).toISOString(), will_retry: false },
    ],
  };
  if (path === "/api/v2/redeem/sync-state") return { lastSyncAt: Date.now() - 36e5 };
  if (path.includes("/preset")) return { dryRun: !!opts.body?.dryRun, changes: [], verified: true };
  return { done: true };
}

/* ------------------------------------------------------------ 启动 */
async function boot() {
  if (DEMO) $("#demo-badge").classList.remove("hide");
  let me;
  try {
    me = await api("/api/v2/auth/me");
  } catch {
    $("#login-view").classList.remove("hide");
    return;
  }
  state.user = me.user;
  state.scheduler = me.scheduler !== false;
  if (!state.scheduler) $("#verify-badge").classList.remove("hide");
  const chip = $("#user-chip");
  chip.textContent = me.user.username;
  chip.classList.remove("hide");
  $("#logout-btn").classList.remove("hide");
  $("#login-view").classList.add("hide");
  $("#main-view").classList.remove("hide");
  try { state.presets = (await api("/api/v2/presets")).presets || []; } catch { state.presets = []; }
  try { state.icons = await api("/api/v2/icons"); } catch { state.icons = null; }
  await refreshOverview();
  startLive();
  const saved = localStorage.getItem("garden2-view");
  switchView(NAV.some(([k]) => k === saved) ? saved : "overview");
}
$("#login-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const err = $("#login-error");
  err.classList.add("hide");
  try {
    await api("/api/v2/auth/login", { method: "POST", body: {
      username: $("#login-user").value, password: $("#login-pass").value,
    } });
    boot();
  } catch (e) {
    err.textContent = e.message;
    err.classList.remove("hide");
  }
});
$("#logout-btn").addEventListener("click", async () => {
  await api("/api/v2/auth/logout", { method: "POST", body: {} }).catch(() => {});
  location.reload();
});
boot();
