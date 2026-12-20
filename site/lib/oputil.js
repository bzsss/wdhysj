"use strict";
/**
 * op 响应解析工具：enter 类 op 的响应里捞任务/花架/摊位 id。
 * 服务端响应块位不固定，这里用多种策略深挖，捞不到就返回空数组让模块跳过。
 */

/** 深挖：找出所有「数字数组」字段（任务 id 列表的常见形态） */
function numArrays(v, depth = 0) {
  const out = [];
  if (!v || typeof v !== "object" || depth > 6) return out;
  if (Array.isArray(v)) {
    if (v.length && v.every((x) => Number.isFinite(Number(x)))) out.push(v.map(Number));
    for (const x of v) out.push(...numArrays(x, depth + 1));
    return out;
  }
  for (const k of Object.keys(v)) {
    if (k === "7" || k === "2") continue; // 奖励块，跳过
    out.push(...numArrays(v[k], depth + 1));
  }
  return out;
}

/** 按 key 名深挖数字数组（key 含子串即命中，如 'stand' 命中 standId/stands） */
function arraysByKey(v, ...substrs) {
  const out = [];
  const walk = (o, d) => {
    if (!o || typeof o !== "object" || d > 6) return;
    if (Array.isArray(o)) {
      for (const x of o) walk(x, d + 1);
      return;
    }
    for (const k of Object.keys(o)) {
      if (substrs.some((s) => k.toLowerCase().includes(s.toLowerCase()))) {
        if (Array.isArray(o[k]) && o[k].length && o[k].every((x) => Number.isFinite(Number(x)))) {
          out.push(o[k].map(Number));
        }
      }
      walk(o[k], d + 1);
    }
  };
  walk(v, 0);
  return out;
}

/** 对象数组里按字段捞 id：[{id:1},{id:2}] → [1,2] */
function idsFromObjects(v, field = "id") {
  const out = [];
  const walk = (o, d) => {
    if (!o || typeof o !== "object" || d > 6) return;
    if (Array.isArray(o)) {
      for (const x of o) {
        if (x && typeof x === "object" && Number.isFinite(Number(x[field]))) out.push(Number(x[field]));
        walk(x, d + 1);
      }
      return;
    }
    for (const k of Object.keys(o)) walk(o[k], d + 1);
  };
  walk(v, 0);
  return [...new Set(out)];
}

/** 单个数字字段 */
function numByKey(v, ...substrs) {
  const walk = (o, d) => {
    if (!o || typeof o !== "object" || d > 6) return null;
    if (Array.isArray(o)) {
      for (const x of o) { const r = walk(x, d + 1); if (r !== null) return r; }
      return null;
    }
    for (const k of Object.keys(o)) {
      if (substrs.some((s) => k.toLowerCase().includes(s.toLowerCase())) && Number.isFinite(Number(o[k]))) {
        return Number(o[k]);
      }
      const r = walk(o[k], d + 1);
    if (r !== null) return r;
    }
    return null;
  };
  return walk(v, 0);
}

/**
 * 任务槽可领计算（对齐客户端 _getTaskList）：
 *   taskTot 结构：{ 0:主线, 1:每日, 2:成就, 3:邀请, 100:每周 }
 *   每个槽：{ 0:uid, 1:progress{type:done}, 2:record, 3:recvMap{id:1}, 100:cfg{cfgKey:{1:target,3:rewards}} }
 * 可领 = progress[type] >= target 且 recvMap 里没有该 id
 * id 形态（实测）：每周=8 位 cfgKey；每日/成就=type（cfgKey/10000）
 */
function taskSlots(tot) {
  const out = {};
  for (const [name, slot, idStyle] of [["dly", "1", "type"], ["ach", "2", "type"], ["week", "100", "cfgKey"]]) {
    const part = (tot && tot[slot]) || {};
    const cfg = part["100"] || {};
    const prog = part["1"] || {};
    const recv = part["3"] || {};
    const rows = [];
    for (const [cfgKey, c] of Object.entries(cfg)) {
      if (!c || typeof c !== "object") continue;
      const target = Number(c["1"] ?? 0);
      const type = Math.floor(Number(cfgKey) / 10000);
      const done = Number(prog[type] ?? 0);
      const claimed = !!(recv[cfgKey] || recv[type]);
      if (target > 0 && done >= target && !claimed) {
        rows.push({ id: idStyle === "cfgKey" ? Number(cfgKey) : type, cfgKey: Number(cfgKey), type, done, target });
      }
    }
    out[name] = rows;
  }
  return out;
}

/**
 * 从 Tot 块取「内层 id 字段」值。
 * 服务端 Tot 形态：{ "0": { [内部键]: {0:uid, 1:<真实id>, ...} } }
 * 例：块101=ICultivateTot{cultivateMap:0:{[k]:ICultivate{uid:0,flowerId:1}}} → fieldValues(block,"1") = flowerId 列表
 */
function fieldValues(block, field) {
  const m = block && (block["0"] ?? block[0]);
  if (!m || typeof m !== "object") return [];
  return Object.values(m)
    .map((v) => (v && typeof v === "object" ? Number(v[field]) : NaN))
    .filter((n) => Number.isFinite(n) && n > 0);
}

/** 取 Tot 块里的内层对象列表（用于读 copyId 等子 map） */
function entriesOf(block) {
  const m = block && (block["0"] ?? block[0]);
  if (!m || typeof m !== "object") return [];
  return Object.values(m).filter((v) => v && typeof v === "object");
}

module.exports = { numArrays, arraysByKey, idsFromObjects, numByKey, taskSlots, fieldValues, entriesOf };
