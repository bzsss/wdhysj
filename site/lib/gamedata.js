"use strict";
/**
 * gamedata.js — 游戏数据更新（flowers.json / items.json）
 *
 * flowers.json：花名 / 品质(1-5) / 竞赛分
 *   - 品质：游戏静态配置 c_item.color（客户端同源），缺失时回落参考站 bundle quality
 *   - 竞赛分：参考站 bundle 的花表分数映射（Xm.flowers -> score；race_flowers 兜底）
 * items.json：物品 id -> 中文名 / 描述
 *   - 来源：游戏静态配置 c_item（name/desc）
 *
 * 参考站入口（云宝 Tendsync）：
 *   https://tendsync.com/account/ -> /assets/index-*.js -> _garden-editor-*.js
 *   （bundle 内嵌 flowers / race_flowers 花表与 score 映射）
 *
 * 游戏静态配置：
 *   GARDEN_GAME_DATA_DIR（默认 /huayuan-config，只读挂载 huayuan config 根目录）
 *   或 GARDEN_GAME_DATA_FILE 直接指定 g-data.<ver>.text
 */
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const DATA_DIR = path.join(__dirname, "..", "data");
const META_FILE = "game-data-meta.json";
const ACCOUNT_URL = process.env.GARDEN_TENDSYNC_URL || "https://tendsync.com/account/";
const FETCH_TIMEOUT_MS = Number(process.env.GARDEN_GAME_DATA_TIMEOUT_MS) || 30000;

/* ------------------------------------------------------------------ 工具 */

