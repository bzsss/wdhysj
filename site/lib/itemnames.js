"use strict";
/**
 * itemnames.js — 物品 id → 中文名 / 描述
 *
 * 名称表来源：游戏客户端配置（resources/native/35/*.text 里的 c_item 表，
 * 6641 条，字段 Y/AJ = 名字、H = 描述），由 tools-extract-itemcfg.js 抽成
 * data/items.json。花名以 data/flowers.json 为准（那份带品质/分类/竞赛分）。
 *
 * 覆盖情况（对账号 5 的 894 种仓库物品实测）：894/894 命中，0 缺名。
 *
 * 命名规律（备查，配置更新后可以用来核对）：
 *   23000-23999  花          23001=白百合
 *   22000-22999  花精华      22001=白百合精华（= 花 id - 1000）
 *   300000+      花艺品      309901=月露兰庭花艺品（花瓶 id*100+配方序号）
 *   7 水滴 / 53 公会币 / 56 剧情星星 / 58 喵币 / 1001 加速卡 / 1002 花坊币
 *   1003 雇佣书 / 1006 珍珠 / 1030 花之精粹 / 1106 绸缎 / 1340 建材 / 1647 积分
 */
const fs = require("node:fs");
const path = require("node:path");

const DATA = path.join(__dirname, "..", "data");

let CACHE = null;

/** 清缓存（更新 data/items.json / flowers.json 后调用） */
function clearCache() {
  CACHE = null;
}

function load() {
  if (CACHE) return CACHE;
  let items = { names: {}, desc: {} };
  try { items = JSON.parse(fs.readFileSync(path.join(DATA, "items.json"), "utf8")); } catch { /* 缺失降级 */ }
  const names = new Map();
  for (const [k, v] of Object.entries(items.names || {})) names.set(Number(k), v);
  // 花名以 flowers.json 覆盖一遍：两份表花名一致，但 flowers.json 是权威源
  try {
    const fl = JSON.parse(fs.readFileSync(path.join(DATA, "flowers.json"), "utf8"));
    for (const f of fl.flowers || []) names.set(Number(f.flower_id), f.name);
  } catch { /* 忽略 */ }
  CACHE = { names, desc: items.desc || {} };
  return CACHE;
}

/** 物品名；未知返回 null（调用方决定回落成什么） */
function name(itemId) {
  const id = Number(itemId);
  if (!Number.isFinite(id)) return null;
  return load().names.get(id) || null;
}

/** 物品描述；没有返回空串 */
function desc(itemId) {
  return load().desc[Number(itemId)] || "";
}

/** 显示用名字：没有名字就回落成 "#id"，不要返回空串让前端显示成空白 */
function label(itemId) {
  return name(itemId) || "#" + itemId;
}

/** 是否花（花库 id 段） */
function isFlower(itemId) {
  const id = Number(itemId);
  return id >= 23000 && id < 24000;
}

/** 花精华（花 id - 1000 那段），花艺/培育模块会用到 */
function isEssence(itemId) {
  const id = Number(itemId);
  return id >= 22000 && id < 23000;
}

/** 批量补名字：给 {item_id, count} 数组加 name 字段 */
function decorate(list) {
  return list.map((x) => ({ ...x, name: label(x.item_id ?? x.flower_id) }));
}

/** 表内条目数（自检用） */
function size() {
  return load().names.size;
}

module.exports = { name, desc, label, isFlower, isEssence, decorate, size, clearCache };
