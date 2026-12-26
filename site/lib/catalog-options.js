"use strict";
/**
 * catalog-options.js — 配置页「输入代码/ID」字段的可搜索选项源（分页 + 懒加载）
 *
 * 统一供 GET /api/v2/catalogs/options?type=&q=&offset=&limit= 使用：
 *   items       物品（data/items.json，7000+，>200 → 必须搜索/分页）
 *   flower_arts 花艺配方（modules3.FLOWER_ART_RECIPES，1500+）
 *   elves       花灵（物品 110xxx「xxx花灵」，200+）
 *   flowers     鲜花（兼容用；鲜花字段本身已有独立选择器）
 *
 * 选项结构：{ id, label, sub }；label 用于展示，sub 显示编号/补充信息。
 */
const fs = require("node:fs");
const path = require("node:path");

const DATA_DIR = path.join(__dirname, "..", "data");
const CACHE = new Map();

function readItemsNames() {
  try {
    return JSON.parse(fs.readFileSync(path.join(DATA_DIR, "items.json"), "utf8")).names || {};
  } catch {
    return {};
  }
}

function flowerNames() {
  try {
    const fl = require("./flowers").load();
    const map = new Map();
    for (const f of fl.flowers || []) map.set(Number(f.flower_id), String(f.name || ""));
    return map;
  } catch {
    return new Map();
  }
}

function buildFlowerArts() {
  const recipes = require("./modules3").FLOWER_ART_RECIPES || [];
  const items = readItemsNames();
  const fnames = flowerNames();
  const list = [];
  for (const r of recipes) {
    const id = Number(r.itemId);
    if (!Number.isFinite(id) || id <= 0) continue;
    const vase = items[String(r.vaseId)] || `花瓶#${r.vaseId}`;
    const fls = (r.flowerIds || []).map((fid) => fnames.get(Number(fid)) || `花#${fid}`).join(" + ");
    list.push({
      id,
      label: `${vase}（${fls}）`,
      sub: `#${id} · 售价 ${Number(r.salePrice) || 0}`,
    });
  }
  return list;
}

function buildElves() {
  const items = readItemsNames();
  const list = [];
  for (const [k, name] of Object.entries(items)) {
    const id = Number(k);
    if (!(id >= 110000 && id < 120000)) continue;
    const nm = String(name || "").trim();
    if (!nm || !/花灵/.test(nm) || /头像|挂件|框|气泡/.test(nm)) continue;
    list.push({ id, label: nm, sub: `#${id}` });
  }
  return list;
}

function buildFlowers() {
  try {
    const fl = require("./flowers").load();
    return (fl.flowers || []).map((f) => ({
      id: Number(f.flower_id),
      label: String(f.name || `花#${f.flower_id}`),
      sub: `#${f.flower_id}`,
    }));
  } catch {
    return [];
  }
}

function buildItems() {
  const items = readItemsNames();
  return Object.entries(items)
    .map(([k, v]) => ({ id: Number(k), label: String(v || ""), sub: `#${k}` }))
    .filter((x) => Number.isFinite(x.id) && x.id > 0 && x.label);
}

const BUILDERS = {
  items: buildItems,
  flower_arts: buildFlowerArts,
  elves: buildElves,
  flowers: buildFlowers,
};

const ALIASES = {
  item: "items",
  items: "items",
  flower_art: "flower_arts",
  flower_arts: "flower_arts",
  flowerarts: "flower_arts",
  arts: "flower_arts",
  elf: "elves",
  elves: "elves",
  flower: "flowers",
  flowers: "flowers",
};

function normalizeType(type) {
  return ALIASES[String(type || "").trim().toLowerCase()] || "";
}

function getAll(type) {
  const t = normalizeType(type);
  if (!t) return [];
  if (CACHE.has(t)) return CACHE.get(t);
  let list = [];
  try { list = BUILDERS[t](); } catch { list = []; }
  list.sort((a, b) => a.id - b.id);
  CACHE.set(t, list);
  return list;
}

function clearCache() {
  CACHE.clear();
}

function matches(opt, tokens) {
  if (!tokens.length) return true;
  const idStr = String(opt.id);
  const hay = `${idStr} ${opt.label} ${opt.sub || ""}`.toLowerCase();
  return tokens.every((tk) => hay.includes(tk));
}

/**
 * 搜索 + 分页。
 * @returns {{ items: {id,label,sub}[], total: number, offset: number, limit: number, hasMore: boolean }}
 */
function searchOptions(type, opts = {}) {
  const t = normalizeType(type);
  const all = getAll(t);
  const q = String(opts.q ?? "").trim().toLowerCase();
  const tokens = q ? q.split(/\s+/).filter(Boolean) : [];
  const matched = tokens.length ? all.filter((o) => matches(o, tokens)) : all;
  const offset = Math.max(0, Math.min(matched.length, Number(opts.offset) || 0));
  const limit = Math.max(1, Math.min(200, Number(opts.limit) || 60));
  const page = matched.slice(offset, offset + limit);
  return {
    items: page,
    total: matched.length,
    offset,
    limit,
    hasMore: offset + page.length < matched.length,
  };
}

/** 全部花艺 id→label（供 /api/v2/catalogs 给已选 chips 解析名称） */
function flowerArtLabels() {
  const out = {};
  for (const o of getAll("flower_arts")) out[o.id] = o.label;
  return out;
}

module.exports = { searchOptions, flowerArtLabels, clearCache, normalizeType };