async function fetchText(url, { fetchImpl = globalThis.fetch, timeoutMs = FETCH_TIMEOUT_MS } = {}) {
  if (typeof fetchImpl !== "function") throw new Error("当前 Node 不支持 fetch");
  const resp = await fetchImpl(url, {
    headers: { "User-Agent": "Mozilla/5.0 (compatible; wdhysj-gamedata/1.0)", "Accept": "*/*" },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!resp.ok) throw new Error(`请求 ${url} 失败：HTTP ${resp.status}`);
  return await resp.text();
}

/** 从 openIdx 处的 [ 或 { 开始，按括号配对截取（跳过字符串内的括号） */
function balancedSlice(s, openIdx) {
  const open = s[openIdx];
  if (open !== "[" && open !== "{") throw new Error("balancedSlice: 起点不是括号");
  let depth = 0, quote = null, esc = false;
  for (let i = openIdx; i < s.length; i++) {
    const c = s[i];
    if (quote) {
      if (esc) { esc = false; continue; }
      if (c === "\\") { esc = true; continue; }
      if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") { quote = c; continue; }
    if (c === "[" || c === "{") depth++;
    else if (c === "]" || c === "}") {
      depth--;
      if (depth === 0) return s.slice(openIdx, i + 1);
    }
  }
  throw new Error("balancedSlice: 括号未闭合");
}

function evalDataLiteral(src) {
  const ctx = vm.createContext(Object.create(null));
  return vm.runInContext("(" + src + ")", ctx, { timeout: 3000 });
}

function extractArrayAfter(js, marker) {
  const i = js.indexOf(marker);
  if (i < 0) return null;
  let j = i + marker.length;
  while (j < js.length && js[j] !== "[") j++;
  if (j >= js.length) return null;
  return evalDataLiteral(balancedSlice(js, j));
}

/** 从 bundle 中提取花表（flowers / race_flowers）与分数映射 */
function parseReferenceBundle(js) {
  let flowers = extractArrayAfter(js, "flowers:");
  let raceFlowers = extractArrayAfter(js, "race_flowers:");
  if (!Array.isArray(flowers) || flowers.length < 50) {
    // 退而求其次：直接找 flowers:[{id:
    const m = js.match(/flowers\s*:\s*\[/);
    if (m) {
      const open = m.index + m[0].length - 1;
      flowers = evalDataLiteral(balancedSlice(js, open));
    }
  }
  if (!Array.isArray(raceFlowers) || raceFlowers.length < 50) {
    const m = js.match(/race_flowers\s*:\s*\[/);
    if (m) {
      const open = m.index + m[0].length - 1;
      raceFlowers = evalDataLiteral(balancedSlice(js, open));
    }
  }
  if (!Array.isArray(flowers) || flowers.length < 50) throw new Error("参考站 bundle 中未找到花表（flowers）");
  if (!Array.isArray(raceFlowers)) raceFlowers = [];

  // 分数映射：bundle 里内嵌 JSON.parse('{"23001":{"score":9,...}}')
  let scores = null;
  const marker = "JSON.parse(";
  let idx = 0;
  while (true) {
    const i = js.indexOf(marker, idx);
    if (i < 0) break;
    idx = i + marker.length;
    let j = i + marker.length;
    while (j < js.length && /\s/.test(js[j])) j++;
    const q = js[j];
    if (q !== "'" && q !== '"') continue;
    // 截取出完整字符串字面量（含引号）
    let k = j + 1, esc = false;
    for (; k < js.length; k++) {
      const c = js[k];
      if (esc) { esc = false; continue; }
      if (c === "\\") { esc = true; continue; }
      if (c === q) break;
    }
    if (k >= js.length) continue;
    const literal = js.slice(j, k + 1);
    try {
      const jsonText = vm.runInContext(literal, vm.createContext(Object.create(null)), { timeout: 1000 });
      const obj = JSON.parse(jsonText);
      if (!obj || typeof obj !== "object" || Array.isArray(obj)) continue;
      const keys = Object.keys(obj);
      if (keys.length < 50) continue;
      const sample = keys.slice(0, 10).map((x) => obj[x]);
      if (sample.every((v) => v && typeof v === "object" && Number.isFinite(Number(v.score)))) {
        if (!scores || keys.length > Object.keys(scores).length) scores = obj;
      }
    } catch { /* 不是分数表，继续 */ }
  }
  if (!scores) {
    // 没有独立映射表时，用 race_flowers 的 score 兜底
    scores = {};
    for (const f of raceFlowers) if (f && f.id && Number.isFinite(Number(f.score))) scores[String(f.id)] = { score: Number(f.score) };
  }
  return { flowers, raceFlowers, scores };
}

/* --------------------------------------------------------- 游戏静态配置 */

function resolveGameDataFile(dirOpt) {
  const direct = process.env.GARDEN_GAME_DATA_FILE;
  if (direct && fs.existsSync(direct)) return { file: direct, version: null };
  const root = dirOpt || process.env.GARDEN_GAME_DATA_DIR || "/huayuan-config";
  try {
    const activeFile = path.join(root, "status", "game-data-active.json");
    if (fs.existsSync(activeFile)) {
      const active = JSON.parse(fs.readFileSync(activeFile, "utf8"));
      const ver = active && (active.dataVersion || active.version);
      if (ver) {
        const f = path.join(root, "game-data", "versions", String(ver), `g-data.${ver}.text`);
        if (fs.existsSync(f)) return { file: f, version: String(ver) };
      }
    }
  } catch { /* 回落扫描 */ }
  // 扫描 versions 目录，按 mtime 选最新
  try {
    const versionsDir = path.join(root, "game-data", "versions");
    const entries = fs.readdirSync(versionsDir, { withFileTypes: true }).filter((d) => d.isDirectory());
    const cands = [];
    for (const d of entries) {
      const f = path.join(versionsDir, d.name, `g-data.${d.name}.text`);
      try { const st = fs.statSync(f); cands.push({ f, ver: d.name, mtime: st.mtimeMs }); } catch { /* skip */ }
    }
    cands.sort((a, b) => b.mtime - a.mtime);
    if (cands.length) return { file: cands[0].f, version: cands[0].ver };
  } catch { /* 无挂载 */ }
  return null;
}

/* 鲜花实名覆盖：同版本目录下的 flower-names.json（id -> 花名）由挂载的
 * xjskp-sync 游戏数据解码得到，比 c_item 里的 "0"/"待定" 占位名更完整。 */
function loadFlowerNameOverrides(gameFile) {
  const out = {};
  try {
    const p = path.join(path.dirname(gameFile), "flower-names.json");
    if (!fs.existsSync(p)) return out;
    const raw = JSON.parse(fs.readFileSync(p, "utf8"));
    const put = (id, v) => {
      const n = Number(id), nm = String(v ?? "").trim();
      if (Number.isFinite(n) && nm && nm !== "0" && nm !== "待定") out[n] = nm;
    };
    if (Array.isArray(raw)) {
      for (const it of raw) {
        if (Array.isArray(it)) put(it[0], it[1]);
        else if (it && typeof it === "object") put(it.id ?? it.flower_id ?? it[0], it.name ?? it[1]);
      }
    } else if (raw && typeof raw === "object") {
      for (const [k, v] of Object.entries(raw)) put(k, v);
    }
  } catch { /* 缺文件/损坏时忽略，沿用游戏表名字 */ }
  return out;
}

function decodeConfigString(value, key) {
  const raw = String(value ?? "").trim();
  if (!raw) return "";
  let codes;
  try { codes = JSON.parse(raw.startsWith("[") ? raw : `[${raw}]`); } catch { return ""; }
  let out = "";
  for (const ch of codes.map((c) => String.fromCharCode(c)).join("")) {
    let code = ch.charCodeAt(0);
    for (let i = key.length - 1; i >= 0; i--) code ^= key.charCodeAt(i);
    out += String.fromCharCode(code);
  }
  return out;
}

function decodeGameConfig(text) {
  const cfg = JSON.parse(text);
  const tables = new Map();
  for (const [k, t] of Object.entries(cfg)) {
    if (!t || typeof t !== "object") continue;
    tables.set(decodeConfigString(k, String(t.a ?? "smallaitt")), t);
  }
  const rowsOf = (name) => {
    const t = tables.get(name);
    if (!t) return [];
    let map = {};
    if (t.m) {
      try {
        const r = JSON.parse(decodeConfigString(t.m, String(t.a)));
        for (const [k, v] of Object.entries(r)) if (!String(k).startsWith("$")) map[v] = k;
      } catch { /* 无列映射则按原键 */ }
    }
    const out = [];
    for (const b of t.list || []) {
      for (const [id, row] of Object.entries(b.v || {})) {
        const d = { id: Number(id) };
        for (const [k, v] of Object.entries(row)) d[map[k] || k] = v;
        out.push(d);
      }
    }
    return out;
  };

  const itemRows = rowsOf("c_item");
  const names = {}, desc = {};
  const itemById = new Map();
  for (const r of itemRows) {
    if (!Number.isFinite(r.id) || r.id <= 0) continue;
    const nm = String(r.name ?? "").trim();
    if (!nm) continue;
    names[r.id] = nm;
    const ds = String(r.desc ?? r.desc2 ?? "").trim();
    if (ds) desc[r.id] = ds;
    itemById.set(r.id, r);
  }

  const flowers = [];
  for (const r of rowsOf("c_flower")) {
    if (!Number.isFinite(r.id) || r.id < 23000 || r.id >= 24000) continue;
    const it = itemById.get(r.id);
    if (!it) continue;
    flowers.push({
      id: r.id,
      name: String(it.name ?? "").trim(),
      quality: Number(it.color) || 0,
    });
  }
  return { items: { names, desc }, flowers, tables: tables.size };
}

/* ----------------------------------------------------------------- 合并 */

function mergeFlowerData({ gameFlowers, ref, nameOverrides }) {
  const overrideName = (id, fallback) => {
    const ov = nameOverrides && nameOverrides[Number(id)];
    return ov ? String(ov) : String(fallback);
  };
  const scoreById = new Map();
  for (const [id, v] of Object.entries(ref.scores || {})) {
    const sc = Number(v && v.score);
    if (Number.isFinite(sc)) scoreById.set(Number(id), sc);
  }
  for (const f of ref.raceFlowers || []) {
    if (f && Number.isFinite(Number(f.id)) && Number.isFinite(Number(f.score))) scoreById.set(Number(f.id), Number(f.score));
  }
  const refById = new Map();
  for (const f of [...(ref.flowers || []), ...(ref.raceFlowers || [])]) {
    if (f && Number.isFinite(Number(f.id))) refById.set(Number(f.id), f);
  }

  const merged = new Map();
  if (Array.isArray(gameFlowers) && gameFlowers.length) {
    for (const f of gameFlowers) {
      const r = refById.get(Number(f.id)) || {};
      if (!f.name) continue;
      merged.set(Number(f.id), {
        flower_id: Number(f.id),
        name: overrideName(f.id, f.name),
        quality: Number(f.quality) || Number(r.quality) || 0,
        category: r.category || "flower",
        score: scoreById.get(Number(f.id)) || 0,
      });
    }
  }
  // 参考站有而游戏静态配置没有的 id：一并保留，保证旧数据可用
  for (const [id, r] of refById) {
    if (merged.has(id)) continue;
    if (!r.name) continue;
    merged.set(id, {
      flower_id: id,
      name: overrideName(id, r.name),
      quality: Number(r.quality) || 0,
      category: r.category || "flower",
      score: scoreById.get(id) || 0,
    });
  }
  const flowers = [...merged.values()].sort((a, b) => a.flower_id - b.flower_id);
  if (flowers.length < 50) throw new Error("合并后的花表过少（" + flowers.length + "），拒绝写入");
  return { categories: [], flowers };
}

/* ------------------------------------------------------------- 文件读写 */

function writeJsonAtomic(file, obj) {
  const tmp = file + ".tmp-" + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 1));
  fs.renameSync(tmp, file);
}

function readJsonSafe(file, dflt = null) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return dflt; }
}

