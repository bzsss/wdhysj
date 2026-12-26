"use strict";
/**
 * flowers.js — 花朵配置表（从参考站 bundle 的 Qz 数组提取，591 条）
 * 字段：flower_id / name / quality(1凡 2普 3珍 4华 5仙) / category / score(竞赛分)
 *
 * 用途：种花/偷花/上架等模块按品质、分类、竞赛分筛选花种。
 * 花种道具 id 段 = 23000-23999，与背包 itemId 直接对应。
 */
const fs = require("node:fs");
const path = require("node:path");

let CACHE = null;

/** 清缓存（更新 data/flowers.json 后调用） */
function clearCache() {
  CACHE = null;
}

function load() {
  if (CACHE) return CACHE;
  const file = path.join(__dirname, "..", "data", "flowers.json");
  let raw = { categories: [], flowers: [] };
  try { raw = JSON.parse(fs.readFileSync(file, "utf8")); } catch { /* 文件缺失时降级为空表 */ }
  const byId = new Map();
  for (const f of raw.flowers) byId.set(Number(f.flower_id), f);
  CACHE = { categories: raw.categories || [], flowers: raw.flowers || [], byId };
  return CACHE;
}

/** 单花信息；未知 id 返回 null */
function info(flowerId) {
  return load().byId.get(Number(flowerId)) || null;
}

/** 花名（未知返回 id 字符串） */
function name(flowerId) {
  const f = info(flowerId);
  return f ? f.name : String(flowerId);
}

/** 品质 1-5；未知返回 0 */
function quality(flowerId) {
  const f = info(flowerId);
  return f ? f.quality : 0;
}

/** 竞赛分；未知返回 0 */
function score(flowerId) {
  const f = info(flowerId);
  return f ? f.score : 0;
}

/**
 * 从背包里取花种池。
 * @param {object} bag  背包 map {itemId: count}
 * @returns {Array<{flower_id:number,name:string,quality:number,category:string,score:number,count:number}>}
 */
function fromBag(bag) {
  const out = [];
  if (!bag || typeof bag !== "object") return out;
  for (const [k, v] of Object.entries(bag)) {
    const id = Number(k);
    if (!(id >= 23000 && id < 24000)) continue;
    const count = Number(v) || 0;
    if (count <= 0) continue;
    const f = info(id);
    out.push({
      flower_id: id,
      name: f ? f.name : String(id),
      quality: f ? f.quality : 0,
      category: f ? f.category : "未分类",
      score: f ? f.score : 0,
      count,
    });
  }
  return out.sort((a, b) => a.flower_id - b.flower_id);
}

/**
 * 按配置过滤花种池。
 * @param {Array} pool fromBag() 结果
 * @param {object} rule {
 *   qualityFilter?: number[],      // 允许的品质，空=不限
 *   flowerIds?: number[],          // 只允许这些花，空=不限
 *   excludeIds?: number[],         // 排除这些花
 *   levelMin?: number, levelMax?: number, // 按竞赛分区间近似等级区间，0=不限
 * }
 */
function filter(pool, rule = {}) {
  const qf = (rule.qualityFilter || []).map(Number).filter((n) => n > 0);
  const inc = (rule.flowerIds || []).map(Number).filter((n) => n > 0);
  const exc = new Set((rule.excludeIds || []).map(Number));
  const lmin = Number(rule.levelMin || 0);
  const lmax = Number(rule.levelMax || 0);

  return pool.filter((f) => {
    if (exc.has(f.flower_id)) return false;
    if (inc.length && !inc.includes(f.flower_id)) return false;
    if (qf.length && !qf.includes(f.quality)) return false;
    if (lmin > 0 && f.score < lmin) return false;
    if (lmax > 0 && f.score > lmax) return false;
    return true;
  });
}

module.exports = { load, info, name, quality, score, fromBag, filter, clearCache };
