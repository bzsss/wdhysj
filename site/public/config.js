/* config.js — 账号挂机配置编辑器
 * 数据驱动：/config-schema.json（69 张模块卡片 + 284 个带中文 label/tooltip 的字段）
 * 布局对齐参考站 .script-settings-layout：
 *   左侧竖排分类导航（基础配置 / 种植 / 订单 / 公会 / 活动）
 *   右侧内容区按分类分面板，模块卡片开关一开，参数区自动展开
 */
"use strict";

/* 品质枚举（参考站 target_qualities / quality_filter 用数字 1-5） */
const QUALITIES = [
  { value: 1, label: "凡" },
  { value: 2, label: "普" },
  { value: 3, label: "珍" },
  { value: 4, label: "华" },
  { value: 5, label: "仙" },
];

/* 时间类字段 → time 控件 */
const TIME_RE = /(time_start|time_end|fallback_time)$/;

let SCHEMA = null;

/** 读路径 */
function getPath(obj, path) {
  const parts = String(path).split(".");
  let o = obj;
  for (const k of parts) {
    if (o === null || typeof o !== "object" || !(k in o)) return undefined;
    o = o[k];
  }
  return o;
}

/** 写路径（中间层缺则补对象） */
function setPath(obj, path, val) {
  const parts = String(path).split(".");
  let o = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    if (o[parts[i]] === null || typeof o[parts[i]] !== "object") o[parts[i]] = {};
    o = o[parts[i]];
  }
  o[parts[parts.length - 1]] = val;
}

/** 品质类数组字段 */
function isQualityField(path) {
  return /(qualities|quality_filter|take_quality_filter|share_quality_filter|shop_target_qualities)$/.test(path);
}

/** 花朵多选字段（指定花朵 / 黑名单）：按花名搜索的下拉 */
function isFlowerField(path) {
  return /(specific_flower_ids|plant_blacklist|custom_plant_flowers)$/.test(path);
}

/** 花名册（由 renderConfigFull 拉取后填充） */
window.__flowers = window.__flowers || { byId: new Map(), list: [] };
function flowerName(id) {
  const f = window.__flowers.byId.get(Number(id));
  return f ? f.name : String(id);
}

/** 卡片的开关落到哪个配置路径：script_modules.<key> 或卡片自带的 switchPath */
function switchPathOf(card) {
  if (card.moduleKey) return "script_modules." + card.moduleKey;
  return card.switchPath || null;
}