/* ------------------------------------------------------------- 对外入口 */

async function fetchReferenceCatalog(opts = {}) {
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  const accountUrl = opts.accountUrl || ACCOUNT_URL;
  const accountHtml = await fetchText(accountUrl, { fetchImpl, timeoutMs: opts.timeoutMs });
  const indexRel = (accountHtml.match(/<script[^>]+src\s*=\s*["']([^"']+\.js)["']/i) || [])[1];
  if (!indexRel) throw new Error("参考站账户页未找到脚本入口");
  const indexUrl = new URL(indexRel, accountUrl).href;
  const indexJs = await fetchText(indexUrl, { fetchImpl, timeoutMs: opts.timeoutMs });
  const chunkRel = (indexJs.match(/[.\/A-Za-z0-9_-]*_garden-editor-[A-Za-z0-9_-]+\.js/) || [])[0];
  if (!chunkRel) throw new Error("参考站主包中未找到花园编辑器 chunk");
  // 主包里的引用形如 ./_garden-editor-XXXX.js，相对主包 URL 解析
  const rel = chunkRel.startsWith("./") || chunkRel.startsWith("/") || /^https?:/.test(chunkRel)
    ? chunkRel
    : "./" + chunkRel;
  const finalBundleUrl = new URL(rel, indexUrl).href;
  const js = await fetchText(finalBundleUrl, { fetchImpl, timeoutMs: opts.timeoutMs });
  const parsed = parseReferenceBundle(js);
  return { accountUrl, indexUrl, bundleUrl: finalBundleUrl, ...parsed, bundleBytes: js.length };
}

async function updateGameData(opts = {}) {
  const dataDir = opts.dataDir || DATA_DIR;
  fs.mkdirSync(dataDir, { recursive: true });
  const started = Date.now();
  const ref = await fetchReferenceCatalog(opts);

  let game = null, gameInfo = null, gameError = null;
  let flowerNameOverrides = {};
  try {
    const resolved = opts.gameDataFile
      ? { file: opts.gameDataFile, version: null }
      : resolveGameDataFile(opts.gameDataDir);
    if (resolved && resolved.file) {
      const text = fs.readFileSync(resolved.file, "utf8");
      game = decodeGameConfig(text);
      flowerNameOverrides = loadFlowerNameOverrides(resolved.file);
      gameInfo = { file: path.basename(resolved.file), version: resolved.version, tables: game.tables, items: Object.keys(game.items.names).length, flowers: game.flowers.length, flowerNameOverrides: Object.keys(flowerNameOverrides).length };
    } else {
      gameError = "未找到游戏静态配置（检查 GARDEN_GAME_DATA_DIR 挂载）";
    }
  } catch (e) {
    gameError = e.message;
  }

  const flowerDoc = mergeFlowerData({ gameFlowers: game ? game.flowers : null, ref, nameOverrides: flowerNameOverrides });
  writeJsonAtomic(path.join(dataDir, "flowers.json"), flowerDoc);

  let itemsStat = null;
  if (game && Object.keys(game.items.names).length > 0) {
    writeJsonAtomic(path.join(dataDir, "items.json"), game.items);
    itemsStat = { updated: true, count: Object.keys(game.items.names).length, descCount: Object.keys(game.items.desc).length };
  } else {
    const existing = readJsonSafe(path.join(dataDir, "items.json"));
    itemsStat = { updated: false, reason: gameError || "无物品表", keptCount: existing ? Object.keys(existing.names || {}).length : 0 };
  }

  const qualityDist = {}, scoreDist = {};
  for (const f of flowerDoc.flowers) {
    qualityDist[f.quality] = (qualityDist[f.quality] || 0) + 1;
    scoreDist[f.score] = (scoreDist[f.score] || 0) + 1;
  }
  const scoreKnown = flowerDoc.flowers.filter((f) => f.score > 0).length;
  const meta = {
    updatedAt: new Date().toISOString(),
    elapsedMs: Date.now() - started,
    reference: {
      accountUrl: ref.accountUrl, indexUrl: ref.indexUrl, bundleUrl: ref.bundleUrl, bundleBytes: ref.bundleBytes,
      flowers: ref.flowers.length, raceFlowers: ref.raceFlowers.length, scoreMap: Object.keys(ref.scores).length,
    },
    gameData: gameInfo || { error: gameError },
    flowers: {
      count: flowerDoc.flowers.length, scoreKnown, scoreUnknown: flowerDoc.flowers.length - scoreKnown,
      idMin: flowerDoc.flowers[0]?.flower_id ?? null, idMax: flowerDoc.flowers[flowerDoc.flowers.length - 1]?.flower_id ?? null,
      qualityDist, scoreDist,
    },
    items: itemsStat,
  };
  writeJsonAtomic(path.join(dataDir, META_FILE), meta);

  // 清进程内缓存（lib/flowers.js、lib/itemnames.js）
  try { require("./flowers").clearCache?.(); } catch { /* ignore */ }
  try { require("./itemnames").clearCache?.(); } catch { /* ignore */ }

  return { ...meta, files: { flowers: path.join(dataDir, "flowers.json"), items: path.join(dataDir, "items.json") } };
}

function getStatus(opts = {}) {
  const dataDir = opts.dataDir || DATA_DIR;
  const stat = (name) => {
    try {
      const s = fs.statSync(path.join(dataDir, name));
      return { exists: true, size: s.size, mtime: s.mtimeMs };
    } catch { return { exists: false, size: 0, mtime: null }; }
  };
  const meta = readJsonSafe(path.join(dataDir, META_FILE));
  const resolved = resolveGameDataFile(opts.gameDataDir);
  return {
    meta,
    files: { flowers: stat("flowers.json"), items: stat("items.json") },
    gameDataMounted: !!(resolved && resolved.file),
  };
}

module.exports = {
  updateGameData, getStatus, fetchReferenceCatalog, parseReferenceBundle,
  decodeGameConfig, mergeFlowerData, resolveGameDataFile,
};