/** 渲染单个字段控件 */
function fieldHtml(f, cfg, accId) {
  const path = f.path;
  const cur = getPath(cfg, path);
  const label = esc(f.label || path.split(".").pop());
  const tip = f.tooltip ? ` title="${esc(f.tooltip)}"` : "";
  const hint = f.tooltip ? `<div class="fhint">${esc(f.tooltip)}</div>` : "";
  const dataAttr = `data-cfg-p="${esc(path)}" data-acc="${accId}"`;

  // 1) 品质数组 → 多选按钮（必须排在 options 之前：这类字段也带凡/普/珍/华/仙 选项）
  if (Array.isArray(cur) && isQualityField(path)) {
    const sel = new Set(cur.map(Number));
    const pool = (Array.isArray(f.options) && f.options.length)
      ? f.options.map((o) => ({ value: Number(String(o.value).replace(/^['"]|['"]$/g, "")), label: o.label }))
      : QUALITIES;
    const btns = pool.filter((q) => Number.isFinite(q.value)).map((q) =>
      `<button type="button" class="qbtn${sel.has(q.value) ? " on" : ""}" data-q="${q.value}" data-cfg-p="${esc(path)}" data-acc="${accId}">${esc(q.label)}</button>`
    ).join("");
    return `<div class="field"${tip}><span>${label}</span><div class="qrow">${btns}</div>${hint}</div>`;
  }

  // 2) 枚举 → 下拉
  if (Array.isArray(f.options) && f.options.length) {
    const opts = f.options.map((o) => {
      const v = String(o.value).replace(/^['"]|['"]$/g, "");
      const sel = String(cur) === v ? " selected" : "";
      return `<option value="${esc(v)}"${sel}>${esc(o.label)}</option>`;
    }).join("");
    return `<label class="field"${tip}><span>${label}</span><select ${dataAttr} data-kind="opt">${opts}</select>${hint}</label>`;
  }

  // 3) 布尔 → 开关
  if (typeof cur === "boolean") {
    return `<label class="field field-sw"${tip}><span>${label}</span><span class="switch"><input type="checkbox" ${dataAttr} data-kind="bool" ${cur ? "checked" : ""} /><span class="knob"></span></span>${hint}</label>`;
  }

  // 4) 数字
  if (typeof cur === "number") {
    return `<label class="field"${tip}><span>${label}</span><input type="number" step="any" ${dataAttr} data-kind="num" value="${cur}" />${hint}</label>`;
  }

  // 5) 时间
  if (typeof cur === "string" && TIME_RE.test(path)) {
    return `<label class="field"${tip}><span>${label}</span><input type="time" ${dataAttr} data-kind="str" value="${esc(cur)}" />${hint}</label>`;
  }

  // 6) 花朵多选 → 按花名搜索的下拉（指定花朵 / 黑名单）
  if (Array.isArray(cur) && isFlowerField(path)) {
    return flowerSelectHtml(path, cur, accId, label, tip, hint);
  }

  // 7) 数组 → 逗号分隔
  if (Array.isArray(cur)) {
    return `<label class="field"${tip}><span>${label}</span><input ${dataAttr} data-kind="list" value="${esc(cur.join(","))}" placeholder="逗号分隔，留空为全部" />${hint}</label>`;
  }

  // 7) 对象（task_priority / item_rules）→ JSON
  if (cur && typeof cur === "object") {
    return `<label class="field field-wide"${tip}><span>${label}</span><textarea ${dataAttr} data-kind="json" rows="2" spellcheck="false">${esc(JSON.stringify(cur))}</textarea>${hint}</label>`;
  }

  // 8) 字符串
  const isNull = cur === null || cur === undefined;
  return `<label class="field"${tip}><span>${label}</span><input ${dataAttr} data-kind="str" value="${isNull ? "" : esc(String(cur))}" placeholder="${isNull ? "留空" : ""}" />${hint}</label>`;
}

/** 花朵多选器 HTML（按花名搜索；隐藏 input 复用 list 收集逻辑） */
function flowerSelectHtml(path, cur, accId, label, tip, hint) {
  const sel = (cur || []).map(Number).filter((n) => n > 0);
  const chips = sel.map((id) =>
    `<span class="flw-chip" data-id="${id}">${esc(flowerName(id))}<button type="button" class="flw-x" data-id="${id}" aria-label="移除">×</button></span>`
  ).join("");
  const isSpec = /specific_flower_ids$/.test(path);
  const sub = isSpec
    ? `<div class="fhint">仅「种植模式 = 指定花朵」时作为可种花白名单；其他模式此项不起过滤作用</div>`
    : (/(plant_blacklist)$/.test(path) ? `<div class="fhint">这些花永不参与种植</div>` : "");
  return `<div class="field field-wide"${tip}>
    <span>${label}</span>
    <div class="flw-sel" data-flowersel="${esc(path)}" data-acc="${accId}">
      <input class="flw-search" type="text" placeholder="搜索花名…" autocomplete="off" />
      <div class="flw-drop" hidden></div>
      <div class="flw-chips">${chips || '<span class="flw-empty">未选择</span>'}</div>
      <input type="hidden" data-cfg-p="${esc(path)}" data-acc="${accId}" data-kind="list" value="${sel.join(",")}" />
    </div>
    ${sub}${hint}
  </div>`;
}

/** 花朵多选器样式（仅注入一次） */
function ensureFlowerStyles() {
  if (document.getElementById("cfg-flower-style")) return;
  const s = document.createElement("style");
  s.id = "cfg-flower-style";
  s.textContent = `
  .flw-sel{position:relative;width:100%}
  .flw-search{width:100%;box-sizing:border-box;padding:7px 9px;border:1px solid var(--bd,#f0dfbf);border-radius:7px;background:var(--input,#fffaf0);color:#4b3720;font-size:13px}
  .flw-drop{position:absolute;z-index:30;left:0;right:0;max-height:240px;overflow:auto;margin-top:4px;background:var(--panel,#fffdf7);border:1px solid var(--bd,#f0dfbf);border-radius:8px;box-shadow:0 8px 24px rgba(120,90,40,.18)}
  .flw-opt{padding:7px 10px;cursor:pointer;display:flex;justify-content:space-between;gap:8px;font-size:13px;color:#4b3720}
  .flw-opt:hover,.flw-opt.active{background:var(--hl,#fff5df)}
  .flw-opt .q{opacity:.6;font-size:11px}
  .flw-chips{display:flex;flex-wrap:wrap;gap:6px;margin-top:7px}
  .flw-chip{display:inline-flex;align-items:center;gap:5px;background:var(--hl,#fff5df);border:1px solid var(--bd,#f0dfbf);border-radius:20px;padding:3px 6px 3px 10px;font-size:12px;color:#4b3720}
  .flw-x{border:none;background:transparent;color:#8c7a60;cursor:pointer;font-size:14px;line-height:1;padding:0 2px;opacity:.7}
  .flw-x:hover{opacity:1;color:#d2691e}
  .flw-empty{color:var(--mut,#8c7a60);font-size:12px}
  `;
  document.head.appendChild(s);
}

/* 兑换码面板（对齐参考站导航底部的「兑换码」项） */
const REDEEM_CAT = "redeem";
const REDEEM_STATUS = {
  success: { label: "已兑换", cls: "ok" },
  already_used: { label: "已领过", cls: "warn" },
  failed: { label: "失败", cls: "err" },
  null: { label: "未尝试", cls: "" },
};

function ensureRedeemStyles() {
  if (document.getElementById("cfg-redeem-style")) return;
  const s = document.createElement("style");
  s.id = "cfg-redeem-style";
  s.textContent = `
  .redeem-pane{display:flex;flex-direction:column;gap:12px}
  .redeem-toolbar{display:flex;align-items:center;gap:12px;flex-wrap:wrap}
  .redeem-empty{padding:28px 16px;text-align:center;color:#8c7a60;font-size:13px;background:linear-gradient(#fffdf7,#fff5df);border:1px dashed #f1dfbb;border-radius:16px}
  .redeem-list{display:flex;flex-direction:column;gap:8px}
  .redeem-row{display:grid;grid-template-columns:1fr auto auto auto;align-items:center;gap:12px;padding:11px 14px;background:linear-gradient(#fffdf7 0%,#fff5df 100%);border:1px solid #f1dfbb;border-radius:12px}
  .redeem-code{color:#4b3720;font-weight:700;font-size:13px;word-break:break-all}
  .redeem-time{color:#8c7a60;font-size:12px;font-variant-numeric:tabular-nums}
  .redeem-st{font-size:12px;font-weight:700;padding:2px 9px;border-radius:20px;border:1px solid #f0dfbf;background:#fffaf0;color:#8c7a60;white-space:nowrap}
  .redeem-st.ok{background:#e8f6ec;border-color:#b9e2c6;color:#2f8a4e}
  .redeem-st.warn{background:#fff4dd;border-color:#f0d9a8;color:#a9791b}
  .redeem-st.err{background:#fdeceb;border-color:#f2c9c6;color:#b94a42}
  .redeem-reset{font-size:12px;padding:3px 10px;border-radius:8px;border:1px solid #f0dfbf;background:#fffaf0;color:#8c7a60;cursor:pointer}
  .redeem-reset:hover{background:#fff5df;color:#4b3720}
  @media (max-width:720px){.redeem-row{grid-template-columns:1fr auto;grid-auto-rows:auto;row-gap:6px}.redeem-time{display:none}}
  `;
  document.head.appendChild(s);
}

/** 加载某账号的兑换码面板 */
async function loadRedeemPane(accId) {
  const box = $("#redeem-pane-" + accId);
  if (!box) return;
  ensureRedeemStyles();
  box.innerHTML = `<span class="muted">加载兑换码…</span>`;
  let data;
  try { data = await api(`/api/accounts/${accId}/redeem-codes`); }
  catch (e) { box.innerHTML = `<div class="msg err">${esc(e.message)}</div>`; return; }

  const isAdmin = window.__me?.user?.role === "admin";
  const s = data.summary || {};
  const toolbar = `
    <div class="redeem-toolbar">
      ${isAdmin ? `<button class="pri" data-redeem-sync="${accId}">同步最新码表</button>` : ""}
      <span class="muted" style="font-size:12px">
        共 ${s.total || 0} 个 · 待尝试 ${s.unused || 0} · 已兑换 ${s.success || 0} · 已领过 ${s.already_used || 0}
      </span>
    </div>
    <div class="msg" id="redeem-msg-${accId}"></div>`;

  if (!data.codes || !data.codes.length) {
    box.innerHTML = toolbar + `<div class="redeem-empty">码表为空。${isAdmin ? "点「同步最新码表」从上游拉取。" : "请联系管理员同步码表。"}</div>`;
    return;
  }

  const rows = data.codes.map((c) => {
    const st = REDEEM_STATUS[c.attempt_status] || REDEEM_STATUS[null];
    return `<div class="redeem-row">
      <span class="redeem-code">${esc(c.code)}</span>
      <span class="redeem-time">${c.created_at ? esc(String(c.created_at).slice(0, 10)) : "-"}</span>
      <span class="redeem-st ${st.cls}" title="${esc(c.attempt_message || "")}">${st.label}</span>
      <button type="button" class="redeem-reset" data-redeem-reset="${accId}" data-code="${esc(c.code)}">重置</button>
    </div>`;
  }).join("");

  box.innerHTML = toolbar + `<div class="redeem-list">${rows}</div>`;
}


/** 从上游同步码表（管理员） */
async function syncRedeem(accId) {
  const msg = $("#redeem-msg-" + accId);
  try {
    const r = await api("/api/admin/game-redeem-codes/sync-latest", { method: "POST" });
    if (!r || r.ok === false) {
      if (msg) { msg.className = "msg err"; msg.textContent = (r && r.message) || "同步失败"; }
      return;
    }
    const s = r.summary || {};
    toast(`同步完成：新增 ${s.created || 0}，更新 ${s.updated || 0}`);
    await loadRedeemPane(accId);
  } catch (e) {
    if (msg) { msg.className = "msg err"; msg.textContent = e.message; }
  }
}

/** 重置某码在本账号的尝试记录 */
async function resetRedeem(accId, code) {
  try {
    await api(`/api/accounts/${accId}/redeem-codes/reset`, { method: "POST", body: { code } });
    await loadRedeemPane(accId);
  } catch (e) { toast(e.message, "err"); }
}

/** 渲染一张模块卡片（对齐参考站 .module-switch-card / .friend-steal-panel 结构） */
function cardHtml(card, cfg, accId) {
  const swPath = switchPathOf(card);
  const on = swPath ? !!getPath(cfg, swPath) : true;
  const n = card.fields.length;
  const fields = card.fields.map((f) => fieldHtml(f, cfg, accId)).join("");

  // 注意：这里必须是 <label>，input 是 display:none，靠 label 包住才能点到
  const sw = swPath
    ? `<label class="switch"><input type="checkbox" data-cfg-sw="${esc(swPath)}" data-acc="${accId}" ${on ? "checked" : ""} /><span class="knob"></span></label>`
    : `<span class="mcard-dot"></span>`;

  // 开关关掉时参数区收起（参考站同行为：不用手点展开，跟着开关走）
  const body = n
    ? `<div class="module-subconfig"${on ? "" : " hidden"}><div class="subgrid">${fields}</div></div>`
    : "";

  return `
  <div class="module-switch-card${n ? " module-switch-card-expandable" : ""}" id="${esc(card.id)}" data-card="${esc(card.id)}">
    <div class="module-switch-card-main">
      <div class="module-switch-copy">
        <div class="module-switch-title">${esc(card.title)}</div>
        <div class="module-switch-description">${esc(card.desc)}</div>
      </div>
      ${sw}
    </div>
    ${body}
  </div>`;
}

/** 渲染完整配置编辑器（入口，签名与 index.html 约定一致） */
async function renderConfigFull(id) {
  const box = $("#cfgfull-" + id);
  if (!box) return;
  box.innerHTML = `<span class="muted">加载配置…</span>`;

  if (!SCHEMA) {
    try { SCHEMA = await (await fetch("/config-schema.json", { cache: "no-cache" })).json(); }
    catch (e) { box.innerHTML = `<div class="msg err">配置 schema 加载失败：${esc(e.message)}</div>`; return; }
  }

  // 花名册（指定花朵多选器）：与配置并行拉取，缓存到 window.__flowers
  if (!window.__flowers.loaded) {
    try {
      const fr = await (await fetch("/api/flowers", { cache: "no-cache" })).json();
      window.__flowers.list = fr.flowers || [];
      window.__flowers.byId = new Map(window.__flowers.list.map((f) => [f.id, f]));
      window.__flowers.loaded = true;
    } catch { /* 失败则花朵多选器退化为显示 id */ }
  }
  ensureFlowerStyles();

  let data;
  try { data = await api(`/api/accounts/${id}/config`); }
  catch (e) { box.innerHTML = `<div class="msg err">${esc(e.message)}</div>`; return; }

  const cfg = data.account_config;
  window.__cfg = window.__cfg || {};
  window.__cfg[id] = cfg;
  const active = (window.__cfgCat && window.__cfgCat[id]) || SCHEMA.categories[0].key;

  // 配置来源标记：自定义 / 跟随全局
  const ovtag = $("#ovtag-" + id);
  if (ovtag) {
    ovtag.textContent = data.custom ? "配置来源：本账号自定义" : "配置来源：跟随全局默认";
    ovtag.style.color = data.custom ? "var(--ok)" : "";
  }

  const nav = SCHEMA.categories.map((c) =>
    `<button type="button" class="script-settings-nav-item${c.key === active ? " active" : ""}" data-cfg-cat="${esc(c.key)}" data-acc="${id}">${esc(c.label)}</button>`
  ).join("") +
    // 兑换码固定在导航底部（对齐参考站 script-settings-nav-item-bottom）
    `<button type="button" class="script-settings-nav-item script-settings-nav-item-bottom${active === REDEEM_CAT ? " active" : ""}" data-cfg-cat="${REDEEM_CAT}" data-acc="${id}">兑换码</button>`;

  const panes = SCHEMA.categories.map((c) => {
    const cards = SCHEMA.cards.filter((x) => x.category === c.key);
    return `<div class="cpane" data-pane="${esc(c.key)}"${c.key === active ? "" : " hidden"}>
      <div class="script-group">${cards.map((x) => cardHtml(x, cfg, id)).join("")}</div>
    </div>`;
  }).join("") +
    `<div class="cpane" data-pane="${REDEEM_CAT}"${active === REDEEM_CAT ? "" : " hidden"}>
      <div class="redeem-pane" id="redeem-pane-${id}"><span class="muted">加载中…</span></div>
    </div>`;

  const mods = cfg.script_modules || {};
  const onCount = Object.values(mods).filter(Boolean).length;
  box.innerHTML = `
    <div class="row cfg-toolbar">
      <button class="pri" data-savecfgfull="${id}">保存配置</button>
      <button data-exportcfg="${id}">导出 JSON</button>
      <button data-importcfg="${id}">导入 JSON</button>
      <button data-tplsave="${id}">存为模板</button>
      <span class="muted" style="font-size:12px">已开 ${onCount} / ${Object.keys(mods).length} 个模块 · revision ${esc(String(cfg.config_revision || "").slice(0, 12))}…</span>
    </div>
    <div class="msg" id="cfgfull-msg-${id}"></div>
    <div class="script-settings-layout">
      <nav class="script-settings-nav">${nav}</nav>
      <div class="script-settings-content">${panes}</div>
    </div>`;
}

/** 收集表单 → account_config（签名不变） */
function collectConfigFull(id) {
  const cfg = JSON.parse(JSON.stringify(window.__cfg[id] || {}));
  const box = $("#cfgfull-" + id);
  if (!box) return cfg;

  for (const el of box.querySelectorAll("[data-cfg-sw]")) {
    setPath(cfg, el.dataset.cfgSw, el.checked);
  }
  for (const el of box.querySelectorAll("[data-cfg-p]")) {
    const path = el.dataset.cfgP;
    const kind = el.dataset.kind;
    if (!kind) continue;
    if (kind === "bool") { setPath(cfg, path, el.checked); continue; }
    if (kind === "num") { setPath(cfg, path, el.value === "" ? 0 : Number(el.value)); continue; }
    if (kind === "opt") {
      const raw = el.value;
      setPath(cfg, path, raw === "true" ? true : raw === "false" ? false : /^-?\d+(\.\d+)?$/.test(raw) ? Number(raw) : raw);
      continue;
    }
    if (kind === "list") {
      const parts = el.value.split(",").map((s) => s.trim()).filter(Boolean);
      setPath(cfg, path, parts.map((s) => (/^-?\d+(\.\d+)?$/.test(s) ? Number(s) : s)));
      continue;
    }
    if (kind === "json") {
      try { setPath(cfg, path, JSON.parse(el.value || "{}")); } catch { /* 非法 JSON 保留原值 */ }
      continue;
    }
    setPath(cfg, path, el.value);
  }
  delete cfg.config_revision;
  return cfg;
}

async function saveConfigFull(id) {
  const cfg = collectConfigFull(id);
  const msg = $("#cfgfull-msg-" + id);
  try {
    await api(`/api/accounts/${id}/config`, { method: "PUT", body: { account_config: cfg } });
    if (msg) { msg.className = "msg ok"; msg.textContent = "已保存"; }
    toast("配置已保存");
    renderConfigFull(id);
  } catch (e) { if (msg) { msg.className = "msg err"; msg.textContent = e.message; } }
}

async function exportConfigFull(id) {
  const cfg = collectConfigFull(id);
  const blob = new Blob([JSON.stringify(cfg, null, 2)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `config-${id}.json`;
  a.click();
  URL.revokeObjectURL(a.href);
}

async function importConfigFull(id) {
  const raw = prompt("粘贴配置 JSON：");
  if (!raw) return;
  let obj;
  try { obj = JSON.parse(raw); } catch { toast("不是合法 JSON", "err"); return; }
  try {
    await api(`/api/accounts/${id}/import-config`, { method: "POST", body: { account_config: obj, overwrite_config: true } });
    toast("已导入");
    renderConfigFull(id);
  } catch (e) { toast(e.message, "err"); }
}

async function saveTemplate(id) {
  const name = prompt("模板名称：");
  if (!name) return;
  const cfg = collectConfigFull(id);
  try {
    await api("/api/config-templates", { method: "POST", body: { name, config: cfg } });
    toast("模板已保存");
  } catch (e) { toast(e.message, "err"); }
}

/* 事件委托：品质多选 / 分类切换 / 工具栏按钮 */
document.addEventListener("click", async (ev) => {
  const qb = ev.target.closest("[data-q]");
  if (qb) {
    qb.classList.toggle("on");
    const acc = qb.dataset.acc;
    const path = qb.dataset.cfgP;
    const box = $("#cfgfull-" + acc);
    const vals = [...box.querySelectorAll("[data-q]")].filter((b) => b.dataset.cfgP === path && b.classList.contains("on")).map((b) => Number(b.dataset.q));
    setPath(window.__cfg[acc], path, vals);
    return;
  }

  // 分类切换：左侧导航高亮 + 右侧只显示对应面板
  const ct = ev.target.closest("[data-cfg-cat]");
  if (ct) {
    const acc = ct.dataset.acc;
    const box = $("#cfgfull-" + acc);
    if (!box) return;
    const key = ct.dataset.cfgCat;
    window.__cfgCat = window.__cfgCat || {};
    window.__cfgCat[acc] = key;
    for (const b of box.querySelectorAll("[data-cfg-cat]")) b.classList.toggle("active", b.dataset.cfgCat === key);
    for (const p of box.querySelectorAll("[data-pane]")) p.hidden = p.dataset.pane !== key;
    const content = box.querySelector(".script-settings-content");
    if (content) content.scrollTop = 0;
    if (key === REDEEM_CAT) loadRedeemPane(acc);
    return;
  }

  const t = ev.target.closest("button");
  if (!t) return;
  const d = t.dataset;
  try {
    if (d.savecfgfull) await saveConfigFull(d.savecfgfull);
    if (d.exportcfg) await exportConfigFull(d.exportcfg);
    if (d.importcfg) await importConfigFull(d.importcfg);
    if (d.tplsave) await saveTemplate(d.tplsave);
    if (d.redeemSync) await syncRedeem(d.redeemSync);
    if (d.redeemReset) await resetRedeem(d.redeemReset, t.dataset.code);
  } catch (e) { toast(e.message, "err"); }
});

/* 开关变更：同步内存 + 立即显隐该卡片的参数区（不用点展开） */
document.addEventListener("change", (ev) => {
  const el = ev.target;
  if (!el.dataset || !el.dataset.acc) return;
  const acc = el.dataset.acc;
  if (!window.__cfg || !window.__cfg[acc]) return;

  if (el.dataset.cfgSw) {
    setPath(window.__cfg[acc], el.dataset.cfgSw, el.checked);
    const card = el.closest("[data-card]");
    const body = card && card.querySelector(".module-subconfig");
    if (body) body.hidden = !el.checked;
    return;
  }

  // 普通字段：即时写回内存，切换分类不丢值
  const path = el.dataset.cfgP;
  const kind = el.dataset.kind;
  if (!path || !kind) return;
  if (kind === "bool") setPath(window.__cfg[acc], path, el.checked);
});

/* ---------------- 花朵多选器交互 ---------------- */

function renderFlowerChips(box, ids) {
  const chips = box.querySelector(".flw-chips");
  if (!chips) return;
  if (!ids.length) { chips.innerHTML = '<span class="flw-empty">未选择</span>'; return; }
  chips.innerHTML = ids.map((id) =>
    `<span class="flw-chip" data-id="${id}">${esc(flowerName(id))}<button type="button" class="flw-x" data-id="${id}" aria-label="移除">×</button></span>`
  ).join("");
}

function setFlowerSelection(box, ids) {
  const acc = box.dataset.acc;
  const path = box.dataset.flowersel;
  const hidden = box.querySelector('input[type="hidden"]');
  if (hidden) hidden.value = ids.join(",");
  if (window.__cfg && window.__cfg[acc]) setPath(window.__cfg[acc], path, ids);
  renderFlowerChips(box, ids);
}

function openFlowerDrop(box) {
  const drop = box.querySelector(".flw-drop");
  if (!drop) return;
  const q = (box.querySelector(".flw-search").value || "").trim().toLowerCase();
  const hidden = box.querySelector('input[type="hidden"]');
  const sel = new Set((hidden.value ? hidden.value.split(",") : []).map(Number));
  const list = window.__flowers.list || [];
  const matches = list
    .filter((f) => !sel.has(f.id) && (!q || f.name.toLowerCase().includes(q) || String(f.id) === q))
    .slice(0, 40);
  drop.innerHTML = matches.length
    ? matches.map((f) => `<div class="flw-opt" data-id="${f.id}"><span>${esc(f.name)}</span><span class="q">${["", "凡", "普", "珍", "华", "仙"][f.quality] || ""}</span></div>`).join("")
    : `<div class="flw-opt" style="opacity:.6;cursor:default">无匹配</div>`;
  drop.hidden = false;
}

document.addEventListener("input", (ev) => {
  const s = ev.target.closest(".flw-search");
  if (!s) return;
  openFlowerDrop(s.closest(".flw-sel"));
});

document.addEventListener("click", (ev) => {
  // 选花
  const opt = ev.target.closest(".flw-opt");
  if (opt && opt.dataset.id && !opt.style.cursor.includes("default")) {
    const box = opt.closest(".flw-sel");
    const hidden = box.querySelector('input[type="hidden"]');
    const ids = (hidden.value ? hidden.value.split(",").map(Number) : []);
    const id = Number(opt.dataset.id);
    if (!ids.includes(id)) ids.push(id);
    setFlowerSelection(box, ids);
    box.querySelector(".flw-search").value = "";
    box.querySelector(".flw-drop").hidden = true;
    return;
  }
  // 移除花
  const x = ev.target.closest(".flw-x");
  if (x) {
    const box = x.closest(".flw-sel");
    const hidden = box.querySelector('input[type="hidden"]');
    const ids = (hidden.value ? hidden.value.split(",").map(Number) : []).filter((v) => v !== Number(x.dataset.id));
    setFlowerSelection(box, ids);
    return;
  }
  // 点搜索框展开
  const s = ev.target.closest(".flw-search");
  if (s) { openFlowerDrop(s.closest(".flw-sel")); return; }
  // 点击花朵选择器外部 → 收起下拉
  if (!ev.target.closest(".flw-sel")) {
    for (const d of document.querySelectorAll(".flw-drop")) d.hidden = true;
  }
});
